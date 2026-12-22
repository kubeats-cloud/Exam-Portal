import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { fixtures, openExam, signInAsStudent, startExam } from './fixtures';

/**
 * PASS 10 EXIT CHECK — navigation and timing modes, end to end.
 *
 * The claims, each asserted against the SERVER and not only against the screen:
 *
 *   * a LINEAR paper refuses going back to an answered question — the control is
 *     disabled, and the write is refused if a client sends it anyway;
 *   * a SECTIONAL paper asks before locking a section, locks it, and then
 *     refuses every answer in it;
 *   * a PER-SECTION timer expiring locks that section SERVER-SIDE while the
 *     candidate does nothing, and the paper carries on into the next section
 *     rather than ending.
 *
 * ## Why each spec also pokes the API directly
 *
 * A disabled button proves the UI is honest; it does not prove the exam is
 * safe. Every mode here is therefore checked twice — once through the controls a
 * candidate uses, and once by sending the write a tampered client would send.
 * The second is the one that matters, and it is the one Postgres answers.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/**
 * Answers the question on screen and waits for the SERVER to have it.
 *
 * Polling the save chip would prove nothing: it starts at "Saved" with zero
 * pending, so a chip assertion passes before the write is even queued (the Pass 3
 * lesson, written down in that pass's verification doc). Every mode here turns
 * on what the server believes, so the wait is on the server's own count of
 * answered responses.
 */
async function answerCurrent(page: Page, attemptId: string, expectedAnswered: number) {
  const first = page.locator('[data-testid="question"] input[type="radio"]').first();
  await first.check();

  await expect
    .poll(
      async () => {
        const response = await page.request.get(`/api/v1/attempts/${attemptId}`);
        if (!response.ok()) return -1;
        const state = (await response.json()) as {
          responses: Array<{ value: unknown }>;
        };
        return state.responses.filter(
          (row) =>
            row.value !== null &&
            typeof row.value === 'object' &&
            Boolean((row.value as { selectedOptionId?: string | null }).selectedOptionId),
        ).length;
      },
      { timeout: 20_000, intervals: [250, 500, 1_000] },
    )
    .toBeGreaterThanOrEqual(expectedAnswered);
}

/** What the server says about this attempt's sections. */
async function serverSections(page: Page, attemptId: string) {
  const response = await page.request.get(`/api/v1/attempts/${attemptId}/sections`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as {
    mode: { navigation: string; timing: string; allowSectionReentry: boolean };
    currentSectionId: string | null;
    sections: Array<{
      sectionId: string;
      title: string;
      status: string;
      lockReason: string | null;
      positions: number[];
      deadlineAt: string | null;
    }>;
  };
}

/**
 * This tab's exam session id.
 *
 * Every direct API probe below has to carry it. The runner claims the attempt's
 * session on mount (Pass 5, "one candidate, one live session"), and
 * `save_response()` refuses a write that does not carry the claimed id BEFORE it
 * considers anything about sections — which is the correct refusal order and is
 * exactly what the first run of this spec was told instead of the answer it was
 * looking for.
 */
async function sessionIdOf(page: Page, attemptId: string): Promise<string> {
  const id = await page.evaluate(
    (attempt) => window.sessionStorage.getItem(`exam-session:${attempt}`),
    attemptId,
  );
  expect(id, 'the runner should have claimed an exam session').toBeTruthy();
  return id as string;
}

/** The attempt item id at a paper position, read as the service role. */
async function itemAt(attemptId: string, position: number): Promise<string> {
  const { data } = await service()
    .from('attempt_items')
    .select('id')
    .eq('attempt_id', attemptId)
    .eq('position', position)
    .single();
  return (data as { id: string }).id;
}

test.describe('Pass 10 · navigation and timing modes', () => {
  test('linear: the paper refuses going back to an answered question', async ({ page }) => {
    const { linear } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, linear.scheduleId);

    // The rule is stated BEFORE the declaration is signed.
    await expect(page.getByTestId('exam-mode-rules')).toContainText(/answered in order/i);
    await expect(page.getByTestId('exam-mode-rules')).toContainText(/SKIP/);

    await startExam(page);

    // Answer question 1, then move on and answer question 2.
    await answerCurrent(page, attemptId, 1);
    await page.getByTestId('next').click();
    await answerCurrent(page, attemptId, 2);

    // Previous is now refused: question 1 is answered and left behind.
    await expect(page.getByTestId('prev')).toBeDisabled();
    // And so is its palette cell.
    await expect(page.getByTestId('palette-1')).toHaveAttribute('data-reachable', 'false');

    /**
     * The SERVER is what actually enforces it. This is the write a tampered
     * client would send, straight at the API with no navigation involved.
     */
    const item1 = await itemAt(attemptId, 1);
    const refused = await page.request.put(`/api/v1/attempts/${attemptId}/responses/${item1}`, {
      data: {
        value: { selectedOptionId: 'opt-2' },
        seq: 500,
        idempotencyKey: `e2e-linear-${Date.now()}`,
        visited: true,
        sessionId: await sessionIdOf(page, attemptId),
      },
    });

    expect(refused.status()).toBe(423);
    expect(JSON.stringify(await refused.json())).toMatch(/answered in order/i);

    // Forward is still open, and a SKIPPED question stays reachable.
    await page.getByTestId('next').click();
    await expect(page.getByTestId('question')).toBeVisible();
    await page.getByTestId('next').click();
    await answerCurrent(page, attemptId, 3);
    await expect(page.getByTestId('palette-3')).toHaveAttribute('data-reachable', 'true');
  });

  test('sectional: finishing a section locks it, and it cannot be reopened', async ({ page }) => {
    const { sectional } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, sectional.scheduleId);

    await expect(page.getByTestId('exam-mode-rules')).toContainText(/3 sections/);
    await expect(page.getByTestId('exam-mode-rules')).toContainText(/locked and cannot be reopened/i);

    await startExam(page);

    // The server opened the first section when the exam started.
    const opening = await serverSections(page, attemptId);
    expect(opening.mode.navigation).toBe('sectional');
    expect(opening.currentSectionId).toBe(opening.sections[0]!.sectionId);
    expect(opening.sections[0]!.status).toBe('active');
    expect(opening.sections[1]!.status).toBe('not_started');

    await expect(page.getByTestId('section-bar')).toBeVisible();
    await expect(page.getByTestId('section-tab-1')).toHaveAttribute('data-status', 'active');
    // A later section is visible but not reachable: sections run in order.
    await expect(page.getByTestId('section-tab-3')).toBeDisabled();

    await answerCurrent(page, attemptId, 1);

    // Leaving is CONFIRMED, and the confirmation names what it costs.
    await page.getByTestId('finish-section').click();
    await expect(page.getByTestId('leave-section-modal')).toBeVisible();
    await expect(page.getByTestId('leave-section-modal')).toContainText('Part A');
    await expect(page.getByTestId('leave-section-unanswered')).toContainText(/1 question/);

    // Backing out leaves everything as it was.
    await page.getByTestId('leave-section-cancel').click();
    await expect(page.getByTestId('leave-section-modal')).toHaveCount(0);
    expect((await serverSections(page, attemptId)).sections[0]!.status).toBe('active');

    // Now actually finish it.
    await page.getByTestId('finish-section').click();
    await page.getByTestId('leave-section-confirm').click();

    await expect
      .poll(async () => (await serverSections(page, attemptId)).sections[0]!.status, {
        timeout: 15_000,
      })
      .toBe('locked');

    const afterFinish = await serverSections(page, attemptId);
    expect(afterFinish.sections[0]!.lockReason).toBe('submitted');
    expect(afterFinish.sections[1]!.status).toBe('active');
    expect(afterFinish.currentSectionId).toBe(afterFinish.sections[1]!.sectionId);

    await expect(page.getByTestId('section-tab-1')).toHaveAttribute('data-status', 'locked');
    await expect(page.getByTestId('section-tab-1')).toBeDisabled();
    // The candidate is in Part B and can answer there.
    await expect(page.getByTestId('question')).toBeVisible();

    /**
     * And the locked section refuses writes, whatever the client does. This is
     * the whole claim of sectional mode.
     */
    const lockedItem = await itemAt(attemptId, afterFinish.sections[0]!.positions[1]!);
    const refused = await page.request.put(
      `/api/v1/attempts/${attemptId}/responses/${lockedItem}`,
      {
        data: {
          value: { selectedOptionId: 'opt-1' },
          seq: 400,
          idempotencyKey: `e2e-sectional-${Date.now()}`,
          visited: true,
          sessionId: await sessionIdOf(page, attemptId),
        },
      },
    );
    expect(refused.status()).toBe(423);
    expect(JSON.stringify(await refused.json())).toMatch(/completed|no longer be changed/i);

    // Re-entering is refused too.
    const reenter = await page.request.post(
      `/api/v1/attempts/${attemptId}/sections/${afterFinish.sections[0]!.sectionId}/enter`,
      { data: { sessionId: await sessionIdOf(page, attemptId) } },
    );
    expect(reenter.status()).toBe(423);
    expect(JSON.stringify(await reenter.json())).toMatch(/cannot be reopened/i);
  });

  test('per-section timing: the clock runs out and the section locks server-side', async ({
    page,
  }) => {
    const { sectionTime } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, sectionTime.scheduleId);

    await expect(page.getByTestId('exam-mode-rules')).toContainText(/own time limit/i);
    await startExam(page);

    // The section timer is on screen, and it is the SECTION's, not the exam's.
    await expect(page.getByTestId('section-timer')).toBeVisible();
    const opening = await serverSections(page, attemptId);
    expect(opening.mode.timing).toBe('section');
    expect(opening.sections[0]!.deadlineAt).not.toBeNull();

    await answerCurrent(page, attemptId, 1);

    /**
     * Now do NOTHING.
     *
     * The candidate sits on the question while the section's 25 seconds run out.
     * Nothing in the browser decides anything: the WORKER's delayed job (and its
     * sweeper behind it) locks the section, and the runner learns about it from
     * the heartbeat.
     */
    await expect
      .poll(async () => (await serverSections(page, attemptId)).sections[0]!.status, {
        timeout: 90_000,
        intervals: [2_000],
      })
      .toBe('locked');

    const expired = await serverSections(page, attemptId);
    expect(expired.sections[0]!.lockReason).toBe('expired');
    // A section expiring is NOT the exam ending.
    expect(expired.sections[1]!.status).not.toBe('locked');

    const { data: attempt } = await service()
      .from('attempts')
      .select('status')
      .eq('id', attemptId)
      .single();
    expect((attempt as { status: string }).status).toBe('IN_PROGRESS');

    /**
     * A late write into the expired section is refused — including one sent
     * while the candidate was "offline" and the browser never saw the lock.
     */
    const lateItem = await itemAt(attemptId, expired.sections[0]!.positions[1]!);
    const refused = await page.request.put(`/api/v1/attempts/${attemptId}/responses/${lateItem}`, {
      data: {
        value: { selectedOptionId: 'opt-1' },
        seq: 900,
        idempotencyKey: `e2e-late-${Date.now()}`,
        visited: true,
        sessionId: await sessionIdOf(page, attemptId),
      },
    });
    expect(refused.status()).toBe(423);
    // Quote-agnostic: JSON.stringify escapes the quotes around the section title.
    expect(JSON.stringify(await refused.json())).toMatch(/time for .?.?Part A.?.? has ended/i);

    // The runner has been told, and offers the way on. It learns from the
    // heartbeat, which is every 30 seconds, so allow for a whole one.
    await expect(page.getByTestId('section-tab-1')).toHaveAttribute('data-status', 'locked', {
      timeout: 40_000,
    });

    const next = await page.request.post(
      `/api/v1/attempts/${attemptId}/sections/${expired.sections[1]!.sectionId}/enter`,
      { data: { sessionId: await sessionIdOf(page, attemptId) } },
    );
    expect(next.ok()).toBeTruthy();

    const afterMove = await serverSections(page, attemptId);
    expect(afterMove.sections[1]!.status).toBe('active');
    expect(afterMove.sections[1]!.deadlineAt).not.toBeNull();
  });
});
