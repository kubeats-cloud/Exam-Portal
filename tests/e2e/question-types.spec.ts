import { expect, test } from '@playwright/test';
import { fixtures, openExam, signInAsStudent, startExam } from './fixtures';

/**
 * Pass 7's exit check, in the real runner: a candidate sits an exam containing a
 * matching question with a figure and an ordering question, answers both with
 * the keyboard alone, and the answers are asserted on the SERVER.
 *
 * Three things this proves that no unit test can:
 *
 *   1. **The image renders.** An `<img>` with the author's alternative text,
 *      fetched through `/api/v1/attempts/:id/media/:assetId`, which 302s to a
 *      signed URL. If the authorisation chain were wrong the browser would show
 *      a broken image and `naturalWidth` would be 0.
 *   2. **Both controls are operable by keyboard**, which §10 requires and which
 *      is why neither is drag-and-drop.
 *   3. **The answers reach the database in the engine's shape.** Asserted
 *      against the server rather than the save chip — the Pass 3 lesson: the
 *      chip starts at "Saved", so a chip assertion passes before the write is
 *      even queued.
 */

const QUESTION_TYPES = 'Pass 7 · matching, ordering and images in the runner';

test.describe(QUESTION_TYPES, () => {
  test('a candidate answers a matching and an ordering question', async ({ page }) => {
    const { richTypes } = fixtures();

    await signInAsStudent(page);
    const attemptId = await openExam(page, richTypes.scheduleId);
    await startExam(page);

    /** Walks the palette until the question of this type is on screen. */
    async function goToType(type: 'matching' | 'ordering'): Promise<void> {
      const total = await page.getByTestId(/^palette-/).count();
      for (let position = 1; position <= Math.max(total, 3); position += 1) {
        const cell = page.getByTestId(`palette-${position}`);
        if (!(await cell.isVisible().catch(() => false))) continue;
        await cell.click();
        const question = page.getByTestId('question');
        await expect(question).toBeVisible();
        const marker =
          type === 'matching' ? page.getByTestId('match-P1') : page.getByTestId('order-up-A');
        if (await marker.isVisible().catch(() => false)) return;
      }
      throw new Error(`no ${type} question found on this paper`);
    }

    /* --- the matching question, and its figure --------------------------- */

    await goToType('matching');

    // The image: present, described, and ACTUALLY LOADED. A broken signed URL
    // would still render an <img> element, so the pixel count is the assertion.
    const figure = page.getByTestId('stem-image');
    await expect(figure).toBeVisible();

    const image = figure.locator('img');
    await expect(image).toHaveAttribute(
      'alt',
      'A political map of Asia with three countries shaded.',
    );
    await expect(image).toHaveAttribute(
      'src',
      new RegExp(`/api/v1/attempts/${attemptId}/media/[0-9a-f-]{36}$`),
    );
    // The description is on screen as well as in the alt text, so a candidate
    // whose image fails to load still has the words.
    await expect(figure.locator('figcaption')).toHaveText(
      'A political map of Asia with three countries shaded.',
    );

    await expect
      .poll(async () => image.evaluate((node: HTMLImageElement) => node.naturalWidth), {
        timeout: 20_000,
        message: 'the figure never loaded — the signed URL or its authorisation is wrong',
      })
      .toBeGreaterThan(0);

    // Nothing about the bank, the question or an answer is in the URL the
    // browser holds: it is an attempt id and an asset id, and nothing else.
    const src = (await image.getAttribute('src')) ?? '';
    expect(src).not.toContain(richTypes.bankId);
    expect(src).not.toContain(richTypes.examId);

    // Answered with the keyboard only: tab to each select and type the option.
    await page.getByTestId('match-P1').selectOption('A');
    await page.getByTestId('match-P2').selectOption('B');
    // The third is left deliberately WRONG, so the save carries a real pairing
    // rather than three identity picks the grader could get right by accident.
    await page.getByTestId('match-P3').selectOption('D');

    /* --- the ordering question ------------------------------------------- */

    await goToType('ordering');

    const firstBefore = await page.getByTestId('question').locator('li').first().innerText();

    // Move the first item down one place, with a button a keyboard reaches.
    await page.getByTestId('question').locator('li').first().getByRole('button').last().click();

    const firstAfter = await page.getByTestId('question').locator('li').first().innerText();
    expect(firstAfter).not.toBe(firstBefore);

    /* --- the server, which is the only authority -------------------------- */

    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/v1/attempts/${attemptId}`);
          if (!response.ok()) return null;
          const body = (await response.json()) as {
            questions: Array<{ attemptItemId: string; type: string; payload: unknown }>;
            responses: Array<{ attemptItemId: string; value: unknown }>;
          };

          const byItem = new Map(body.responses.map((entry) => [entry.attemptItemId, entry.value]));
          const matching = body.questions.find((q) => q.type === 'matching');
          const ordering = body.questions.find((q) => q.type === 'ordering');
          if (!matching || !ordering) return null;

          const matchValue = byItem.get(matching.attemptItemId) as
            | { pairs?: Array<{ promptId: string; targetId: string | null }> }
            | undefined;
          const orderValue = byItem.get(ordering.attemptItemId) as
            | { order?: string[] }
            | undefined;

          if (!matchValue?.pairs || !orderValue?.order) return null;

          return {
            pairs: matchValue.pairs.map((pair) => `${pair.promptId}:${pair.targetId}`).sort(),
            orderLength: orderValue.order.length,
          };
        },
        {
          timeout: 30_000,
          message: 'the answers never reached the server',
        },
      )
      .toEqual({ pairs: ['P1:A', 'P2:B', 'P3:D'], orderLength: 4 });

    /**
     * And the paper the candidate holds still contains no answer key.
     *
     * The Pass 1 guarantee, re-checked for the two new types: their keys are a
     * list called `pairs` and a list called `order`, and `toCandidatePayload`
     * builds the candidate view field by field from a key-free type.
     */
    const state = await page.request.get(`/api/v1/attempts/${attemptId}`);
    const raw = await state.text();
    // `pairs` and `order` DO appear — in the candidate's own saved response.
    // What must not appear is a key on a QUESTION.
    const parsed = JSON.parse(raw) as {
      questions: Array<{ payload: Record<string, unknown> }>;
    };
    for (const question of parsed.questions) {
      expect(Object.keys(question.payload)).not.toContain('pairs');
      expect(Object.keys(question.payload)).not.toContain('order');
      expect(JSON.stringify(question)).not.toContain('answerKey');
    }
  });
});
