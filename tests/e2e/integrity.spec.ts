import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import {
  fixtures,
  openExam,
  signInAsInvigilator,
  signInAsStudent,
  startExam,
} from './fixtures';

/**
 * PASS 5 EXIT CHECK — integrity and invigilation, end to end.
 *
 * The claims:
 *
 *   * a candidate who exceeds the exam's warning allowance is suspended AND
 *     submitted **by the server**, with the reason recorded;
 *   * the count is the SERVER's — it survives a reload and survives clearing
 *     every byte of client state;
 *   * an invigilator's REOPEN puts the paper back in their hands on a new
 *     deadline, and they can answer again.
 *
 * ## How "switching away" is simulated
 *
 * By dispatching a real `blur` on the window, which is what Chrome raises when a
 * candidate alt-tabs. Driving a genuine OS-level tab switch from a headless
 * browser is not reliable, and the thing under test is not the browser's event
 * plumbing — it is what the SERVER does with the report. Every assertion below
 * is made against the database or against a freshly loaded page.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/** One act of leaving the paper. */
async function leaveTheExam(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
}

/**
 * The server coalesces counted events inside a two-second window, so one
 * alt-tab cannot burn two warnings. Waiting it out is the only honest way to
 * make the next event count.
 */
async function pastCoalesceWindow(page: Page) {
  await page.waitForTimeout(2_600);
}

async function countedEvents(attemptId: string): Promise<number> {
  const { count } = await service()
    .from('integrity_events')
    .select('id', { count: 'exact', head: true })
    .eq('attempt_id', attemptId)
    .eq('counted', true);
  return count ?? 0;
}

test.describe('T1 integrity: warn, then suspend', () => {
  test('exceeding the allowance suspends and submits the attempt server-side', async ({
    page,
  }) => {
    const { integrity } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, integrity.scheduleId);

    /**
     * The conditions are stated BEFORE the declaration is signed.
     *
     * A candidate agreeing to a rule they have not been shown has not agreed to
     * anything, and "Warning 1 of 2" halfway through a paper is a poor moment to
     * learn that switching tabs was ever counted.
     */
    const rules = page.getByTestId('integrity-rules');
    await expect(rules).toBeVisible();
    await expect(rules).toContainText('recorded and counted');
    await expect(rules).toContainText('2 warnings');
    await expect(rules).toContainText('submitted automatically');
    await expect(rules).toContainText('does not reset it');

    await startExam(page);

    await expect(page.getByTestId('integrity-chip')).toBeVisible();
    await expect(page.getByTestId('integrity-chip')).toHaveAttribute('data-max', '2');

    // --- an answer, so we can prove nothing is lost later --------------------
    await page.getByTestId('option-A').check();
    await expect
      .poll(
        async () => {
          const { data } = await service()
            .from('responses')
            .select('attempt_item_id')
            .eq('attempt_id', attemptId);
          return (data ?? []).length;
        },
        { timeout: 20_000 },
      )
      .toBe(1);

    // --- warning 1 of 2 -------------------------------------------------------
    await leaveTheExam(page);

    const warning = page.getByTestId('integrity-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toHaveAttribute('data-warning-number', '1');
    await expect(warning).toHaveAttribute('data-warning-max', '2');
    await expect(warning).toContainText('Warning 1 of 2');

    expect(await countedEvents(attemptId)).toBe(1);

    await page.getByTestId('integrity-acknowledge').click();
    await expect(warning).toBeHidden();
    await expect(page.getByTestId('integrity-chip')).toHaveAttribute('data-counted', '1');

    // --- THE COUNT IS THE SERVER'S -------------------------------------------
    // Everything the browser could possibly be holding it in is destroyed:
    // localStorage, sessionStorage (which is where the exam session id lives)
    // and the IndexedDB answer outbox. Then the page is reloaded from scratch.
    await page.evaluate(async () => {
      localStorage.clear();
      sessionStorage.clear();
      const databases = (await indexedDB.databases?.()) ?? [];
      for (const database of databases) {
        if (database.name) indexedDB.deleteDatabase(database.name);
      }
    });

    await page.reload();
    await startExam(page);

    // Still one. Nothing a candidate can reach was ever the source of truth.
    await expect(page.getByTestId('integrity-chip')).toHaveAttribute('data-counted', '1');
    expect(await countedEvents(attemptId)).toBe(1);

    // --- warning 2 of 2: the last warning is still a warning ------------------
    await pastCoalesceWindow(page);
    await leaveTheExam(page);

    await expect(warning).toBeVisible();
    await expect(warning).toHaveAttribute('data-warning-number', '2');
    await expect(warning).toContainText('last warning');
    await page.getByTestId('integrity-acknowledge').click();

    // Not suspended yet — "exceeds" means the NEXT one.
    const { data: stillLive } = await service()
      .from('attempts')
      .select('status')
      .eq('id', attemptId)
      .single();
    expect(stillLive?.status).toBe('IN_PROGRESS');

    // --- the third counted event exceeds the allowance ------------------------
    await pastCoalesceWindow(page);
    await leaveTheExam(page);

    await expect(page.getByTestId('suspended-screen')).toBeVisible({ timeout: 20_000 });

    // --- the SERVER did it ----------------------------------------------------
    const { data: suspended } = await service()
      .from('attempts')
      .select('status, submit_reason, submitted_at')
      .eq('id', attemptId)
      .single();

    expect(suspended?.status).toBe('AUTO_SUBMITTED');
    expect(suspended?.submit_reason).toBe('integrity_suspended');
    expect(suspended?.submitted_at).toBeTruthy();

    const { data: events } = await service()
      .from('integrity_events')
      .select('type')
      .eq('attempt_id', attemptId)
      .eq('type', 'auto_suspended');
    expect((events ?? []).length).toBe(1);

    const { data: audit } = await service()
      .from('audit_log')
      .select('action, actor_id')
      .eq('entity_id', attemptId)
      .eq('action', 'attempt.integrity_suspend');
    expect((audit ?? []).length).toBe(1);
    // Nobody was signed in as the actor: the system ended it.
    expect(audit?.[0]?.actor_id).toBeNull();

    // --- the answer given before the suspension is still there ----------------
    const { data: kept } = await service()
      .from('responses')
      .select('attempt_item_id, value_jsonb')
      .eq('attempt_id', attemptId);
    expect((kept ?? []).length).toBe(1);

    // --- and a late write is refused, exactly as after any submit -------------
    const { data: items } = await service()
      .from('attempt_items')
      .select('id')
      .eq('attempt_id', attemptId)
      .order('position');

    const late = await page.request.put(
      `/api/v1/attempts/${attemptId}/responses/${items![1]!.id}`,
      {
        data: {
          value: { selectedOptionId: 'B' },
          seq: 500,
          idempotencyKey: `after-suspend-${Date.now()}`,
        },
      },
    );
    expect(late.status()).toBe(423);

    const { data: unchanged } = await service()
      .from('responses')
      .select('attempt_item_id')
      .eq('attempt_id', attemptId);
    expect((unchanged ?? []).length).toBe(1);

    // --- a reload still shows the suspension, not a fresh paper ---------------
    await page.reload();
    await expect(page.getByTestId('suspended-screen')).toBeVisible({ timeout: 20_000 });
  });

  test('an invigilator reopens the suspended attempt and the candidate resumes', async ({
    browser,
  }) => {
    const { integrity } = fixtures();

    const { data: attempt } = await service()
      .from('attempts')
      .select('id, status, deadline_at')
      .eq('schedule_id', integrity.scheduleId)
      .single();

    const attemptId = attempt!.id;
    expect(attempt?.status).toBe('AUTO_SUBMITTED');

    // --- the invigilator, in their own browser --------------------------------
    const staff = await browser.newContext();
    const staffPage = await staff.newPage();

    try {
      await signInAsInvigilator(staffPage);
      await staffPage.goto(`/invigilator/schedules/${integrity.scheduleId}`);

      // The board shows the sitting, and shows it as suspended with its flags.
      await expect(staffPage.getByTestId('live-table')).toBeVisible();
      await expect(staffPage.getByTestId(`state-${attemptId}`)).toContainText('Suspended');
      await expect(staffPage.getByTestId(`flags-${attemptId}`)).toHaveText('3');

      await staffPage.getByTestId(`reopen-${attemptId}`).click();
      await expect(staffPage.getByTestId('confirm-action')).toBeVisible();
      await staffPage.getByTestId('action-minutes').fill('20');
      await staffPage
        .getByTestId('action-reason')
        .fill('suspended in error — candidate was at the desk throughout');
      await staffPage.getByTestId('confirm-action-button').click();

      await expect(staffPage.getByTestId('live-message')).toContainText('Reopened');
    } finally {
      await staffPage.close();
      await staff.close();
    }

    // --- the server really reopened it ----------------------------------------
    const { data: reopened } = await service()
      .from('attempts')
      .select('status, submit_reason, submitted_at, deadline_at, reopened_count')
      .eq('id', attemptId)
      .single();

    expect(reopened?.status).toBe('IN_PROGRESS');
    expect(reopened?.submit_reason).toBeNull();
    expect(reopened?.submitted_at).toBeNull();
    expect(reopened?.reopened_count).toBe(1);

    /**
     * A reopen grants a FRESH allowance measured from now — the twenty minutes
     * the invigilator typed — and deliberately not the remainder of the
     * original window. It is a decision about how long this candidate now needs,
     * not an attempt to reconstruct a clock that has already stopped, and it is
     * why the new deadline can be earlier OR later than the old one.
     */
    const newDeadline = Date.parse(reopened!.deadline_at!);
    const granted = newDeadline - Date.now();
    expect(granted).toBeGreaterThan(18 * 60_000);
    expect(granted).toBeLessThanOrEqual(21 * 60_000);

    // --- audited three ways ---------------------------------------------------
    const { data: actions } = await service()
      .from('invigilator_actions')
      .select('action, reason, actor_id')
      .eq('attempt_id', attemptId)
      .eq('action', 'reopen');
    expect((actions ?? []).length).toBe(1);
    expect(actions?.[0]?.reason).toContain('suspended in error');
    expect(actions?.[0]?.actor_id).not.toBeNull();

    const { data: audit } = await service()
      .from('audit_log')
      .select('action')
      .eq('entity_id', attemptId)
      .eq('action', 'attempt.reopen');
    expect((audit ?? []).length).toBe(1);

    // --- the candidate can answer again ---------------------------------------
    const candidate = await browser.newContext();
    const candidatePage = await candidate.newPage();

    try {
      await signInAsStudent(candidatePage);
      await candidatePage.goto(`/exam/${attemptId}`);

      await expect(candidatePage.getByTestId('question')).toBeVisible({ timeout: 30_000 });
      // The suspension screen is gone.
      await expect(candidatePage.getByTestId('suspended-screen')).toHaveCount(0);

      await candidatePage.getByTestId('next').click();
      await expect(candidatePage.getByTestId('question')).toHaveAttribute('data-position', '2');
      await candidatePage.getByTestId('option-B').check();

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
        .toBe(2);
    } finally {
      await candidatePage.close();
      await candidate.close();
    }
  });
});

test.describe('one candidate, one live exam session', () => {
  test('a second sign-in takes the exam over and the first can no longer save', async ({
    browser,
  }) => {
    const { session } = fixtures();

    const first = await browser.newContext();
    const firstPage = await first.newPage();
    const second = await browser.newContext();
    const secondPage = await second.newPage();

    try {
      // --- the candidate starts on machine one ------------------------------
      await signInAsStudent(firstPage);
      const attemptId = await openExam(firstPage, session.scheduleId);
      await startExam(firstPage);

      await firstPage.getByTestId('option-A').check();
      await expect
        .poll(
          async () => {
            const { data } = await service()
              .from('responses')
              .select('attempt_item_id')
              .eq('attempt_id', attemptId);
            return (data ?? []).length;
          },
          { timeout: 20_000 },
        )
        .toBe(1);

      const { data: claimed } = await service()
        .from('attempts')
        .select('active_session_id')
        .eq('id', attemptId)
        .single();
      const firstSessionId = claimed?.active_session_id;
      expect(firstSessionId).toBeTruthy();

      // --- a SECOND sign-in, same account, different browser ------------------
      await signInAsStudent(secondPage);
      await secondPage.goto(`/exam/${attemptId}`);
      await expect(secondPage.getByTestId('question')).toBeVisible({ timeout: 30_000 });

      // The server now recognises a different session.
      await expect
        .poll(
          async () => {
            const { data } = await service()
              .from('attempts')
              .select('active_session_id')
              .eq('id', attemptId)
              .single();
            return data?.active_session_id ?? '';
          },
          { timeout: 20_000 },
        )
        .not.toBe(firstSessionId);

      // …and recorded the takeover.
      const { data: superseded } = await service()
        .from('integrity_events')
        .select('type, detail_jsonb')
        .eq('attempt_id', attemptId)
        .eq('type', 'session_superseded');
      expect((superseded ?? []).length).toBe(1);
      expect(
        (superseded?.[0]?.detail_jsonb as { previousSessionId?: string })?.previousSessionId,
      ).toBe(firstSessionId);

      // --- the FIRST session is refused, in the database ----------------------
      const { data: items } = await service()
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position');

      const refused = await firstPage.request.put(
        `/api/v1/attempts/${attemptId}/responses/${items![1]!.id}`,
        {
          data: {
            value: { selectedOptionId: 'C' },
            seq: 10,
            idempotencyKey: `superseded-${Date.now()}`,
            sessionId: firstSessionId,
          },
        },
      );
      expect(refused.status()).toBe(423);

      /**
       * --- and the first window tells the candidate so -----------------------
       *
       * Through the ordinary path: the candidate carries on answering, the save
       * comes back 423, and the runner asks the server what happened rather
       * than guessing. (A RELOAD would not show this — reloading re-claims the
       * session, which is exactly what the superseded screen tells a candidate
       * to do when they cannot find the other window. The tab that loaded last
       * owns the exam, and every takeover is recorded either way.)
       */
      await firstPage.getByTestId('next').click();
      await firstPage.getByTestId('option-C').check();

      await expect(firstPage.getByTestId('superseded-screen')).toBeVisible({ timeout: 30_000 });
      await expect(firstPage.getByTestId('superseded-screen')).toContainText(
        'opened in another window',
      );

      // --- the SECOND window works normally ------------------------------------
      await secondPage.getByTestId('next').click();
      await expect(secondPage.getByTestId('question')).toHaveAttribute('data-position', '2');
      await secondPage.getByTestId('option-B').check();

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
        .toBe(2);
    } finally {
      await firstPage.close();
      await first.close();
      await secondPage.close();
      await second.close();
    }
  });
});
