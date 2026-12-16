import { expect, test, type Page } from '@playwright/test';
import {
  fixtures,
  openExam,
  signInAsInvigilator,
  signInAsStudent,
} from './fixtures';

/**
 * Pass 9 — proctored exam mode, end to end (docs/BUILD-SPEC.md §15.1).
 *
 * The pass's exit checks, driven through the real UI against the real server:
 *
 *   * a student hits the CONSENT screen, consents, uploads an ID and has a face
 *     photo captured, and only then does the timer start;
 *   * periodic snapshots are taken during the exam;
 *   * the invigilator verifies identity and reviews the snapshot timeline;
 *   * a DECLINE routes to the alternative with no capture.
 *
 * ## The camera is real
 *
 * Chromium runs with `--use-fake-device-for-media-stream`, so `getUserMedia`
 * serves a synthetic rolling pattern and the page cannot tell the difference: the
 * component draws it to a canvas, uploads a genuine JPEG, and the server sniffs
 * the magic bytes, stores it in the private bucket and records the row. Nothing
 * about the capture path is stubbed.
 *
 * ## Assert that an image LOADED, not that an `<img>` exists
 *
 * Pass 7's lesson, and it applies with force here: a blocked image still renders
 * an element, so the invigilator's panel would look right with every photograph
 * silently missing. `naturalWidth > 0` is the assertion that means anything.
 */

/** Waits for the camera preview to be usable, then takes the shot. */
async function shoot(page: Page, prefix: string) {
  await page.getByTestId(`${prefix}-open`).click();
  // The readiness flag, not a videoWidth poll from outside: the component sets
  // it from `loadedmetadata`/`canplay`, which is the same signal the shutter
  // itself is gated on (the Pass 8 race).
  await expect(page.getByTestId(`${prefix}-preview`)).toHaveAttribute(
    'data-ready',
    'true',
    { timeout: 30_000 },
  );
  await page.getByTestId(`${prefix}-shoot`).click();
}

test.describe('Pass 9 · proctored exam mode', () => {
  test('consent → ID card → face photo → the timer starts → snapshots → the invigilator verifies', async ({
    page,
  }) => {
    const { proctored } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, proctored.scheduleId);

    /* --- 1. the declaration still comes first -------------------------- */

    await expect(page.getByTestId('ready-screen')).toBeVisible();
    // The conditions are stated BEFORE the declaration is signed: "I confirm I am
    // sitting this exam myself" is a different thing to sign when you know a
    // photograph of you is about to be taken.
    await expect(page.getByTestId('proctoring-notice')).toBeVisible();
    await expect(page.getByTestId('proctoring-notice')).toContainText('decline');

    await page.getByTestId('declaration').check();
    await page.getByTestId('i-am-ready').click();

    /* --- 2. the consent screen ----------------------------------------- */

    const consent = page.getByTestId('identity-consent');
    await expect(consent).toBeVisible();
    // Informed: what is captured, what is not, and for how long.
    await expect(consent).toContainText('No video and no sound');
    await expect(consent).toContainText('No face recognition');
    await expect(consent).toContainText('1 day');
    // Freely given: Decline is a button of the same weight as Continue.
    await expect(page.getByTestId('consent-decline')).toBeVisible();

    // The timer has NOT started — the paper is not on screen.
    await expect(page.getByTestId('question')).toBeHidden();

    await page.getByTestId('consent-accept').click();

    /* --- 3. the captures ------------------------------------------------ */

    await expect(page.getByTestId('identity-capture')).toBeVisible();
    // Both outstanding, so the continue button is a gate rather than a hint.
    await expect(page.getByTestId('identity-continue')).toBeDisabled();

    await shoot(page, 'idcard-camera');
    await expect(page.getByTestId('capture-id-card')).toHaveAttribute('data-done', 'true', {
      timeout: 30_000,
    });
    // One photograph is not the check.
    await expect(page.getByTestId('identity-continue')).toBeDisabled();

    await shoot(page, 'face-camera');
    await expect(page.getByTestId('capture-face')).toHaveAttribute('data-done', 'true', {
      timeout: 30_000,
    });

    /* --- 4. and only now does the clock start --------------------------- */

    await expect(page.getByTestId('identity-continue')).toBeEnabled();
    await page.getByTestId('identity-continue').click();

    await expect(page.getByTestId('question')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('exam-timer')).toBeVisible();

    /* --- 5. the stills ---------------------------------------------------- */

    /**
     * The first still is due as soon as the paper is on screen — which is also
     * the moment the candidate most expects it, having just read that it will
     * happen. The chip is the candidate's evidence that the promise is being
     * kept, so it is what the spec waits on.
     */
    const chip = page.getByTestId('snapshot-chip');
    await expect(chip).toBeVisible();
    await expect(chip).toContainText('1', { timeout: 60_000 });

    // The server wrote the timeline entry, not the browser.
    const captures = await page.request.get(`/api/v1/attempts/${attemptId}/captures`);
    expect(captures.ok()).toBeTruthy();
    const view = (await captures.json()) as {
      snapshotCount: number;
      identity: { verdict: string; idCard: { id: string } | null; face: { id: string } | null };
    };
    expect(view.snapshotCount).toBeGreaterThanOrEqual(1);
    expect(view.identity.idCard).not.toBeNull();
    expect(view.identity.face).not.toBeNull();
    // Capture gates the start; VERIFICATION happens on the invigilator's clock.
    expect(view.identity.verdict).toBe('pending');

    /* --- 6. the invigilator --------------------------------------------- */

    const staff = await page.context().browser()!.newContext();
    const board = await staff.newPage();

    try {
      await signInAsInvigilator(board);
      await board.goto(`/invigilator/schedules/${proctored.scheduleId}`);

      // The board shows where this candidate stands without opening anything.
      await expect(board.getByTestId(`identity-${attemptId}`)).toContainText('Awaiting check');

      await board.getByTestId(`identity-open-${attemptId}`).click();
      await expect(board.getByTestId('identity-panel')).toBeVisible();

      /**
       * Pass 7's rule: assert the image LOADED. A blocked one still renders an
       * element, so the panel would look correct with every photograph missing —
       * which, for a page whose entire purpose is looking at photographs, is the
       * failure most worth catching.
       */
      for (const testId of ['capture-id-card', 'capture-face']) {
        const image = board.getByTestId(testId);
        await expect(image).toBeVisible();
        await expect
          .poll(
            async () => image.evaluate((element) => (element as HTMLImageElement).naturalWidth),
            { timeout: 30_000, message: `${testId} rendered an element but loaded no image` },
          )
          .toBeGreaterThan(0);
      }

      // The snapshot timeline.
      await expect(board.getByTestId('snapshot-timeline')).toBeVisible();
      const still = board.getByTestId('snapshot-1');
      await expect(still).toBeVisible();
      await expect
        .poll(async () => still.evaluate((element) => (element as HTMLImageElement).naturalWidth), {
          timeout: 30_000,
        })
        .toBeGreaterThan(0);

      // Verify.
      await board.getByTestId('identity-verify').click();
      await board.getByTestId('capture-note').fill('card and face match the candidate');
      await board.getByTestId('capture-confirm-button').click();

      await expect(board.getByTestId('capture-message')).toContainText('Identity confirmed');
      await expect(board.getByTestId('identity-verdict')).toContainText('Confirmed');

      // And a rejection is refused with no reason — the button is the gate.
      await board.getByTestId('identity-reject').click();
      await expect(board.getByTestId('capture-confirm-button')).toBeDisabled();
      await board.getByTestId('capture-note').fill('x');
      await expect(board.getByTestId('capture-confirm-button')).toBeEnabled();
    } finally {
      await staff.close();
    }
  });

  test('a decline routes to the alternative and captures nothing', async ({ page }) => {
    const { proctorDecline } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, proctorDecline.scheduleId);

    await expect(page.getByTestId('ready-screen')).toBeVisible();
    await page.getByTestId('declaration').check();
    await page.getByTestId('i-am-ready').click();

    await expect(page.getByTestId('identity-consent')).toBeVisible();
    await page.getByTestId('consent-decline').click();

    /* --- the alternative, not a dead end -------------------------------- */

    const declined = page.getByTestId('identity-declined');
    await expect(declined).toBeVisible();
    await expect(declined).toContainText('Nothing has been captured');
    await expect(page.getByTestId('identity-alternative')).toContainText('lab B2');
    // It says so in as many words, because a candidate weighing this up needs to
    // know it is not a penalty.
    await expect(declined).toContainText('does not affect your marks');

    // The paper is not on screen and the clock has not started.
    await expect(page.getByTestId('question')).toBeHidden();
    await expect(page.getByTestId('exam-timer')).toBeHidden();

    /* --- and nothing was captured, by any route ------------------------- */

    const captures = await page.request.get(`/api/v1/attempts/${attemptId}/captures`);
    expect(captures.ok()).toBeTruthy();
    const view = (await captures.json()) as {
      snapshotCount: number;
      identity: { consent: string; idCard: unknown; face: unknown };
    };
    expect(view.identity.consent).toBe('declined');
    expect(view.identity.idCard).toBeNull();
    expect(view.identity.face).toBeNull();
    expect(view.snapshotCount).toBe(0);

    // A hand-made request to start is refused too — the gate is the server's.
    const start = await page.request.post(`/api/v1/attempts/${attemptId}/start`, { data: {} });
    expect(start.ok()).toBeFalsy();

    /* --- the invigilator can still let them sit it ---------------------- */

    const staff = await page.context().browser()!.newContext();
    const board = await staff.newPage();

    try {
      await signInAsInvigilator(board);
      await board.goto(`/invigilator/attempts/${attemptId}`);

      await expect(board.getByTestId('identity-declined')).toContainText('declined');

      await board.getByTestId('identity-bypass').click();
      await board.getByTestId('capture-note').fill('declined camera; ID checked in person');
      await board.getByTestId('capture-confirm-button').click();

      await expect(board.getByTestId('capture-message')).toContainText('waived');
    } finally {
      await staff.close();
    }

    // The candidate can now start — and still nothing is captured.
    await page.reload();
    await expect(page.getByTestId('ready-screen')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('declaration').check();
    await page.getByTestId('i-am-ready').click();

    await expect(page.getByTestId('question')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('snapshot-chip')).toBeHidden();

    const after = await page.request.get(`/api/v1/attempts/${attemptId}/captures`);
    const afterView = (await after.json()) as { snapshotCount: number };
    expect(afterView.snapshotCount).toBe(0);
  });
});
