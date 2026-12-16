import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { signInAsExaminer } from './fixtures';
import {
  inlineKeyPdfQuestionPaper,
  samplePdfQuestionPaper,
  scannedPdf,
} from '../fixtures/pdfs';

/**
 * PASS 6 EXIT CHECK — PDF-assisted import, end to end.
 *
 * The claims:
 *
 *   * a sample PDF question bank uploads, is parsed **by the real worker off the
 *     real queue**, and is reviewed and committed through the browser into
 *     versioned questions;
 *   * **nothing is written until a human presses confirm** — asserted against
 *     the database at every step before that;
 *   * a question whose answer the document never stated BLOCKS the import until
 *     the reviewer supplies it;
 *   * a malformed document writes nothing and shows the "enter them by hand"
 *     state.
 *
 * The parity claim — that a committed PDF import produces the same rows an XLSX
 * import of the same content would — is proven in
 * `tests/integration/pdf-import.test.ts`, where both paths can be run against
 * one database and compared field by field. Here the concern is the human path.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

async function createBank(page: Page, label: string): Promise<string> {
  const response = await page.request.post('/api/v1/banks', {
    data: { name: `E2E pass6 ${label} ${Date.now().toString(36)}` },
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

/** Uploads a document through the real form and lands on the review screen. */
async function uploadDocument(
  page: Page,
  bankId: string,
  file: { name: string; bytes: Uint8Array },
): Promise<string> {
  await page.goto('/examiner/import');

  await page.getByTestId('draft-bank').selectOption(bankId);
  await page.getByTestId('draft-file').setInputFiles({
    name: file.name,
    mimeType: 'application/pdf',
    buffer: Buffer.from(file.bytes),
  });
  await page.getByTestId('draft-upload').click();

  await page.waitForURL(/\/examiner\/import\/drafts\/[0-9a-f-]+$/, { timeout: 30_000 });
  return page.url().split('/').pop()!;
}

test.describe('PDF-assisted import', () => {
  test('upload, parse, review, edit, confirm — and nothing before the confirm', async ({
    page,
  }) => {
    await signInAsExaminer(page);
    const bankId = await createBank(page, 'happy');

    // --- upload ---------------------------------------------------------------
    const draftId = await uploadDocument(page, bankId, {
      name: 'physics.pdf',
      bytes: samplePdfQuestionPaper(),
    });

    // The handler returned as soon as the document was staged: the parse is the
    // worker's job, not a request's.
    const { data: staged } = await service()
      .from('import_drafts')
      .select('status, source_kind, source_bytes')
      .eq('id', draftId)
      .single();
    expect(['queued', 'parsing', 'ready']).toContain(staged?.status);
    expect(staged?.source_kind).toBe('pdf');

    expect(await questionCount(bankId)).toBe(0);

    // --- the REAL worker parses it --------------------------------------------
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
      .toBe('ready');

    // The page is polling; it picks the change up on its own.
    await expect(page.getByTestId('draft-row-1')).toBeVisible({ timeout: 30_000 });

    // --- the review screen shows every question, as the student will see it ----
    for (const ordinal of [1, 2, 3, 4]) {
      await expect(page.getByTestId(`draft-row-${ordinal}`)).toBeVisible();
    }

    // Rendered with the runner's own component: the stem and the options.
    const first = page.getByTestId('draft-row-1');
    await expect(first).toContainText('Which planet is closest to the Sun?');
    await expect(first).toContainText('Mercury');
    await expect(first.getByTestId('confidence-1')).toHaveText('100%');

    // The key the document stated, read back by the parser.
    await expect(first).not.toContainText('No answer key found');

    // --- still nothing in the bank ---------------------------------------------
    expect(await questionCount(bankId)).toBe(0);
    // And the uploaded document has been released now that it is parsed.
    const { data: files } = await service()
      .from('import_draft_files')
      .select('draft_id')
      .eq('draft_id', draftId);
    expect(files ?? []).toEqual([]);

    // --- the reviewer EDITS a question ------------------------------------------
    await page.getByTestId('toggle-edit-2').click();
    const stem = page.getByTestId('stem-2');
    await expect(stem).toBeVisible();
    await stem.fill('What is the SI unit of force? (edited during review)');

    // The student's view follows the edit immediately.
    await expect(page.getByTestId('draft-row-2')).toContainText('edited during review');

    await page.getByTestId('save-draft').click();
    await expect(page.getByTestId('save-draft')).toHaveText('Saved', { timeout: 20_000 });

    // Saving is not importing.
    expect(await questionCount(bankId)).toBe(0);

    // --- confirm -----------------------------------------------------------------
    await page.getByTestId('open-confirm').click();
    await page.getByTestId('confirm-import').click();

    await expect(page.getByTestId('draft-committed')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('draft-committed')).toContainText('4');

    // --- versioned questions, with the reviewer's edit ------------------------------
    expect(await questionCount(bankId)).toBe(4);

    const { data: questions } = await service()
      .from('questions')
      .select('id, status, current_version_id')
      .eq('bank_id', bankId);

    expect((questions ?? []).length).toBe(4);
    expect((questions ?? []).every((question) => question.status === 'published')).toBe(true);
    expect((questions ?? []).every((question) => question.current_version_id !== null)).toBe(true);

    const { data: versions } = await service()
      .from('question_versions')
      .select('version, type, stem_rich, payload_jsonb')
      .in(
        'id',
        (questions ?? []).map((question) => question.current_version_id!),
      );

    expect((versions ?? []).every((version) => version.version === 1)).toBe(true);
    expect((versions ?? []).map((version) => version.stem_rich)).toContain(
      'What is the SI unit of force? (edited during review)',
    );

    const planets = (versions ?? []).find((version) =>
      version.stem_rich.includes('closest to the Sun'),
    );
    expect(planets?.type).toBe('mcq_single');
    expect(planets?.payload_jsonb).toEqual({
      options: [
        { id: 'A', text: 'Venus' },
        { id: 'B', text: 'Mercury' },
        { id: 'C', text: 'Mars' },
        { id: 'D', text: 'Earth' },
      ],
    });

    // --- audited as an import, on the same action as an XLSX one ---------------------
    const { data: audit } = await service()
      .from('audit_log')
      .select('action, after_jsonb')
      .eq('entity_id', bankId)
      .eq('action', 'import.commit');

    expect((audit ?? []).length).toBe(1);
    expect((audit?.[0]?.after_jsonb as { fileName?: string })?.fileName).toBe('physics.pdf');

    // --- and it cannot be imported twice ----------------------------------------------
    await page.reload();
    await expect(page.getByTestId('draft-committed')).toBeVisible();
    await expect(page.getByTestId('open-confirm')).toHaveCount(0);
  });

  test('a question whose answer the document never states blocks the import', async ({ page }) => {
    await signInAsExaminer(page);
    const bankId = await createBank(page, 'flagged');

    const draftId = await uploadDocument(page, bankId, {
      name: 'chemistry.pdf',
      bytes: inlineKeyPdfQuestionPaper(),
    });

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
      .toBe('ready');

    await expect(page.getByTestId('draft-row-3')).toBeVisible({ timeout: 30_000 });

    // --- the third question is flagged, and the import is blocked ---------------
    await expect(page.getByTestId('flags-3')).toContainText('No answer key found');
    await expect(page.getByTestId('commit-blocked')).toBeVisible();
    await expect(page.getByTestId('open-confirm')).toBeDisabled();

    // The answer was NOT guessed.
    const { data: draft } = await service()
      .from('import_drafts')
      .select('rows_jsonb')
      .eq('id', draftId)
      .single();
    const rows = draft!.rows_jsonb as Array<{ correct: string; flags: string[] }>;
    expect(rows[2]?.correct).toBe('');
    expect(rows[2]?.flags).toContain('needs_answer_key');

    // --- the reviewer supplies it ------------------------------------------------
    await page.getByTestId('toggle-edit-3').click();
    await page.getByTestId('correct-3-B').check();

    await expect(page.getByTestId('commit-blocked')).toHaveCount(0);
    await expect(page.getByTestId('open-confirm')).toBeEnabled();

    expect(await questionCount(bankId)).toBe(0);

    await page.getByTestId('open-confirm').click();
    await page.getByTestId('confirm-import').click();

    await expect(page.getByTestId('draft-committed')).toBeVisible({ timeout: 30_000 });
    expect(await questionCount(bankId)).toBe(3);
  });

  test('a document that cannot be read writes nothing and offers manual entry', async ({
    page,
  }) => {
    await signInAsExaminer(page);
    const bankId = await createBank(page, 'scan');

    const draftId = await uploadDocument(page, bankId, {
      name: 'scanned-paper.pdf',
      bytes: scannedPdf(),
    });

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
      .toBe('unparseable');

    const panel = page.getByTestId('draft-unparseable');
    await expect(panel).toBeVisible({ timeout: 30_000 });

    // It says what is wrong…
    await expect(panel).toContainText('no text layer');
    // …that nothing happened…
    await expect(panel).toContainText('Nothing was written to the question bank');
    // …and what to do instead.
    await expect(panel).toContainText('XLSX template');
    await expect(panel).toContainText('by hand');

    // There is no confirm button at all on this screen.
    await expect(page.getByTestId('open-confirm')).toHaveCount(0);
    expect(await questionCount(bankId)).toBe(0);

    // A renamed text file does not even reach the worker.
    await page.goto('/examiner/import');
    await page.getByTestId('draft-bank').selectOption(bankId);
    await page.getByTestId('draft-file').setInputFiles({
      name: 'not-really.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('I am a text file wearing a hat.'),
    });
    await page.getByTestId('draft-upload').click();

    await expect(page.getByTestId('upload-error')).toBeVisible();
    await expect(page.getByTestId('upload-error')).toContainText('does not begin with %PDF');
    expect(await questionCount(bankId)).toBe(0);
  });
});
