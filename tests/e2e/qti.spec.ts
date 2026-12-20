import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { signInAsExaminer } from './fixtures';
import { sampleQtiPackage, xxeQtiPackage } from '../fixtures/qti';

/**
 * PASS 13 EXIT CHECK — QTI 2.1 import and export, end to end.
 *
 * The claims:
 *
 *   * a real QTI 2.1 content package uploads, is parsed **by the real worker off
 *     the real queue**, and is reviewed and committed through the browser into
 *     versioned questions;
 *   * **nothing is written until a human presses confirm** — asserted against
 *     the database at every step before that;
 *   * an item this platform cannot represent is **flagged on the review screen**
 *     with what it actually is, and blocks the import until the reviewer either
 *     rewrites it or excludes it;
 *   * a **malicious package is refused**: a draft that cannot be reviewed, an
 *     explanation naming the attack, and nothing written — including none of the
 *     perfectly good questions that were in the same archive;
 *   * the bank **exports** to a QTI 2.1 package and that package **re-imports**.
 *
 * The field-by-field round-trip comparison lives in
 * `tests/integration/qti.test.ts`, where two banks can be compared against one
 * database. Here the concern is the human path.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

async function createBank(page: Page, label: string): Promise<string> {
  const response = await page.request.post('/api/v1/banks', {
    data: { name: `E2E pass13 ${label} ${Date.now().toString(36)}` },
  });
  expect(response.ok()).toBeTruthy();
  const { bank } = (await response.json()) as { bank: { id: string } };
  return bank.id;
}

async function questionCount(bankId: string): Promise<number> {
  const { count } = await service()
    .from('questions')
    .select('id', { count: 'exact', head: true })
    .eq('bank_id', bankId);
  return count ?? 0;
}

/** Uploads a package through the real form and lands on the review screen. */
async function uploadPackage(
  page: Page,
  bankId: string,
  file: { name: string; bytes: Uint8Array },
): Promise<string> {
  await page.goto('/examiner/import');

  await page.getByTestId('draft-bank').selectOption(bankId);
  await page.getByTestId('draft-file').setInputFiles({
    name: file.name,
    mimeType: 'application/zip',
    buffer: Buffer.from(file.bytes),
  });
  await page.getByTestId('draft-upload').click();

  await page.waitForURL(/\/examiner\/import\/drafts\/[0-9a-f-]+$/, { timeout: 30_000 });
  return page.url().split('/').pop()!;
}

async function waitForParse(draftId: string, expected: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const { data } = await service()
          .from('import_drafts')
          .select('status')
          .eq('id', draftId)
          .single();
        return data?.status ?? '';
      },
      { timeout: 60_000, intervals: [1000] },
    )
    .toBe(expected);
}

test.describe('QTI 2.1 import/export', () => {
  test('upload a package, review it, exclude what cannot be represented, confirm', async ({
    page,
  }) => {
    await signInAsExaminer(page);
    const bankId = await createBank(page, 'import');

    const draftId = await uploadPackage(page, bankId, {
      name: 'physics-qti21.zip',
      bytes: sampleQtiPackage(),
    });

    // The handler returned as soon as the bytes were staged: unzipping and
    // parsing XML is the worker's job, never a request's.
    const { data: staged } = await service()
      .from('import_drafts')
      .select('status, source_kind')
      .eq('id', draftId)
      .single();
    expect(['queued', 'parsing', 'ready']).toContain(staged?.status);
    expect(staged?.source_kind).toBe('qti');
    expect(await questionCount(bankId)).toBe(0);

    // --- the REAL worker parses it --------------------------------------------
    await waitForParse(draftId, 'ready');
    await expect(page.getByTestId('draft-row-1')).toBeVisible({ timeout: 30_000 });

    // --- eight items, rendered with the runner's own component -----------------
    for (const ordinal of [1, 2, 3, 4, 5, 6, 7, 8]) {
      await expect(page.getByTestId(`draft-row-${ordinal}`)).toBeVisible();
    }

    await expect(page.getByTestId('draft-row-1')).toContainText('capital of India');
    await expect(page.getByTestId('draft-row-1')).toContainText('Delhi');
    await expect(page.getByTestId('draft-row-4')).toContainText('acceleration due to gravity');
    await expect(page.getByTestId('draft-row-6')).toContainText('New Delhi');
    await expect(page.getByTestId('draft-row-7')).toContainText('revolt of 1857');

    // --- the hotspot item says what it is, rather than becoming a wrong question
    const hotspot = page.getByTestId('draft-row-8');
    await expect(hotspot).toContainText('Click on the nucleus');
    await expect(page.getByTestId('notes-8')).toContainText('hotspot question');
    await expect(hotspot).toHaveAttribute('data-flagged', 'true');

    // …and it blocks the import, through the ordinary validation.
    await expect(page.getByTestId('commit-blocked')).toBeVisible();
    await expect(page.getByTestId('open-confirm')).toBeDisabled();
    expect(await questionCount(bankId)).toBe(0);

    // --- the reviewer excludes it ------------------------------------------------
    await page.getByTestId('exclude-8').check();
    await expect(page.getByTestId('draft-row-8')).toHaveAttribute('data-excluded', 'true');
    await expect(page.getByTestId('open-confirm')).toBeEnabled();

    // Excluding is not importing.
    expect(await questionCount(bankId)).toBe(0);

    // --- confirm -------------------------------------------------------------------
    await page.getByTestId('open-confirm').click();
    await page.getByTestId('confirm-import').click();

    await expect(page.getByTestId('draft-committed')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('draft-committed')).toContainText('7');

    expect(await questionCount(bankId)).toBe(7);

    const { data: questions } = await service()
      .from('questions')
      .select('id, current_version_id')
      .eq('bank_id', bankId);

    const { data: versions } = await service()
      .from('question_versions')
      .select('type, stem_rich, payload_jsonb, default_marks')
      .in(
        'id',
        (questions ?? []).map((question) => question.current_version_id!),
      );

    expect((versions ?? []).map((version) => version.type).sort()).toEqual([
      'essay',
      'matching',
      'mcq_multi',
      'mcq_single',
      'numeric',
      'ordering',
      'true_false',
    ]);

    // The numeric item kept the tolerance its QTI response processing declared.
    const numeric = (versions ?? []).find((version) => version.type === 'numeric');
    expect(numeric?.payload_jsonb).toMatchObject({
      tolerance: { mode: 'absolute', value: 0.1 },
    });

    // --- export, and re-import the export ------------------------------------------
    const exported = await page.request.get(`/api/v1/banks/${bankId}/qti-export`);
    expect(exported.ok()).toBeTruthy();
    expect(exported.headers()['content-type']).toContain('application/zip');
    expect(exported.headers()['content-disposition']).toContain('-qti21.zip');

    const bytes = new Uint8Array(await exported.body());
    expect(bytes.byteLength).toBeGreaterThan(500);

    const target = await createBank(page, 'reimport');
    const reDraftId = await uploadPackage(page, target, {
      name: 'reimport-qti21.zip',
      bytes,
    });

    await waitForParse(reDraftId, 'ready');
    await expect(page.getByTestId('draft-row-7')).toBeVisible({ timeout: 30_000 });

    // Our own export has nothing to flag, so the confirm is available at once.
    await expect(page.getByTestId('commit-blocked')).toHaveCount(0);
    await page.getByTestId('open-confirm').click();
    await page.getByTestId('confirm-import').click();

    await expect(page.getByTestId('draft-committed')).toBeVisible({ timeout: 30_000 });
    expect(await questionCount(target)).toBe(7);
  });

  test('a malicious package is refused, and none of it is imported', async ({ page }) => {
    await signInAsExaminer(page);
    const bankId = await createBank(page, 'xxe');

    const draftId = await uploadPackage(page, bankId, {
      name: 'innocent-qti21.zip',
      bytes: xxeQtiPackage(),
    });

    await waitForParse(draftId, 'unparseable');
    await page.reload();

    // There is no review screen for it at all: a package carrying an XXE payload
    // is not a question paper with a problem in it.
    await expect(page.getByTestId('draft-unparseable')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('draft-unparseable')).toContainText(
      'document-type declaration',
    );
    await expect(page.getByTestId('draft-unparseable')).toContainText('Nothing was written');
    await expect(page.getByTestId('draft-row-1')).toHaveCount(0);

    // The archive also held a perfectly ordinary multiple-choice question.
    expect(await questionCount(bankId)).toBe(0);

    const { data: rows } = await service()
      .from('import_drafts')
      .select('rows_jsonb, error')
      .eq('id', draftId)
      .single();
    expect(rows?.rows_jsonb).toEqual([]);
    expect(String(rows?.error)).toMatch(/XXE/);
  });
});
