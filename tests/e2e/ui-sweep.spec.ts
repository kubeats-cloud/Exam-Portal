import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { buildFixtureOverHttp, type BuiltFixture } from './build-fixture';
import { PASSWORD, openExam, pendingCount, signInAsStudent, startExam } from './fixtures';

/**
 * What the UI sweep found, kept found.
 *
 * The first half loads every sidebar link as every role and asks the questions no
 * component test can: does it answer 200, is anything on it, did the console stay
 * quiet, does it fit the window. The second half is the exam runner, where the
 * defects were answers lost or misreported rather than anything misaligned.
 */

const DOMAIN = process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test';

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/** The eight roles, by the local part of their seeded account. */
const ACCOUNTS = [
  'superadmin',
  'admin',
  'examiner',
  'reviewer',
  'grader',
  'invigilator',
  'analyst',
  'student',
];

async function signIn(page: Page, account: string) {
  await page.goto('/login');
  await page.fill('#email', `${account}@${DOMAIN}`);
  await page.fill('#password', PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 });
}

/** Errors only. Chrome's note about an unknown Permissions-Policy is not one. */
function watchConsole(page: Page): string[] {
  const seen: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().includes('Permissions-Policy')) {
      seen.push(`${page.url()}: ${message.text()}`);
    }
  });
  page.on('pageerror', (error) => seen.push(`${page.url()}: ${error.message}`));
  return seen;
}

test.describe('every console', () => {
  for (const account of ACCOUNTS) {
    test(`${account}: every sidebar link loads, fits and logs no error`, async ({ page }) => {
      const errors = watchConsole(page);
      await signIn(page, account);

      const hrefs = await page
        .locator('aside.sidebar a')
        .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
      expect(hrefs.length).toBeGreaterThan(0);

      for (const href of new Set(hrefs)) {
        const response = await page.goto(href);
        expect(response?.status(), href).toBe(200);
        // A link that bounces somewhere else is a dead link.
        expect(new URL(page.url()).pathname, href).toBe(href.split('?')[0]);
        await expect(page.locator('h1, h2').first(), href).toBeVisible();

        for (const width of [1440, 768, 390]) {
          await page.setViewportSize({ width, height: 900 });
          const spill = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(spill, `${href} at ${width}px is wider than the window`).toBeLessThanOrEqual(1);
        }
        await page.setViewportSize({ width: 1440, height: 900 });
      }

      expect(errors).toEqual([]);
    });
  }

  test('a reviewer is not offered a way to create an exam', async ({ page }) => {
    const create = page.getByRole('main').getByRole('link', { name: 'Create examination' });
    await signIn(page, 'examiner');
    await expect(create).toBeVisible();
    await page.context().clearCookies();
    await signIn(page, 'reviewer');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(create).toHaveCount(0);
  });

  test('an unknown address says so, and offers a way back', async ({ page }) => {
    const errors = watchConsole(page);
    await signIn(page, 'examiner');
    const response = await page.goto('/examiner/no-such-page');
    expect(response?.status()).toBe(404);
    await page.getByTestId('not-found').getByRole('link', { name: 'Go to my home page' }).click();
    await page.waitForURL('**/examiner');
    // The 404 itself is logged by the browser; a script refused by the CSP is not it.
    expect(errors.filter((line) => !line.includes('status of 404'))).toEqual([]);
  });

  test('the examiner cohorts screen links only to pages that exist', async ({ page }) => {
    await signIn(page, 'examiner');
    await page.goto('/examiner/cohorts');
    for (const href of await page
      .locator('main a[href^="/"]')
      .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''))) {
      expect((await page.request.get(href)).status(), href).toBe(200);
    }
  });

  test('the audit export holds the events the screen shows', async ({ page }) => {
    await signIn(page, 'admin');
    const response = await page.request.get('/admin/audit/export');
    expect(response.status()).toBe(200);
    // The sign-in above is itself an audited event, so the file is never just a header.
    expect((await response.text()).trim().split('\n').length).toBeGreaterThan(1);
  });
});

test.describe.serial('the exam runner', () => {
  let fixture: BuiltFixture;

  test.beforeAll(async () => {
    fixture = await buildFixtureOverHttp({
      baseUrl: `http://127.0.0.1:${process.env.E2E_PORT ?? 3100}`,
      domain: DOMAIN,
      password: PASSWORD,
      studentEmail: `student@${DOMAIN}`,
      label: 'ui-sweep',
      durationSec: 1800,
      graceSec: 30,
      questionCount: 3,
      withPass7Questions: true,
      withPass8Questions: true,
    });
  });

  test.afterAll(async () => {
    // Cascades to the attempt and its answers; see global-teardown.ts.
    if (fixture) await service().from('schedules').delete().eq('id', fixture.scheduleId);
  });

  const SAVES = '**/api/v1/attempts/*/responses/*';

  async function stored(attemptId: string): Promise<string[]> {
    const { data } = await service()
      .from('responses')
      .select('value_jsonb')
      .eq('attempt_id', attemptId);
    return (data ?? []).map((row) => JSON.stringify(row.value_jsonb));
  }

  /** Opens the first question that renders `testId`, and returns its position. */
  async function goToQuestionWith(page: Page, testId: string | RegExp): Promise<number> {
    const total = await page.getByTestId(/^palette-\d+$/).count();
    for (let position = 1; position <= total; position += 1) {
      await page.getByTestId(`palette-${position}`).click();
      await expect(page.getByTestId('question')).toHaveAttribute('data-position', String(position));
      if ((await page.getByTestId(testId).count()) > 0) return position;
    }
    throw new Error(`no question renders ${String(testId)}`);
  }

  async function begin(page: Page): Promise<string> {
    await signInAsStudent(page);
    const attemptId = await openExam(page, fixture.scheduleId);
    await startExam(page);
    return attemptId;
  }

  test('written, matched and ordered answers count as answered', async ({ page }) => {
    await begin(page);

    const essay = await goToQuestionWith(page, 'essay-answer');
    await page.getByTestId('essay-answer').fill('A short answer.');
    await expect(page.getByTestId(`palette-${essay}`)).toHaveAttribute('data-state', 'answered');

    const matching = await goToQuestionWith(page, 'match-P1');
    await page.getByTestId('match-P1').selectOption('A');
    await expect(page.getByTestId(`palette-${matching}`)).toHaveAttribute('data-state', 'answered');

    const ordering = await goToQuestionWith(page, /^order-down-/);
    await page.getByTestId(/^order-down-/).first().click();
    await expect(page.getByTestId(`palette-${ordering}`)).toHaveAttribute('data-state', 'answered');

    await page.getByTestId('open-submit').click();
    await expect(page.getByTestId('summary-answered')).toHaveText('3');
  });

  test('marking a photo question for review does not touch its answer', async ({ page }) => {
    const attemptId = await begin(page);
    const position = await goToQuestionWith(page, 'capture-tab-phone');
    // Files are removed one by one, beside each file.
    await expect(page.getByTestId('clear')).toHaveCount(0);

    const before = (await stored(attemptId)).length;
    await page.getByTestId('mark-review').click();
    await expect(page.getByTestId(`palette-${position}`)).toHaveAttribute('data-state', 'marked');
    await page.waitForTimeout(1_500);
    expect(await stored(attemptId)).toHaveLength(before);
  });

  test('an answer given during an outage is shown after a reload, and the newest wins', async ({
    page,
  }) => {
    const attemptId = await begin(page);
    await page.route(SAVES, (route) => route.abort('failed'));
    await goToQuestionWith(page, 'option-A');
    await page.getByTestId('option-A').check();
    await expect.poll(() => pendingCount(page)).toBeGreaterThan(0);

    await page.reload();
    await goToQuestionWith(page, 'option-A');
    await expect(page.getByTestId('option-A')).toBeChecked();

    // Changing it reused the queued write's number, and the server kept the older.
    await page.getByTestId('option-B').check();
    await page.unroute(SAVES);
    await expect
      .poll(() => stored(attemptId), { timeout: 30_000 })
      .toContain(JSON.stringify({ selectedOptionId: 'B' }));
  });

  test('an expired login keeps the answer and says what to do', async ({ page }) => {
    const attemptId = await begin(page);
    await page.route(SAVES, (route) =>
      route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"no session"}' }),
    );
    await goToQuestionWith(page, 'option-A');
    await page.getByTestId('option-C').check();

    await expect(page.getByTestId('signed-out-banner')).toBeVisible();
    expect(await pendingCount(page)).toBeGreaterThan(0);

    await page.unroute(SAVES);
    await expect
      .poll(() => stored(attemptId), { timeout: 30_000 })
      .toContain(JSON.stringify({ selectedOptionId: 'C' }));
    await expect(page.getByTestId('signed-out-banner')).toHaveCount(0);
  });

  test('an answer given as the exam is paused is sent when it resumes', async ({ page }) => {
    const attemptId = await begin(page);
    await goToQuestionWith(page, 'option-A');

    // The browser has not heard about the pause yet, as in a real hall.
    const pause = (value: string | null) =>
      service().from('attempts').update({ paused_at: value }).eq('id', attemptId);
    expect((await pause(new Date().toISOString())).error).toBeNull();
    await page.getByTestId('option-D').check();

    await expect(page.getByTestId('paused-overlay')).toBeVisible();
    await expect(page.getByTestId('paused-overlay')).toBeFocused();
    expect(await stored(attemptId)).not.toContain(JSON.stringify({ selectedOptionId: 'D' }));

    expect((await pause(null)).error).toBeNull();
    // The next heartbeat brings the news, up to thirty seconds later.
    await expect(page.getByTestId('paused-overlay')).toHaveCount(0, { timeout: 45_000 });
    await expect
      .poll(() => stored(attemptId), { timeout: 30_000 })
      .toContain(JSON.stringify({ selectedOptionId: 'D' }));
  });

  test('a phone can open the question palette', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await signInAsStudent(page);
    await openExam(page, fixture.scheduleId);
    await startExam(page);

    const cell = page.getByTestId('palette-2');
    await expect(cell).toBeHidden();
    await page.getByTestId('palette-sheet-toggle').click();
    await cell.click();
    await expect(page.getByTestId('question')).toHaveAttribute('data-position', '2');
    await expect(cell).toBeHidden();
  });

  test('a submission that cannot be sent says so in the dialog, and can be retried', async ({
    page,
  }) => {
    const attemptId = await begin(page);
    await goToQuestionWith(page, 'option-A');
    await page.route(SAVES, (route) => route.abort('failed'));
    await page.getByTestId('option-A').check();

    await page.getByTestId('open-submit').click();
    const dialog = page.getByTestId('summary-modal');
    for (let press = 0; press < 6; press += 1) {
      await page.keyboard.press('Tab');
      expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    }

    await page.getByTestId('confirm-submit').click();
    await expect(dialog.getByTestId('submit-error')).toBeVisible();
    const { data } = await service().from('attempts').select('status').eq('id', attemptId).single();
    expect(data?.status).toBe('IN_PROGRESS');

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('open-submit')).toBeFocused();

    await page.unroute(SAVES);
    await page.getByTestId('open-submit').click();
    await page.getByTestId('confirm-submit').click();
    await expect(page.getByTestId('receipt')).toBeVisible({ timeout: 30_000 });
    expect(await stored(attemptId)).toContain(JSON.stringify({ selectedOptionId: 'A' }));
  });
});
