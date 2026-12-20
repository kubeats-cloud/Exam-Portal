import { expect, test } from '@playwright/test';
import { fixtures, openExam, signInAsStudent, startExam } from './fixtures';

/**
 * Pass 12's exit check, in the real runner: a candidate writes code, runs the
 * example tests, reads a verdict for each, and submits — and the mark that comes
 * back was computed from tests the browser never saw.
 *
 * Four things this proves that no unit test can:
 *
 *   1. **The editor is a real answer control.** Language selector, starter code,
 *      and the typed program reaching the server through the ordinary outbox —
 *      asserted against the SERVER, not the save chip (the Pass 3 lesson).
 *   2. **The hidden tests and the reference solution are not in the page.** Not
 *      in the rendered HTML, not in any response the browser received, not in
 *      the attempt API. This is the pass's central promise and the only place it
 *      can be checked against what a candidate actually holds.
 *   3. **An infinite loop comes back as a failed test.** The runner does not
 *      hang, the button becomes usable again, and the row says "timed out".
 *   4. **A submitted attempt refuses to run anything.** The finalise path owns
 *      the execution service as it owns the responses.
 *
 * The execution service is the protocol-faithful stand-in on a fixed port (see
 * `tests/e2e/mock-judge0.ts`). The application's client, limits, withholding and
 * rate limiting are the real ones; what the stand-in does not do is sandbox, and
 * the real `judge0/judge0` container is a manual deployment-step check — §4 of
 * `docs/PASS-12-VERIFICATION.md` says why.
 */

const CODING = 'Pass 12 · coding questions in the runner';

/** The program the fixture's stand-in recognises as a correct sum. */
const CORRECT = '# SUM\nprint(sum(map(int, input().split())))';
/** A program that never terminates. */
const FOREVER = '# LOOP\nwhile True:\n    pass';

test.describe(CODING, () => {
  test('a candidate writes code, runs the examples and submits', async ({ page }) => {
    const { coding } = fixtures();

    /**
     * Everything the browser was sent, so the "no hidden test reaches the
     * client" claim is made against the actual traffic rather than against the
     * one response the spec thought to look at.
     */
    const bodies: string[] = [];
    page.on('response', (response) => {
      const type = response.headers()['content-type'] ?? '';
      if (!/json|html|javascript/.test(type)) return;
      void response
        .text()
        .then((text) => bodies.push(text))
        .catch(() => {
          /* a redirect or a cancelled request has no body */
        });
    });

    await signInAsStudent(page);
    const attemptId = await openExam(page, coding.scheduleId);
    await startExam(page);

    /* --- find the coding question ---------------------------------------- */

    const editor = page.getByTestId('code-editor');
    const total = await page.getByTestId(/^palette-/).count();
    for (let position = 1; position <= Math.max(total, 2); position += 1) {
      const cell = page.getByTestId(`palette-${position}`);
      if (!(await cell.isVisible().catch(() => false))) continue;
      await cell.click();
      await expect(page.getByTestId('question')).toBeVisible();
      if (await editor.isVisible().catch(() => false)) break;
    }
    await expect(editor).toBeVisible();

    /* --- what the candidate is given ------------------------------------- */

    // The allowed languages, and nothing else.
    const languages = page.getByTestId('code-language');
    await expect(languages).toBeVisible();
    await expect(languages.locator('option')).toHaveCount(2);
    await expect(languages.locator('option').first()).toHaveAttribute('value', 'python3');

    // The limits are stated before anything is run, not discovered by failing.
    await expect(page.getByTestId('code-limits')).toContainText('2');

    // The starter code is in the editor, for the selected language.
    await expect(editor).toHaveValue(/read the line, print the sum/);

    // Both examples are listed, with their input and expected output.
    await expect(page.getByTestId('code-test-example-1')).toBeVisible();
    await expect(page.getByTestId('code-test-example-2')).toBeVisible();
    // And neither is marked pass or fail before anything has run.
    await expect(page.getByTestId('code-test-example-1')).toHaveAttribute(
      'data-passed',
      'unrun',
    );

    /* --- the hidden tests are not in the page ---------------------------- */

    const html = await page.content();
    for (const secret of ['hidden-1', 'hidden-2', 'REFERENCE-SOLUTION-E2E-MARKER']) {
      expect(html, `"${secret}" must not be in the page a candidate holds`).not.toContain(secret);
    }
    // A hidden test's input. The examples' numbers are 2, 3, -4, 9 and 5.
    expect(html).not.toContain('424242');

    /* --- write and run --------------------------------------------------- */

    await editor.fill(CORRECT);

    const runButton = page.getByTestId('run-tests');
    await expect(runButton).toBeEnabled();
    await runButton.click();

    // Both examples pass, and the row says so in words as well as by colour.
    await expect(page.getByTestId('code-test-example-1')).toHaveAttribute(
      'data-passed',
      'true',
      { timeout: 30_000 },
    );
    await expect(page.getByTestId('code-test-example-2')).toHaveAttribute('data-passed', 'true');
    await expect(page.getByTestId('code-tests-summary')).toContainText('2');

    // The runner tells the candidate how much of their allowance is left, so
    // the rate limit is something they can see rather than something that
    // surprises them.
    await expect(page.getByTestId('code-runs-used')).toContainText('30');

    /* --- the code reached the server ------------------------------------- */

    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/v1/attempts/${attemptId}`);
          if (!response.ok()) return null;
          const body = (await response.json()) as {
            questions: Array<{ attemptItemId: string; type: string; payload: unknown }>;
            responses: Array<{ attemptItemId: string; value: unknown }>;
          };
          const item = body.questions.find((question) => question.type === 'coding');
          if (!item) return null;
          const value = body.responses.find(
            (entry) => entry.attemptItemId === item.attemptItemId,
          )?.value as { language?: string; source?: string; testResults?: unknown } | undefined;
          if (!value?.source) return null;
          return value;
        },
        { timeout: 30_000, message: 'the program never reached the server' },
      )
      .toMatchObject({ language: 'python3' });

    /**
     * And the stored answer carries NO verdicts.
     *
     * The results are the mark on a coding item, so they are the server's to
     * write — `save_response()` refuses the key outright. A value that came back
     * with them would mean a candidate could post their own.
     */
    const stored = await page.request.get(`/api/v1/attempts/${attemptId}`);
    const storedBody = (await stored.json()) as {
      questions: Array<{ attemptItemId: string; type: string; payload: unknown }>;
      responses: Array<{ attemptItemId: string; value: unknown }>;
    };
    const codingItem = storedBody.questions.find((question) => question.type === 'coding')!;
    const storedValue = storedBody.responses.find(
      (entry) => entry.attemptItemId === codingItem.attemptItemId,
    )?.value as Record<string, unknown>;
    expect(Object.keys(storedValue).sort()).toEqual(['language', 'source']);

    // The payload the API hands the browser has the examples and nothing more.
    const payload = JSON.stringify(codingItem.payload);
    expect(payload).toContain('example-1');
    expect(payload).not.toContain('hidden');
    expect(payload).not.toContain('referenceSolution');

    /* --- an infinite loop is a failed test, not a hang -------------------- */

    await editor.fill(FOREVER);

    /**
     * First, the RATE LIMIT, seen from the candidate's chair.
     *
     * The minimum interval between runs is the server's — the browser is not
     * trusted to keep it, and the button cannot know when it has elapsed. So a
     * second press straight after the first is refused, with a sentence that says
     * how long to wait and that nothing has been lost. The results clear rather
     * than lingering as a verdict on code that is no longer in the box.
     */
    await runButton.click();
    await expect(page.getByTestId('code-run-error')).toContainText(/moment to finish/i, {
      timeout: 20_000,
    });
    await expect(page.getByTestId('code-test-example-1')).toHaveAttribute(
      'data-passed',
      'unrun',
    );

    // Wait the interval out and run the looping program for real.
    await page.waitForTimeout(4_000);
    await runButton.click();

    await expect(page.getByTestId('code-test-status-example-1')).toContainText(/timed out/i, {
      timeout: 40_000,
    });
    await expect(page.getByTestId('code-test-example-1')).toHaveAttribute('data-passed', 'false');
    // The page is still alive: the control came back.
    await expect(page.getByTestId('code-answer')).toBeVisible();

    /* --- submit ----------------------------------------------------------- */

    // The correct program is what gets submitted.
    await editor.fill(CORRECT);

    await page.getByTestId('open-submit').click();
    await expect(page.getByTestId('summary-modal')).toBeVisible();
    await page.getByTestId('confirm-submit').click();
    await expect(page.getByTestId('receipt')).toBeVisible({ timeout: 60_000 });

    /* --- a submitted attempt runs nothing --------------------------------- */

    const afterSubmit = await page.request.post(
      `/api/v1/attempts/${attemptId}/items/${codingItem.attemptItemId}/run`,
      { data: { language: 'python3', source: CORRECT } },
    );
    expect(afterSubmit.status()).toBe(423);
    expect(await afterSubmit.text()).toMatch(/already submitted/i);

    /* --- the mark came from an execution the browser never saw ------------ */

    await expect
      .poll(
        async () => {
          const response = await page.request.get(`/api/v1/me/results`);
          if (!response.ok()) return null;
          const body = (await response.json()) as {
            results: Array<{ attemptId: string; total?: number | null }>;
          };
          const row = body.results.find((entry) => entry.attemptId === attemptId);
          return row?.total ?? null;
        },
        {
          timeout: 120_000,
          message:
            'no released result — the worker could not reach the execution service, or refused to mark',
        },
      )
      .toBeGreaterThan(0);

    /* --- nothing the browser was EVER sent contained a hidden test -------- */

    /**
     * Asserted about DATA, not about field names.
     *
     * The first version of this searched every response for `hiddenTests` and
     * `referenceSolution` and failed — on the application's own code. The
     * question-type registry is shared between the server and the runner (a new
     * type is a handler file and one registry line, which is what makes the
     * runner able to render one at all), so `validateCodingKey` is in the client
     * bundle and names the keys it validates. That is code, and it carries no
     * keys: a candidate reading it learns the SHAPE of an answer key, which is
     * also written down in the specification.
     *
     * What must never arrive is a hidden test's content — its id, its input, its
     * expected output — or the reference solution. Those exist only in
     * `answer_key_jsonb`, which `authenticated` has no SELECT grant on, and
     * nothing on the delivery path reads them.
     */
    const everything = bodies.join('\n');
    const mustNotLeak = [
      // The hidden tests' ids.
      'hidden-1',
      'hidden-2',
      // Their inputs and expected outputs, chosen so that a match can only
      // mean a leak (see the fixture).
      '424242',
      '524249',
      '999777',
      '999778',
      // The reference solution, marked so it cannot be confused with the
      // candidate's own correct program.
      'REFERENCE-SOLUTION-E2E-MARKER',
      'sys.stdin.read',
    ];

    for (const secret of mustNotLeak) {
      expect(
        everything,
        `"${secret}" reached the browser in some response during this exam`,
      ).not.toContain(secret);
    }

    /**
     * And a positive control, so the search above cannot pass by having looked
     * at nothing: the VISIBLE example's input did arrive, in the same corpus.
     */
    expect(bodies.length).toBeGreaterThan(5);
    expect(everything, 'the response corpus is empty — the leak search proved nothing').toContain(
      'example-1',
    );
  });
});
