import { createClient } from '@supabase/supabase-js';
import { expect, test, type Page } from '@playwright/test';
import { dropFixtureBank } from '../integration/helpers-sql';
import { signInAsExaminer } from './fixtures';

/**
 * Creating an exam: name it, choose questions, set the basics, publish and
 * schedule. Assertions about what was SAVED ask the database, not the screen.
 *
 * Assigned to a group of its own, with nobody in it, so none of these sittings
 * appears in the shared demo candidate's portal.
 */
const RUN = Date.now().toString(36);
// Named to sort first: a well-used local database holds more banks than one
// PostgREST read returns (1,000), and the later ones are missing from the lists.
const BANK = `0 Wizard bank ${RUN}`;
const LARGE_BANK = `0 Large bank ${RUN}`;
const GROUP = `Wizard group ${RUN}`;

const db = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

let bankId = '';
let cohortId = '';

test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await signInAsExaminer(page);

  const made = await page.request.post('/api/v1/banks', { data: { name: BANK } });
  bankId = ((await made.json()) as { bank: { id: string } }).bank.id;

  const rows = Array.from({ length: 4 }, (_, n) => `mcq_single,Wizard question ${n + 1},Yes,No,A,2,1`);
  const file = {
    name: 'wizard.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(['type,stem,optionA,optionB,correct,marks,negative', ...rows].join('\n')),
  };
  const dry = await page.request.post('/api/v1/imports/dry-run', { multipart: { file, bankId } });
  const { fingerprint, clean } = (await dry.json()) as { fingerprint: string; clean: boolean };
  expect(clean).toBe(true);
  const commit = await page.request.post('/api/v1/imports/commit', {
    multipart: { file, bankId, fingerprint },
  });
  expect(commit.ok()).toBe(true);

  const { data: bank } = await db().from('question_banks').select('org_id').eq('id', bankId).single();
  const { data: cohort, error } = await db()
    .from('cohorts')
    .insert({ org_id: bank!.org_id, name: GROUP })
    .select('id')
    .single();
  expect(error).toBeNull();
  cohortId = cohort!.id;
  await page.close();
});

test.afterAll(async () => {
  // Sittings first: they cascade. A published exam and its bank stay, by design.
  const { data } = await db().from('assignments').select('schedule_id').eq('cohort_id', cohortId);
  for (const row of data ?? []) await db().from('schedules').delete().eq('id', row.schedule_id);
  await db().from('cohorts').delete().eq('id', cohortId);
});

function local(daysAhead: number, hour: number): string {
  const at = new Date(Date.now() + daysAhead * 86_400_000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(hour)}:00`;
}

async function toReview(page: Page, title: string) {
  await page.goto('/examiner/exams/new');
  await page.fill('#w-title', title);
  await page.getByTestId('wizard-next').click();

  await page.getByTestId('q-bank').selectOption({ label: BANK });
  const list = page.getByTestId('q-list');
  await list.getByLabel(/Wizard question 1/).check();
  await list.getByLabel(/Wizard question 3/).check();
  await expect(page.getByTestId('wizard-total')).toContainText('2 questions · 4 marks');
  await page.getByTestId('wizard-next').click();

  await page.getByTestId('w-duration').fill('45');
  await page.getByTestId('w-opens').fill(local(3, 9));
  await page.getByTestId('w-closes').fill(local(3, 12));
  await page.getByTestId('w-cohort').selectOption({ label: GROUP });
  await expect(page.getByTestId('w-negative')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('advanced-options')).not.toHaveAttribute('open', '');
  await page.getByTestId('wizard-next').click();
}

async function savedExam(title: string) {
  const { data } = await db()
    .from('exams')
    .select(
      `id, exam_versions!exam_versions_exam_id_fkey (
         id, published_at, settings_jsonb,
         sections ( id, scoring_policy_jsonb, section_rules ( kind, question_version_id ) ),
         schedules ( id, assignments ( cohort_id ) )
       )`,
    )
    .eq('title', title);
  expect(data, 'exactly one exam with this name').toHaveLength(1);
  const exam = data![0]! as unknown as {
    id: string;
    exam_versions: Array<{
      id: string;
      published_at: string | null;
      settings_jsonb: { timing: { totalDurationSec: number }; integrityTier: string };
      sections: Array<{
        scoring_policy_jsonb: { negativeMarking: { enabled: boolean } };
        section_rules: Array<{ kind: string }>;
      }>;
      schedules: Array<{ id: string; assignments: Array<{ cohort_id: string }> }>;
    }>;
  };
  return { id: exam.id, version: exam.exam_versions[0]! };
}

test('name, questions, basics, then one button publishes and schedules', async ({ page }) => {
  const title = `Wizard core ${RUN}`;
  await signInAsExaminer(page);
  await toReview(page, title);

  await expect(page.getByTestId('wizard-issues')).toHaveCount(0);
  await page.getByTestId('wizard-publish').click();
  // Nothing happens until the confirmation: a published version is frozen.
  await expect(page.getByRole('dialog')).toContainText('This cannot be undone');
  const { count } = await db()
    .from('exams')
    .select('id', { count: 'exact', head: true })
    .eq('title', title);
  expect(count).toBe(0);

  await page.getByTestId('wizard-publish-confirm').click();
  await expect(page.getByTestId('wizard-done')).toBeVisible({ timeout: 30_000 });

  const { version } = await savedExam(title);
  expect(version.published_at).not.toBeNull();
  expect(version.settings_jsonb.timing.totalDurationSec).toBe(45 * 60);
  expect(version.settings_jsonb.integrityTier).toBe('T0');
  expect(version.sections).toHaveLength(1);
  expect(version.sections[0]!.section_rules).toHaveLength(2);
  expect(version.sections[0]!.scoring_policy_jsonb.negativeMarking.enabled).toBe(false);
  expect(version.schedules).toHaveLength(1);
  expect(version.schedules[0]!.assignments).toEqual([{ cohort_id: cohortId }]);

  // An unreleased marksheet is refused in words, on the page.
  await page.goto(`/examiner/schedules/${version.schedules[0]!.id}/results`);
  const here = page.url();
  await page.getByTestId('export-marksheet').click();
  await expect(page.getByTestId('export-error')).toContainText(/have not been released/i);
  expect(page.url()).toBe(here);
  // And a report that is allowed still downloads.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-attendance').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.csv$/);
  await expect(page.getByTestId('export-error')).toHaveCount(0);
});

test('a failure part-way is finished by trying again, not started twice', async ({ page }) => {
  const title = `Wizard retry ${RUN}`;
  await signInAsExaminer(page);
  await toReview(page, title);

  const failOnce = async (url: RegExp) => {
    let failed = false;
    await page.route(url, async (route) => {
      if (failed || route.request().method() !== 'POST') return route.fallback();
      failed = true;
      return route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
    });
  };
  await failOnce(/\/publish$/);
  await failOnce(/\/api\/v1\/schedules$/);

  const publish = async () => {
    await page.getByTestId('wizard-publish').click();
    await page.getByTestId('wizard-publish-confirm').click();
  };
  await publish();
  await expect(page.getByTestId('wizard-error')).toContainText('Temporarily unavailable');
  expect((await savedExam(title)).version.published_at).toBeNull();

  await publish();
  await expect(page.getByTestId('wizard-unscheduled')).toBeVisible({ timeout: 30_000 });
  expect((await savedExam(title)).version.published_at).not.toBeNull();

  await page.getByTestId('wizard-retry-schedule').click();
  await expect(page.getByTestId('wizard-done')).toBeVisible({ timeout: 30_000 });
  const { version } = await savedExam(title);
  expect(version.sections).toHaveLength(1);
  expect(version.sections[0]!.section_rules).toHaveLength(2);
  expect(version.schedules).toHaveLength(1);
});

test('an unfinished exam saves as a draft whose settings can still change', async ({ page }) => {
  const title = `Wizard draft ${RUN}`;
  await signInAsExaminer(page);
  await page.goto('/examiner/exams/new');
  await page.fill('#w-title', title);
  for (let screen = 1; screen < 4; screen += 1) await page.getByTestId('wizard-next').click();

  // The review says what is missing, and "Fix" goes to it.
  await expect(page.getByTestId('wizard-publish')).toBeDisabled();
  await expect(page.getByTestId('wizard-issues')).toContainText('tick at least one question');
  await page.getByTestId('wizard-issues').getByRole('button', { name: 'Fix' }).first().click();
  await expect(page.getByTestId('q-bank')).toBeVisible();

  await page.getByTestId('wizard-create').click();
  await page.waitForURL(/\/examiner\/exams\/[0-9a-f-]{36}/, { timeout: 30_000 });

  await page.getByTestId('d-duration').fill('30');
  await page.getByTestId('draft-settings').getByText('Advanced options').click();
  await page.getByTestId('d-monitored').click();
  await page.getByTestId('draft-settings-save').click();
  await expect(page.getByText('Settings saved.')).toBeVisible();

  // Questions are ticked here too, never pasted by id.
  await page.getByRole('button', { name: '+ Fixed questions' }).click();
  await page.getByTestId('pick-1-bank').selectOption({ label: BANK });
  await page.getByTestId('pick-1-list').getByLabel(/Wizard question 2/).check();
  await page.getByTestId('pick-1-add').click();
  await expect(page.getByText('Publish this version')).toBeVisible();

  await page.getByTestId('edit-1').click();
  await page.getByTestId('edit-1-negative').click();
  await page.getByTestId('edit-1-save').click();
  await expect(page.getByTestId('edit-1')).toBeVisible();

  const { version } = await savedExam(title);
  expect(version.settings_jsonb.timing.totalDurationSec).toBe(1800);
  expect(version.settings_jsonb.integrityTier).toBe('T1');
  expect(version.sections[0]!.section_rules).toHaveLength(1);
  expect(version.sections[0]!.scoring_policy_jsonb.negativeMarking.enabled).toBe(true);

  // Published means frozen, for this endpoint too.
  await page.getByText('Publish this version').click();
  await expect(page.getByText('can no longer be changed.')).toBeVisible();
  await expect(page.getByTestId('draft-settings')).toHaveCount(0);
  const refused = await page.request.put(`/api/v1/exam-versions/${version.id}/settings`, {
    data: { settings: version.settings_jsonb },
  });
  expect(refused.ok()).toBe(false);
});

test('any question in a bank of more than 200 can be found and ticked', async ({ page }) => {
  await signInAsExaminer(page);
  const made = await page.request.post('/api/v1/banks', { data: { name: LARGE_BANK } });
  const largeId = ((await made.json()) as { bank: { id: string } }).bank.id;
  const rows = Array.from(
    { length: 230 },
    (_, n) => `mcq_single,Large question ${n + 1} is 100%_sure,Yes,No,A,2,1`,
  );
  const file = {
    name: 'large.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(['type,stem,optionA,optionB,correct,marks,negative', ...rows].join('\n')),
  };
  const dry = await page.request.post('/api/v1/imports/dry-run', {
    multipart: { file, bankId: largeId },
  });
  const { fingerprint } = (await dry.json()) as { fingerprint: string };
  const commit = await page.request.post('/api/v1/imports/commit', {
    multipart: { file, bankId: largeId, fingerprint },
  });
  expect(commit.ok()).toBe(true);

  // Ask which ones the first page leaves out, rather than assuming an order.
  const list = async (query: string) => {
    const response = await page.request.get(
      `/api/v1/banks/${largeId}/questions?status=published&limit=200${query}`,
    );
    expect(response.ok()).toBe(true);
    const body = (await response.json()) as {
      questions: Array<{ question_versions: Array<{ stem_rich: string }> }>;
    };
    return body.questions.map((question) => question.question_versions[0]!.stem_rich);
  };
  const first = new Set(await list(''));
  expect(first.size).toBe(200);
  const missing = rows.map((row) => row.split(',')[1]!).find((stem) => !first.has(stem))!;
  // Wildcards in the search are text, not patterns.
  expect(await list(`&q=${encodeURIComponent('100%_sure')}`)).toHaveLength(200);
  expect(await list(`&q=${encodeURIComponent('Large%sure')}`)).toHaveLength(0);

  await page.goto('/examiner/exams/new');
  await page.fill('#w-title', `Wizard large ${RUN}`);
  await page.getByTestId('wizard-next').click();
  await page.getByTestId('q-bank').selectOption({ label: LARGE_BANK });
  const boxes = page.getByTestId('q-list').getByRole('checkbox');
  await expect(boxes).toHaveCount(200);

  const search = page.getByPlaceholder('Search the whole bank');
  await search.fill(missing.toUpperCase());
  await expect(boxes).toHaveCount(1);
  await boxes.first().check();
  await expect(page.getByTestId('q-picked')).toContainText('1 ticked');

  // The tick, and the row it belongs to, outlast the search.
  await search.fill('');
  await expect(boxes).toHaveCount(201);
  await expect(page.getByTestId('q-list').getByLabel(missing)).toBeChecked();
});

test('the draft tile counts drafts, not every question', async ({ page }) => {
  await signInAsExaminer(page);
  // Through RLS as this examiner: the tile covers the banks they can see.
  const { data: examiner } = await db()
    .from('question_banks')
    .select('owner_id')
    .eq('id', bankId)
    .single();
  const { count } = await db()
    .from('questions')
    .select('id, question_banks!inner(owner_id)', { count: 'exact', head: true })
    .eq('status', 'draft')
    .eq('question_banks.owner_id', examiner!.owner_id);
  await page.goto('/examiner/banks');
  const tile = page.locator('.metric', { hasText: 'Draft questions' });
  await expect(tile.locator('.num')).toHaveText(String(count));
});

test('question counts are right for a bank of more than 1,000', async ({ page }) => {
  await signInAsExaminer(page);
  const name = `0 Counted bank ${RUN}`;
  const made = await page.request.post('/api/v1/banks', { data: { name } });
  const countedId = ((await made.json()) as { bank: { id: string } }).bank.id;
  try {
    for (const part of [1, 2]) {
      const rows = Array.from(
        { length: 550 },
        (_, n) => `mcq_single,Counted question ${part}-${n},Yes,No,A,2,1`,
      );
      const file = {
        name: 'counted.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(['type,stem,optionA,optionB,correct,marks,negative', ...rows].join('\n')),
      };
      const dry = await page.request.post('/api/v1/imports/dry-run', {
        multipart: { file, bankId: countedId },
      });
      const { fingerprint } = (await dry.json()) as { fingerprint: string };
      const commit = await page.request.post('/api/v1/imports/commit', {
        multipart: { file, bankId: countedId, fingerprint },
      });
      expect(commit.ok()).toBe(true);
    }

    const { data: bank } = await db()
      .from('question_banks')
      .select('owner_id')
      .eq('id', countedId)
      .single();
    const { count } = await db()
      .from('questions')
      .select('id, question_banks!inner(owner_id)', { count: 'exact', head: true })
      .eq('question_banks.owner_id', bank!.owner_id);

    await page.goto('/examiner/banks');
    const tile = (label: string) => page.locator('.metric', { hasText: label }).locator('.num');
    await expect(tile('Total questions')).toHaveText(String(count));
    expect(Number(await tile('Largest bank').textContent())).toBeGreaterThanOrEqual(1100);
    await expect(page.getByTestId(`bank-${countedId}`).locator('td').nth(1)).toHaveText('1100');

    await page.goto(`/examiner/banks/${countedId}`);
    await expect(page.getByText('1100 questions')).toBeVisible();
    await expect(page.getByText('Only the first 1000 are listed here.')).toBeVisible();
  } finally {
    dropFixtureBank(countedId);
  }
});

test('the search box over a table filters it', async ({ page }) => {
  await signInAsExaminer(page);
  await page.goto('/examiner/banks');
  const search = page.getByPlaceholder('Search bank name');
  await search.fill(BANK.toUpperCase());
  await expect(page.locator('.table tbody tr:visible')).toHaveCount(1);
  await expect(page.getByTestId(`bank-${bankId}`)).toBeVisible();
  await search.fill('no such bank anywhere');
  await expect(page.locator('.table tbody tr:visible')).toHaveCount(0);
  await expect(page.getByTestId('table-no-match')).toHaveText('No rows match your search.');
  await search.fill('');
  expect(await page.locator('.table tbody tr:visible').count()).toBeGreaterThan(1);
});
