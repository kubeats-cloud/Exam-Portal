import { expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { fixtures, openExam, signInAsStudent, startExam } from './fixtures';

/**
 * MANDATORY SCENARIO (docs/BUILD-SPEC.md §13): the clock runs out.
 *
 * The claims:
 *   * the server auto-submits the attempt at deadline + grace — the WORKER does
 *     it, not the browser, so closing the laptop changes nothing;
 *   * the attempt ends AUTO_SUBMITTED with reason 'timeout';
 *   * no attempt is lost — the answers given before the deadline are all stored;
 *   * writes arriving after finalisation are REFUSED with a clear message.
 *
 * The fixture is a 45-second exam with a 5-second grace, so this happens for
 * real inside the test rather than being simulated.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

test.describe('timeout and auto-submit', () => {
  test('the server auto-submits when time runs out, and late writes are refused', async ({
    page,
  }) => {
    const { timeout } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, timeout.scheduleId);
    await startExam(page);

    // --- answer a couple of questions before the clock runs out --------------
    await page.getByTestId('option-A').check();

    await page.getByTestId('next').click();
    await expect(page.getByTestId('question')).toHaveAttribute('data-position', '2');
    await page.getByTestId('option-B').check();

    // Poll the SERVER rather than the save chip: the chip starts at "Saved", so
    // asserting on it would pass before either write had been queued.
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

    const { data: beforeDeadline } = await service()
      .from('responses')
      .select('attempt_item_id, value_jsonb')
      .eq('attempt_id', attemptId);
    expect((beforeDeadline ?? []).length).toBe(2);

    // --- the timer should be red: a 45-second exam is well inside 5 minutes ---
    await expect(page.getByTestId('exam-timer')).toHaveAttribute('data-timer-state', 'red');

    // --- wait out the clock ---------------------------------------------------
    // 45s duration + 5s grace, plus slack for the queue and the sweeper.
    const { data: attemptRow } = await service()
      .from('attempts')
      .select('deadline_at, grace_sec')
      .eq('id', attemptId)
      .single();

    const deadlineMs = Date.parse(attemptRow!.deadline_at!);
    const fireAt = deadlineMs + attemptRow!.grace_sec * 1000;
    const waitMs = Math.max(0, fireAt - Date.now()) + 2000;

    // A real wait: the exam clock has to actually run out. There is nothing to
    // poll for here — the deadline is a wall-clock instant.
    await page.waitForTimeout(waitMs);

    // --- the WORKER finalises it, server-side ---------------------------------
    await expect
      .poll(
        async () => {
          const { data } = await service()
            .from('attempts')
            .select('status')
            .eq('id', attemptId)
            .single();
          return data?.status ?? '';
        },
        { timeout: 60_000, intervals: [1000] },
      )
      .toBe('AUTO_SUBMITTED');

    const { data: finalised } = await service()
      .from('attempts')
      .select('status, submit_reason, submitted_at')
      .eq('id', attemptId)
      .single();

    expect(finalised?.status).toBe('AUTO_SUBMITTED');
    expect(finalised?.submit_reason).toBe('timeout');
    expect(finalised?.submitted_at).toBeTruthy();

    // --- nothing was lost ------------------------------------------------------
    const { data: afterDeadline } = await service()
      .from('responses')
      .select('attempt_item_id, value_jsonb')
      .eq('attempt_id', attemptId);

    expect((afterDeadline ?? []).length).toBe((beforeDeadline ?? []).length);
    expect(afterDeadline?.map((row) => JSON.stringify(row.value_jsonb)).sort()).toEqual(
      beforeDeadline?.map((row) => JSON.stringify(row.value_jsonb)).sort(),
    );

    // --- a late write is REFUSED -------------------------------------------------
    const { data: items } = await service()
      .from('attempt_items')
      .select('id')
      .eq('attempt_id', attemptId)
      .order('position');

    const late = await page.request.put(
      `/api/v1/attempts/${attemptId}/responses/${items![2]!.id}`,
      {
        data: {
          value: { selectedOptionId: 'A' },
          seq: 500,
          idempotencyKey: `late-write-${Date.now()}`,
        },
      },
    );

    // 423 Locked: the attempt is finalised, with a message the runner can show.
    expect(late.status()).toBe(423);
    const body = (await late.json()) as { error: string };
    expect(body.error).toContain('already submitted');

    // And the write really did not land.
    const { data: stillTwo } = await service()
      .from('responses')
      .select('attempt_item_id')
      .eq('attempt_id', attemptId);
    expect((stillTwo ?? []).length).toBe((beforeDeadline ?? []).length);

    // --- the runner catches up and shows the receipt --------------------------
    await page.reload();
    await expect(page.getByTestId('receipt')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('receipt-reference')).toHaveText(/^[0-9A-F]{12}$/);
    // The receipt says it was automatic, not that the candidate submitted.
    await expect(page.getByTestId('receipt')).toContainText('time ran out');
  });

  test('the audit trail records the auto-submit', async ({ page }) => {
    const { timeout } = fixtures();
    await signInAsStudent(page);

    const { data: attempt } = await service()
      .from('attempts')
      .select('id')
      .eq('schedule_id', timeout.scheduleId)
      .single();

    const { data: events } = await service()
      .from('audit_log')
      .select('action, actor_id')
      .eq('entity_id', attempt!.id)
      .order('id');

    const actions = (events ?? []).map((row) => row.action);
    expect(actions).toContain('attempt.start');
    expect(actions).toContain('attempt.auto_submit');

    // The auto-submit was the system's doing: no actor.
    const auto = (events ?? []).find((row) => row.action === 'attempt.auto_submit');
    expect(auto?.actor_id).toBeNull();
  });

  test('a candidate cannot restart a finalised attempt', async ({ page }) => {
    const { timeout } = fixtures();
    await signInAsStudent(page);

    const { data: attempt } = await service()
      .from('attempts')
      .select('id')
      .eq('schedule_id', timeout.scheduleId)
      .single();

    const response = await page.request.post(`/api/v1/attempts/${attempt!.id}/start`);
    expect(response.ok()).toBeFalsy();

    const body = (await response.json()) as { error: string };
    expect(body.error).toContain('already submitted');
  });
});
