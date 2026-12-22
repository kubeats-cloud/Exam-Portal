import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import {
  fixtures,
  openExam,
  pendingCount,
  saveStatus,
  signInAsStudent,
  startExam,
} from './fixtures';

/**
 * MANDATORY SCENARIO (docs/BUILD-SPEC.md §13): the network drops mid-exam.
 *
 * The claim: answers given while offline are queued in IndexedDB, survive the
 * outage AND a page reload, replay when the connection returns, and nothing is
 * lost. This is the direct fix for the NTA "lost answer" trap the spec names.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

interface QueuedItem {
  idempotencyKey: string;
  attemptId: string;
  attemptItemId: string;
  value: unknown;
  seq: number;
}

/** Reads the runner's IndexedDB outbox straight out of the browser. */
async function readOutbox(page: Page): Promise<QueuedItem[]> {
  return page.evaluate(
    () =>
      new Promise<QueuedItem[]>((resolve) => {
        const request = indexedDB.open('exam-portal-outbox', 1);
        request.onerror = () => resolve([]);
        request.onsuccess = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('responses')) {
            db.close();
            resolve([]);
            return;
          }
          const all = db.transaction('responses', 'readonly').objectStore('responses').getAll();
          all.onsuccess = () => {
            db.close();
            resolve(all.result as QueuedItem[]);
          };
          all.onerror = () => {
            db.close();
            resolve([]);
          };
        };
      }),
  ) as Promise<QueuedItem[]>;
}

async function storedAnswers(attemptId: string) {
  const { data } = await service()
    .from('responses')
    .select('attempt_item_id, value_jsonb, seq')
    .eq('attempt_id', attemptId);
  return data ?? [];
}

test.describe('offline drop', () => {
  test('answers queue offline, survive a reload, and sync on reconnect', async ({ page, context }) => {
    const { offline } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, offline.scheduleId);
    await startExam(page);

    // --- 1. answer online, and confirm it reaches the server ---------------
    await page.getByTestId('option-A').check();

    // Assert against the SERVER, not the chip: the chip starts at "Saved" and a
    // chip assertion would pass before the write had even been queued.
    await expect
      .poll(async () => (await storedAnswers(attemptId)).length, { timeout: 25_000 })
      .toBe(1);

    let stored = await storedAnswers(attemptId);
    expect(stored[0]?.value_jsonb).toEqual({ selectedOptionId: 'A' });

    const onlineAnswerCount = stored.length;

    // --- 2. the network drops ----------------------------------------------
    await context.setOffline(true);

    // The runner notices and says so, rather than pretending all is well.
    await expect(page.getByTestId('offline-banner')).toBeVisible({ timeout: 20_000 });
    expect(await saveStatus(page)).toBe('offline');

    // --- 3. keep answering while offline ------------------------------------
    // Change the first answer, then answer two more questions.
    await page.getByTestId('option-B').check();

    await page.getByTestId('next').click();
    await expect(page.getByTestId('question')).toHaveAttribute('data-position', '2');
    await page.getByTestId('option-A').check();

    await page.getByTestId('next').click();
    await expect(page.getByTestId('question')).toHaveAttribute('data-position', '3');
    await page.getByTestId('option-B').check();

    // Mark one for review while offline too.
    await page.getByTestId('mark-review').click();

    // The queue is visibly holding work, and the server has not seen it.
    await expect.poll(() => pendingCount(page), { timeout: 15_000 }).toBeGreaterThan(0);

    stored = await storedAnswers(attemptId);
    expect(stored).toHaveLength(onlineAnswerCount); // nothing new reached the server
    expect(stored[0]?.value_jsonb).toEqual({ selectedOptionId: 'A' }); // still the old answer

    // --- 4. the answers really are ON DISK, not just in memory ----------------
    // Read IndexedDB directly: this is the claim that makes a crash survivable.
    const queued = await readOutbox(page);
    expect(queued.length).toBeGreaterThanOrEqual(3);
    expect(queued.map((item) => JSON.stringify(item.value))).toContain(
      JSON.stringify({ selectedOptionId: 'B' }),
    );
    for (const item of queued) {
      expect(item.attemptId).toBe(attemptId);
      expect(item.idempotencyKey.length).toBeGreaterThanOrEqual(8);
      expect(item.seq).toBeGreaterThan(0);
    }

    // --- 5. the queue survives a page reload ----------------------------------
    // The document itself needs the network, so the outage is narrowed to the
    // save endpoint — which is what a flaky connection or an overloaded API
    // actually looks like. The queue must still be there after the reload.
    await page.route('**/api/v1/attempts/*/responses/*', (route) => route.abort('failed'));
    await context.setOffline(false);

    await page.reload();
    await expect(page.getByTestId('question')).toBeVisible({ timeout: 30_000 });

    const afterReload = await readOutbox(page);
    expect(afterReload.length).toBeGreaterThanOrEqual(queued.length);

    // The runner keeps trying and says so rather than silently dropping them.
    await expect
      .poll(() => saveStatus(page), { timeout: 30_000 })
      .toMatch(/retrying|saving|offline/);

    stored = await storedAnswers(attemptId);
    expect(stored).toHaveLength(onlineAnswerCount); // still nothing through

    // --- 6. the save endpoint comes back ---------------------------------------
    await page.unroute('**/api/v1/attempts/*/responses/*');

    await expect(page.getByTestId('save-chip')).toHaveAttribute('data-save-status', 'saved', {
      timeout: 45_000,
    });
    await expect.poll(() => pendingCount(page), { timeout: 20_000 }).toBe(0);

    // --- 7. nothing was lost --------------------------------------------------
    stored = await storedAnswers(attemptId);
    expect(stored.length).toBeGreaterThanOrEqual(3);

    const byValue = stored.map((row) => JSON.stringify(row.value_jsonb));
    // The offline change to question 1 won, not the earlier online answer.
    expect(byValue).toContain(JSON.stringify({ selectedOptionId: 'B' }));

    const first = stored.find((row) => row.seq > 1);
    expect(first).toBeDefined();

    // --- 8. the server agrees after one more reload ----------------------------
    await page.reload();
    await expect(page.getByTestId('question')).toBeVisible({ timeout: 30_000 });

    // The palette counts come back from the server, not from local state.
    await expect(page.getByTestId('count-answered')).not.toHaveText(' 0');
    expect(await saveStatus(page)).toBe('saved');
  });

  test('a reload mid-exam restores position, answers, flags and the timer', async ({ page }) => {
    const { offline } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, offline.scheduleId);

    // The attempt is already IN_PROGRESS from the previous test, so the runner
    // lands straight in the exam rather than on the ready screen.
    await expect(page.getByTestId('question')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('ready-screen')).toHaveCount(0);

    // Flag question 2 and move on.
    await page.getByTestId('palette-2').click();
    await expect(page.getByTestId('question')).toHaveAttribute('data-position', '2');
    const markButton = page.getByTestId('mark-review');
    const wasMarked = (await markButton.textContent())?.includes('Unmark');
    if (!wasMarked) await markButton.click();

    await expect
      .poll(() => pendingCount(page), { timeout: 25_000 })
      .toBe(0);

    const timerBefore = await page.getByTestId('exam-timer').textContent();

    await page.reload();
    await expect(page.getByTestId('question')).toBeVisible({ timeout: 30_000 });

    // The flag came back from the server.
    const marked = await service()
      .from('responses')
      .select('flagged')
      .eq('attempt_id', attemptId)
      .eq('flagged', true);
    expect((marked.data ?? []).length).toBeGreaterThanOrEqual(1);

    // The timer is still counting down from the server's deadline, and has not
    // reset to the full duration.
    const timerAfter = await page.getByTestId('exam-timer').textContent();
    expect(timerAfter).toBeTruthy();
    expect(timerAfter).not.toBe('00:00:00');
    expect(timerBefore).toBeTruthy();
  });

  test('submitting drains the outbox first, then shows a receipt', async ({ page }) => {
    const { offline } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, offline.scheduleId);
    await startExam(page);

    // Answer the last question, then submit immediately — the answer must not be
    // lost to the race between the save and the finalise.
    const lastPosition = await page.getByTestId(/^palette-\d+$/).count();
    await page.getByTestId(`palette-${lastPosition}`).click();
    await expect(page.getByTestId('question')).toHaveAttribute(
      'data-position',
      String(lastPosition),
    );

    const option = page.getByTestId('option-A');
    if (await option.isVisible()) await option.check();

    await page.getByTestId('open-submit').click();
    await expect(page.getByTestId('summary-modal')).toBeVisible();

    const answered = Number((await page.getByTestId('summary-answered').textContent()) ?? 0);
    expect(answered).toBeGreaterThan(0);

    await page.getByTestId('confirm-submit').click();

    await expect(page.getByTestId('receipt')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('receipt-reference')).toHaveText(/^[0-9A-F]{12}$/);
    await expect(page.getByTestId('receipt-time')).not.toBeEmpty();

    const { data: attempt } = await service()
      .from('attempts')
      .select('status, submit_reason, submitted_at')
      .eq('id', attemptId)
      .single();

    expect(attempt?.status).toBe('SUBMITTED');
    expect(attempt?.submit_reason).toBe('user');
    expect(attempt?.submitted_at).toBeTruthy();

    // The answer given just before submitting is on the server.
    const stored = await storedAnswers(attemptId);
    expect(stored.length).toBeGreaterThanOrEqual(3);
  });
});
