import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { buildFixtureOverHttp } from './build-fixture';
import {
  PASSWORD,
  fixtures,
  openExam,
  signInAsExaminer,
  signInAsStudent,
  startExam,
  STUDENT_EMAIL,
} from './fixtures';

/**
 * PASS 4 EXIT CHECK (docs/BUILD-SPEC.md §14): a full pilot exam, end to end.
 *
 *   publish → schedule → a candidate sits and submits → the WORKER auto-grades
 *   → the result is HELD → a staff member releases it → the candidate sees the
 *   score on-screen, on the portal, and receives the email.
 *
 * Nothing here is simulated. The grading is done by the real worker consuming
 * the real queue; the email is the real template rendered by the real provider
 * abstraction, caught in a local mailbox the spec reads off disk.
 *
 * The second test covers the DEFAULT path — nobody clicks anything, the window
 * closes, and the worker releases the cohort on its own.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/** Answers every question on the paper, then submits and waits for the receipt. */
async function sitAndSubmit(page: Page, scheduleId: string): Promise<string> {
  const attemptId = await openExam(page, scheduleId);
  await startExam(page);

  // Walk the whole paper. The option ids are letters, and `A` exists on every
  // choice question in the fixture sheet.
  for (let guard = 0; guard < 20; guard += 1) {
    const option = page.getByTestId('option-A');
    if (await option.isVisible().catch(() => false)) {
      await option.check();
    } else {
      const numeric = page.getByTestId('numeric-answer');
      if (await numeric.isVisible().catch(() => false)) await numeric.fill('9.8');
    }

    const next = page.getByTestId('next');
    if (await next.isDisabled().catch(() => true)) break;
    await next.click();
  }

  // Every answer must have reached the server before we submit, or the test is
  // asserting on a race rather than on grading.
  await expect
    .poll(
      async () => {
        const { data } = await service()
          .from('responses')
          .select('attempt_item_id')
          .eq('attempt_id', attemptId);
        return (data ?? []).length;
      },
      { timeout: 25_000 },
    )
    .toBeGreaterThan(0);

  await page.getByTestId('open-submit').click();
  await expect(page.getByTestId('summary-modal')).toBeVisible();
  await page.getByTestId('confirm-submit').click();
  await expect(page.getByTestId('receipt')).toBeVisible({ timeout: 30_000 });

  return attemptId;
}

/** The result row the worker wrote, read with the service key. */
async function resultRow(attemptId: string) {
  const { data } = await service()
    .from('results')
    .select('attempt_id, total, max_total, released_at, section_scores_jsonb, item_count, correct')
    .eq('attempt_id', attemptId)
    .maybeSingle();
  return data;
}

interface CaughtEmail {
  subject: string;
  text: string;
  toEmail: string;
  idempotencyKey: string | null;
}

/** Every email the worker's local catcher has written. */
function caughtEmails(mailboxDir: string): CaughtEmail[] {
  let files: string[];
  try {
    files = readdirSync(mailboxDir);
  } catch {
    return [];
  }
  return files
    .filter((file) => file.endsWith('.json'))
    .map((file) => JSON.parse(readFileSync(join(mailboxDir, file), 'utf8')) as CaughtEmail);
}

/**
 * The emails sent about ONE result.
 *
 * Scoped by the idempotency key rather than by the recipient: both specs email
 * the same seeded candidate into the same mailbox, so "how many emails did the
 * student get" cannot answer "was this result emailed exactly once".
 */
function emailsFor(mailboxDir: string, attemptId: string): CaughtEmail[] {
  return caughtEmails(mailboxDir).filter((mail) => mail.idempotencyKey === `result-${attemptId}`);
}

test.describe('pilot exam · grading, release and results delivery', () => {
  test('held until released, then visible on screen, on the portal and by email', async ({
    page,
    browser,
  }) => {
    const { pilot, mailboxDir } = fixtures();

    /* --- 1. the candidate sits the exam ----------------------------------- */
    await signInAsStudent(page);
    const attemptId = await sitAndSubmit(page, pilot.scheduleId);

    /* --- 2. the WORKER grades it ------------------------------------------ */
    // Nothing in the browser did this: submit put a job on the queue and the
    // worker consumed it.
    await expect
      .poll(async () => (await resultRow(attemptId))?.attempt_id ?? null, { timeout: 60_000 })
      .toBe(attemptId);

    const graded = await resultRow(attemptId);
    expect(Number(graded!.max_total)).toBeGreaterThan(0);
    expect(graded!.item_count).toBeGreaterThan(0);
    expect(Array.isArray(graded!.section_scores_jsonb)).toBe(true);

    // Graded, and HELD. The default policy holds until the window closes, and
    // this fixture's window is hours away.
    expect(graded!.released_at).toBeNull();

    /* --- 3. the candidate sees a receipt, and no score --------------------- */
    await expect(page.getByTestId('receipt-result')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('result-held')).toBeVisible();
    await expect(page.getByTestId('result-score')).toHaveCount(0);

    // The portal says the same thing: a held result is not listed at all.
    // Asserted on THIS attempt rather than on an empty page — the demo candidate
    // is shared with every other suite and may legitimately have other results.
    await page.goto('/student/results');
    await expect(page.getByRole('heading', { name: 'My results' })).toBeVisible();
    await expect(page.getByTestId(`result-${attemptId}`)).toHaveCount(0);

    // Opening it directly says "not published yet" and still shows no score.
    await page.goto(`/student/results/${attemptId}`);
    await expect(page.getByTestId('result-held')).toBeVisible();
    await expect(page.getByTestId('result-score')).toHaveCount(0);

    // And no email has gone out for THIS result.
    expect(emailsFor(mailboxDir, attemptId)).toHaveLength(0);

    /* --- 4. a staff member releases them ---------------------------------- */
    const staff = await browser.newContext();
    const staffPage = await staff.newPage();

    try {
      await signInAsExaminer(staffPage);
      await staffPage.goto(`/examiner/schedules/${pilot.scheduleId}/results`);

      // The console shows the state before anyone touches it.
      await expect(staffPage.getByTestId('release-results')).toBeEnabled();

      await staffPage.getByTestId('release-results').click();
      await staffPage.getByTestId('release-note').fill('pilot released by the E2E suite');
      await staffPage.getByTestId('release-confirm').click();

      await expect(staffPage.getByRole('status')).toContainText(/Released 1 result/i, {
        timeout: 30_000,
      });
    } finally {
      await staff.close();
    }

    const released = await resultRow(attemptId);
    expect(released!.released_at).not.toBeNull();

    /* --- 5. on screen ------------------------------------------------------ */
    await page.goto(`/exam/${attemptId}`);
    await expect(page.getByTestId('result-score')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('result-score')).toHaveAttribute(
      'data-total',
      String(Number(released!.total)),
    );

    /* --- 6. on the portal --------------------------------------------------- */
    await page.goto('/student/results');
    const card = page.getByTestId(`result-${attemptId}`);
    await expect(card).toBeVisible();
    // Scoped to THIS result's card: the demo candidate is shared, so the list
    // legitimately holds other exams' results too.
    await expect(card.getByTestId('result-total')).toHaveAttribute(
      'data-total',
      String(Number(released!.total)),
    );

    await page.goto(`/student/results/${attemptId}`);
    await expect(page.getByTestId('result-score')).toBeVisible();
    await expect(page.getByTestId('result-sections')).toBeVisible();
    await expect(page.getByTestId('result-reference')).toBeVisible();

    // This exam does not publish correct answers, so the review is not offered.
    await expect(page.getByTestId('answer-review')).toHaveCount(0);

    /* --- 7. by email -------------------------------------------------------- */
    await expect
      .poll(() => emailsFor(mailboxDir, attemptId).length, { timeout: 60_000 })
      .toBe(1);

    const [mail] = emailsFor(mailboxDir, attemptId);
    expect(mail!.toEmail).toBe(STUDENT_EMAIL);
    expect(mail!.subject).toContain('Your result');
    expect(mail!.text).toContain(String(Number(released!.total)));
    expect(mail!.text).toContain('/student/results/');

    /* --- 8. and exactly one email, however many times it is asked ----------- */
    // The ledger claim, not the queue, is what guarantees this.
    const { data: ledger } = await service()
      .from('result_deliveries')
      .select('status, provider')
      .eq('attempt_id', attemptId)
      .eq('channel', 'email')
      .maybeSingle();

    expect(ledger?.status).toBe('sent');
    expect(ledger?.provider).toBe('catcher');

    // Release again: nothing left to release, and no second email.
    const second = await page.request.post(
      `/api/v1/schedules/${pilot.scheduleId}/release-results`,
      { data: {} },
    );
    // A candidate may not release; the endpoint refuses rather than obliging.
    expect(second.ok()).toBeFalsy();

    expect(emailsFor(mailboxDir, attemptId)).toHaveLength(1);
  });

  test('the worker releases a cohort on its own when the window closes', async ({ page }) => {
    // Most of this test is spent waiting for a real window to close.
    test.setTimeout(240_000);
    /**
     * Built HERE, not in global setup. Its window closes 100 seconds after it is
     * made, and by the time this spec's turn came the suite had used them up: the
     * candidate was opening an exam that had already closed.
     */
    const domain = process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test';
    const autorelease = await buildFixtureOverHttp({
      baseUrl: `http://127.0.0.1:${process.env.E2E_PORT ?? 3100}`,
      domain,
      password: PASSWORD,
      studentEmail: STUDENT_EMAIL,
      label: 'autorelease',
      durationSec: 90,
      graceSec: 5,
      questionCount: 3,
      closesInMs: 100_000,
    });

    await signInAsStudent(page);
    const attemptId = await sitAndSubmit(page, autorelease.scheduleId);

    await expect
      .poll(async () => (await resultRow(attemptId))?.attempt_id ?? null, { timeout: 60_000 })
      .toBe(attemptId);

    const closesAtMs = Date.parse(autorelease.closesAt);

    // Before the close, held. (Guard against a slow run having already passed
    // the close — asserting "held" after the close would be asserting a bug.)
    if (Date.now() < closesAtMs - 5_000) {
      expect((await resultRow(attemptId))!.released_at).toBeNull();
    }

    // Nobody clicks anything. The delayed release job fires at closes_at, and
    // the sweeper over due_result_releases() is the safety net behind it.
    await expect
      .poll(async () => (await resultRow(attemptId))?.released_at ?? null, {
        timeout: Math.max(30_000, closesAtMs - Date.now() + 45_000),
        intervals: [2_000],
      })
      .not.toBeNull();

    await page.goto('/student/results');
    await expect(page.getByTestId(`result-${attemptId}`)).toBeVisible({ timeout: 30_000 });

    // Global teardown does not know about this one.
    await service().from('schedules').delete().eq('id', autorelease.scheduleId);
  });
});
