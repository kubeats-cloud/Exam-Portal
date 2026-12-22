import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import {
  fixtures,
  openExam,
  signInAsGrader,
  signInAsStudent,
  startExam,
} from './fixtures';

/**
 * Pass 8's exit checks, in the real application.
 *
 * One candidate sits a paper carrying an MCQ, an essay, a photo answer and a
 * file answer; answers the photo question through **all three** of §15.2's
 * capture methods, including a genuine QR-to-phone round trip; submits; a grader
 * marks the two manual items **blind** against a rubric; and the combined result
 * reaches the candidate.
 *
 * ## What is real here, and what is simulated
 *
 * Everything is real except the phone itself. The camera is Chromium's fake
 * device (configured in `playwright.config.ts`), which serves an actual video
 * stream the runner draws to a canvas and uploads as a JPEG — the server sniffs,
 * stores and scans it like any other file. The "phone" is a SECOND BROWSER
 * CONTEXT with no session at all, which is the honest simulation: what matters
 * about the QR hand-off is that an unauthenticated device, holding only the
 * token, can upload to exactly one attempt item and nothing else. A context with
 * no cookies is precisely that device.
 */

/** A one-page PDF, written by hand — the Pass 6 fixture discipline. */
function pdfBytes(): Buffer {
  const body = [
    '%PDF-1.4',
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj',
    'trailer<</Root 1 0 R>>',
    '%%EOF',
    '',
  ].join('\n');
  return Buffer.from(body, 'latin1');
}

function serviceClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
}

/** Walks the palette until the question carrying `marker` is on screen. */
async function goToQuestion(page: Page, marker: string): Promise<number> {
  for (let position = 1; position <= 8; position += 1) {
    const cell = page.getByTestId(`palette-${position}`);
    if (!(await cell.isVisible().catch(() => false))) continue;
    await cell.click();
    await expect(page.getByTestId('question')).toBeVisible();
    if (await page.getByTestId(marker).isVisible().catch(() => false)) return position;
  }
  throw new Error(`no question with "${marker}" on this paper`);
}

test.describe('Pass 8 · manual grading, written and photographed answers', () => {
  test('a candidate answers all three manual types, a grader marks blind, the result releases', async ({
    page,
    browser,
  }) => {
    const { manualGrading } = fixtures();
    const service = serviceClient();

    /* --- the candidate -------------------------------------------------- */

    await signInAsStudent(page);
    const attemptId = await openExam(page, manualGrading.scheduleId);
    await startExam(page);

    // --- the essay ------------------------------------------------------
    await goToQuestion(page, 'essay-answer');

    await expect(page.getByTestId('essay-word-count')).toHaveAttribute('data-words', '0');
    await page
      .getByTestId('essay-answer')
      .fill(
        'The device clock cannot be trusted because a candidate controls it, so the server must own the deadline. Otherwise two candidates in the same room could sit different lengths of exam, which is unfair.',
      );

    // The count is the ENGINE's, so the candidate's number and the marker's are
    // one implementation rather than two.
    await expect
      .poll(async () =>
        Number(await page.getByTestId('essay-word-count').getAttribute('data-words')),
      )
      .toBeGreaterThan(20);

    /**
     * The rubric is NOT in the page.
     *
     * It lives in a column no session can select, so there is nothing for the
     * runner to leak even by accident.
     */
    const essayHtml = await page.content();
    expect(essayHtml).not.toContain('Names the device clock as untrustworthy');
    expect(essayHtml).not.toContain('rubric');

    // --- the photo answer: method 1, a file from the device --------------
    await goToQuestion(page, 'artifact-answer');
    await expect(page.getByTestId('artifact-answer')).toHaveAttribute('data-kind', 'photo_upload');
    await expect(page.getByTestId('artifact-empty')).toBeVisible();

    await page.getByTestId('artifact-file').setInputFiles({
      name: 'from-device.png',
      mimeType: 'image/png',
      buffer: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });

    await expect(page.getByTestId('artifact-list')).toHaveAttribute('data-count', '1');

    // --- method 2, this machine's camera ---------------------------------
    await page.getByTestId('capture-tab-camera').click();
    await page.getByTestId('camera-open').click();

    /**
     * A real stream from Chromium's fake device.
     *
     * The wait is on the component's OWN readiness flag, which it sets from
     * `loadedmetadata`/`canplay` — not on `videoWidth` polled from the test.
     * Polling a DOM property raced the stream attaching under load, and the
     * button it gates is disabled until the same flag is true, so this waits on
     * exactly what the candidate waits on.
     */
    await expect(page.getByTestId('camera-preview')).toBeVisible();
    await expect(page.getByTestId('camera-preview')).toHaveAttribute('data-ready', 'true', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('camera-shoot')).toBeEnabled();

    await page.getByTestId('camera-shoot').click();
    await expect(page.getByTestId('artifact-list')).toHaveAttribute('data-count', '2');

    // --- method 3, the QR hand-off ---------------------------------------
    await page.getByTestId('capture-tab-phone').click();
    await page.getByTestId('qr-request').click();

    const qr = page.getByTestId('qr-code');
    await expect(qr).toBeVisible();
    // A QR code with no modules is a blank square; the module count proves the
    // encoder ran rather than that an <svg> exists.
    expect(Number(await qr.getAttribute('data-modules'))).toBeGreaterThan(20);

    const captureUrl = (await page.getByTestId('qr-url').textContent())?.trim() ?? '';
    expect(captureUrl).toMatch(/\/capture\/[A-Za-z0-9_-]{43}$/);

    /**
     * The phone: a context with NO session.
     *
     * Not a logged-in second tab — that would be the single-active-session
     * collision Pass 5 forbids, and it would prove nothing about the capability.
     * An anonymous context holding only the token is the device §15.2 describes.
     */
    const phoneContext = await browser.newContext();
    const phone = await phoneContext.newPage();

    try {
      await phone.goto(captureUrl);
      await expect(phone.getByTestId('capture-page')).toBeVisible();

      // The page knows a question number, and nothing about who or which exam.
      const phoneHtml = await phone.content();
      expect(phoneHtml).not.toContain(attemptId);
      expect(phoneHtml).not.toContain(manualGrading.examId);
      expect(phoneHtml.toLowerCase()).not.toContain('sita');

      await phone.getByTestId('capture-file').setInputFiles({
        name: 'from-phone.jpg',
        mimeType: 'image/jpeg',
        buffer: Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAf/Z', 'base64'),
      });

      await expect(phone.getByTestId('capture-done')).toBeVisible({ timeout: 30_000 });

      /**
       * The token CANNOT be reused.
       *
       * A second visit to the same URL is refused, which is the exit check:
       * single-use, attempt-item-scoped, expiring.
       */
      await phone.goto(captureUrl);
      await expect(phone.getByTestId('capture-invalid')).toBeVisible();
    } finally {
      await phoneContext.close();
    }

    // Back in the exam: the phone's photo is there.
    await page.getByTestId('qr-done').click();
    await expect(page.getByTestId('artifact-list')).toHaveAttribute('data-count', '3');

    // All three capture methods are recorded, which §15.2 asks for.
    const { data: artifacts } = await service
      .from('answer_artifacts')
      .select('capture_method')
      .eq('attempt_id', attemptId);
    expect(
      [...new Set((artifacts ?? []).map((a) => a.capture_method))].sort(),
    ).toEqual(['camera', 'file', 'phone']);

    // --- the file answer --------------------------------------------------
    const filePosition = await goToQuestion(page, 'artifact-file');
    let guard = 0;
    while (
      (await page.getByTestId('artifact-answer').getAttribute('data-kind')) !== 'file_upload' &&
      guard < 8
    ) {
      guard += 1;
      await page.getByTestId(`palette-${filePosition + guard}`).click();
      await expect(page.getByTestId('question')).toBeVisible();
    }
    await expect(page.getByTestId('artifact-answer')).toHaveAttribute('data-kind', 'file_upload');

    await page.getByTestId('artifact-file').setInputFiles({
      name: 'workings.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBytes(),
    });
    await expect(page.getByTestId('artifact-list')).toHaveAttribute('data-count', '1');

    // --- the MCQ, then submit --------------------------------------------
    await goToQuestion(page, 'option-B');
    await page.getByTestId('option-B').check();

    await page.getByTestId('open-submit').click();
    await expect(page.getByTestId('summary-modal')).toBeVisible();
    await page.getByTestId('confirm-submit').click();
    await expect(page.getByTestId('receipt')).toBeVisible({ timeout: 30_000 });

    /* --- the queue ------------------------------------------------------- */

    /**
     * Submit grades the auto items and queues the manual ones. The worker's
     * grade job does it; the sweeper is the net. Poll the DATABASE, never the
     * screen — the Pass 3 rule.
     */
    await expect
      .poll(
        async () => {
          const { data } = await service
            .from('attempts')
            .select('status')
            .eq('id', attemptId)
            .maybeSingle();
          return data?.status ?? null;
        },
        { timeout: 60_000, message: 'the attempt never reached NEEDS_MANUAL' },
      )
      .toBe('NEEDS_MANUAL');

    const { data: tasks } = await service
      .from('grading_tasks')
      .select('attempt_item_id, status')
      .eq('attempt_id', attemptId);
    expect(tasks).toHaveLength(3);

    // No result exists while anything is pending.
    const { data: held } = await service
      .from('results')
      .select('attempt_id')
      .eq('attempt_id', attemptId)
      .maybeSingle();
    expect(held).toBeNull();

    /* --- the grader ------------------------------------------------------ */

    const graderContext = await browser.newContext();
    const graderPage = await graderContext.newPage();

    try {
      await signInAsGrader(graderPage);
      await graderPage.goto('/examiner/grading');

      const queue = graderPage.getByTestId('grading-queue-panel');
      await expect(queue).toBeVisible();

      /**
       * BLIND. The queue names no candidate — and cannot: `grading_tasks` has no
       * `user_id`, and a grader has no read on `attempts` to join through.
       */
      const queueHtml = await graderPage.content();
      expect(queueHtml).not.toContain(attemptId);
      expect(queueHtml.toLowerCase()).not.toContain('sita');

      for (const task of tasks ?? []) {
        await graderPage.goto(`/examiner/grading/${task.attempt_item_id}`);
        await expect(graderPage.getByTestId('blind-marking')).toBeVisible();

        const rubric = graderPage.getByTestId('rubric');
        if (await rubric.isVisible().catch(() => false)) {
          // The essay: marked against the rubric the examiner authored, which a
          // candidate could never see.
          await expect(rubric).toContainText('Names the device clock as untrustworthy');
          await graderPage.getByTestId('criterion-clock').fill('4');
          await graderPage.getByTestId('criterion-fairness').fill('3');
          await graderPage.getByTestId('criterion-expression').fill('2');
        } else {
          await graderPage.getByTestId('mark-score').fill('3');
        }

        await graderPage.getByTestId('mark-feedback').fill('Marked in the end-to-end run.');
        await graderPage.getByTestId('save-mark').click();
        await expect(graderPage.getByTestId('mark-saved')).toBeVisible({ timeout: 30_000 });
      }
    } finally {
      await graderContext.close();
    }

    /* --- the combined result --------------------------------------------- */

    /**
     * The last mark triggers the recompute, which runs in the WORKER because it
     * reads answer keys. `attempts_ready_for_result()` is the sweeper behind it,
     * so this is allowed to take a sweep interval.
     */
    await expect
      .poll(
        async () => {
          const { data } = await service
            .from('results')
            .select('total, max_total, released_at')
            .eq('attempt_id', attemptId)
            .maybeSingle();
          return data?.released_at ? Number(data.total) : null;
        },
        { timeout: 90_000, message: 'the combined result never appeared' },
      )
      .not.toBeNull();

    const { data: result } = await service
      .from('results')
      .select('total, max_total, item_count')
      .eq('attempt_id', attemptId)
      .single();

    const { data: grades } = await service
      .from('grades')
      .select('score, auto, grader_id')
      .eq('attempt_id', attemptId);

    // Auto + manual, in one row, equal to the sum of every grade.
    const sum = (grades ?? []).reduce((total, g) => total + Number(g.score), 0);
    expect(Number(result?.total)).toBe(sum);
    expect(result?.item_count).toBe((grades ?? []).length);
    expect((grades ?? []).filter((g) => g.auto === false)).toHaveLength(3);
    expect((grades ?? []).every((g) => (g.auto ? g.grader_id === null : g.grader_id !== null))).toBe(
      true,
    );

    // The attempt is back to the status its submission implies.
    const { data: finished } = await service
      .from('attempts')
      .select('status')
      .eq('id', attemptId)
      .single();
    expect(finished?.status).toBe('SUBMITTED');

    /* --- the candidate sees it -------------------------------------------- */

    await page.goto('/student/results');
    await expect(page.getByTestId(`result-${attemptId}`)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId(`result-${attemptId}`).getByTestId('result-total')).toContainText(
      String(sum),
    );

    await page.goto(`/student/results/${attemptId}`);
    const score = page.getByTestId('result-score');
    await expect(score).toBeVisible({ timeout: 30_000 });
    await expect(score).toHaveAttribute('data-total', String(sum));
  });
});
