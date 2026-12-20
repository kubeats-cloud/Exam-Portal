import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import {
  commitImportDraft,
  createImportDraft,
  loadImportDraft,
  saveImportDraftRows,
} from '@/lib/services/imports/drafts';
import { exportBankToQti } from '@/lib/services/qti/export';
import { authorQuestion } from '@/lib/services/questions';
import { readQtiPackage } from '@/lib/services/imports/qti-package';
import { parseOne } from '@/worker/processors/import-parse';
import { readZip } from '@/lib/services/imports/zip';
import type { DraftQuestionRow } from '@/lib/contracts';
import {
  billionLaughsQtiPackage,
  manifestlessQtiPackage,
  sampleQtiPackage,
  xxeQtiPackage,
  zipBombQtiPackage,
} from '@/tests/fixtures/qti';

/**
 * Pass 13 — QTI 2.1 import and export, against local Supabase.
 *
 * The claims under test, in the order they matter:
 *
 *   * **nothing auto-publishes.** A parsed package produces DRAFTS and stops;
 *     the only route into the bank is the review screen's confirm.
 *   * **a QTI import is the same import.** It ends in the same
 *     `commit_import_draft()` → `import_questions_batch()` transaction as a
 *     spreadsheet, writes the same `question_versions` rows and is audited the
 *     same way.
 *   * **a malicious package is refused, not processed** — and refused BEFORE a
 *     draft reaches a reviewer, with nothing written.
 *   * **a supported type round-trips**: export a bank, re-import the file,
 *     and the questions are equivalent.
 *   * the Pass 3-12 grant traps stay closed.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

describeDb('Pass 13 · QTI 2.1 import/export', () => {
  let examiner: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let examinerId = '';
  let orgId = '';
  const banks: string[] = [];

  async function makeBank(label: string): Promise<string> {
    const { data, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: orgId,
        name: `pass13 ${label} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        owner_id: examinerId,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`bank: ${error.message}`);
    banks.push(data.id);
    return data.id;
  }

  /** Upload → parse, exactly as the app and the worker do it. */
  async function uploadAndParse(
    bankId: string,
    file: { name: string; bytes: Uint8Array },
  ): Promise<string> {
    const created = await createImportDraft(examiner, { input: { bankId }, file });
    if ('error' in created) throw new Error(created.error);

    // The WORKER's job, run directly: nothing in a request ever opens a zip.
    await parseOne(service, created.draftId);
    return created.draftId;
  }

  beforeAll(async () => {
    examiner = await signInAs('examiner');
    service = serviceClient();

    const {
      data: { user },
    } = await examiner.auth.getUser();
    examinerId = user!.id;

    const { data: profile } = await examiner
      .from('profiles')
      .select('org_id')
      .eq('id', examinerId)
      .single();
    orgId = profile!.org_id!;
  }, 60_000);

  afterAll(async () => {
    for (const bankId of banks) {
      const { error } = await service.from('question_banks').delete().eq('id', bankId);
      if (error && !/violates foreign key/i.test(error.message)) {
        console.error('[pass13] bank cleanup failed', error.message);
      }
    }
    await signOutLocal(examiner);
  });

  /* =======================================================================
   * 1. A real package, through review, into the bank
   * ===================================================================== */

  describe('1 · import', () => {
    it('stages a package as drafts and writes NOTHING to the bank', async () => {
      const bankId = await makeBank('import');
      const draftId = await uploadAndParse(bankId, {
        name: 'physics-qti21.zip',
        bytes: sampleQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      expect('error' in loaded ? loaded.error : '').toBe('');
      if ('error' in loaded) return;

      expect(loaded.draft.status).toBe('ready');
      expect(loaded.draft.sourceKind).toBe('qti');
      expect(loaded.draft.rows).toHaveLength(8);
      expect(loaded.draft.notes.qti?.manifestFound).toBe(true);

      // Not one question exists yet. This is the pass's governing rule.
      const { count } = await examiner
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('flags the hotspot item and refuses the commit until it is dealt with', async () => {
      const bankId = await makeBank('flagged');
      const draftId = await uploadAndParse(bankId, {
        name: 'physics-qti21.zip',
        bytes: sampleQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const hotspot = loaded.draft.rows.find((row) =>
        row.flags.includes('qti_unsupported_interaction'),
      );
      expect(hotspot, 'the hotspot item should be flagged').toBeDefined();
      expect(hotspot?.notes.join(' ')).toMatch(/hotspot/);

      // The review screen shows it as blocking, from the SAME pipeline the
      // commit runs: it has no options and no key, so it is not a question yet.
      expect(loaded.draft.committable).toBe(false);
      expect(Object.keys(loaded.draft.rowIssues).length).toBeGreaterThan(0);

      const refused = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: loaded.draft.rows,
      });
      expect('error' in refused ? refused.error : '').toMatch(/still need attention/);

      const { count } = await examiner
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('commits once the reviewer excludes the item nothing can represent', async () => {
      const bankId = await makeBank('commit');
      const draftId = await uploadAndParse(bankId, {
        name: 'physics-qti21.zip',
        bytes: sampleQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const rows: DraftQuestionRow[] = loaded.draft.rows.map((row) =>
        row.flags.includes('qti_unsupported_interaction') ? { ...row, excluded: true } : row,
      );

      const saved = await saveImportDraftRows(examiner, draftId, { rows });
      expect('error' in saved ? saved.error : '').toBe('');

      const reloaded = await loadImportDraft(examiner, draftId);
      if ('error' in reloaded) throw new Error(reloaded.error);
      expect(reloaded.draft.committable).toBe(true);

      const committed = await commitImportDraft(examiner, draftId, {
        fingerprint: reloaded.draft.fingerprint,
        rows,
      });
      expect('error' in committed ? committed.error : '').toBe('');
      if ('error' in committed) return;

      // Seven of the eight: the hotspot was excluded by a human, on purpose.
      expect(committed.result.questionsCreated).toBe(7);

      const { data: versions } = await examiner
        .from('questions')
        .select(
          `id, external_ref,
           question_versions!question_versions_question_id_fkey (type, stem_rich, default_marks)`,
        )
        .eq('bank_id', bankId);

      const types = (versions ?? [])
        .flatMap((question) => question.question_versions)
        .map((version) => version.type)
        .sort();

      expect(types).toEqual(
        ['essay', 'matching', 'mcq_multi', 'mcq_single', 'numeric', 'ordering', 'true_false'].sort(),
      );

      // The commit is audited by import_questions_batch(), as every import is.
      const { data: audit } = await service
        .from('audit_log')
        .select('action, entity')
        .eq('entity_id', bankId)
        .eq('action', 'import.commit');
      expect((audit ?? []).length).toBeGreaterThan(0);
    });

    it('imports a numeric item with the tolerance the package declared', async () => {
      const bankId = await makeBank('numeric');
      const draftId = await uploadAndParse(bankId, {
        name: 'physics-qti21.zip',
        bytes: sampleQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const numeric = loaded.draft.rows.find((row) => row.type === 'numeric');
      expect(numeric?.tolerance).toBe('0.1');
      expect(numeric?.toleranceMode).toBe('absolute');
      expect(numeric?.unit).toBe('m/s2');

      const rows = loaded.draft.rows.map((row) =>
        row.flags.includes('qti_unsupported_interaction') ? { ...row, excluded: true } : row,
      );
      const committed = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows,
      });
      if ('error' in committed) throw new Error(committed.error);

      const { data } = await examiner
        .from('question_versions')
        .select('payload_jsonb, question_id, type')
        .eq('type', 'numeric');

      const payloads = (data ?? []).map((row) => row.payload_jsonb as { tolerance?: unknown });
      expect(
        payloads.some(
          (payload) =>
            JSON.stringify(payload.tolerance) === JSON.stringify({ mode: 'absolute', value: 0.1 }),
        ),
      ).toBe(true);
    });

    it('accepts a package with no manifest at all', async () => {
      const bankId = await makeBank('nomanifest');
      const draftId = await uploadAndParse(bankId, {
        name: 'loose-items.zip',
        bytes: manifestlessQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);
      expect(loaded.draft.status).toBe('ready');
      expect(loaded.draft.rows).toHaveLength(1);
    });
  });

  /* =======================================================================
   * 2. Malicious packages
   * ===================================================================== */

  describe('2 · a malicious package is refused, not processed', () => {
    it('refuses an XXE payload, leaving no reviewable draft and no question', async () => {
      const bankId = await makeBank('xxe');
      const draftId = await uploadAndParse(bankId, {
        name: 'evil-qti21.zip',
        bytes: xxeQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.draft.status).toBe('unparseable');
      expect(loaded.draft.rows).toHaveLength(0);
      expect(loaded.draft.error ?? '').toMatch(/document-type declaration/i);
      expect(loaded.draft.committable).toBe(false);

      // The package also held one perfectly good question. It is not here.
      const { count } = await examiner
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('refuses an entity-expansion bomb', async () => {
      const bankId = await makeBank('bomb');
      const draftId = await uploadAndParse(bankId, {
        name: 'lol-qti21.zip',
        bytes: billionLaughsQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.draft.status).toBe('unparseable');
      expect(loaded.draft.rows).toHaveLength(0);
      expect(loaded.draft.error ?? '').toMatch(/entity expansion/i);
    });

    it('refuses a decompression bomb', async () => {
      const bankId = await makeBank('zipbomb');
      const draftId = await uploadAndParse(bankId, {
        name: 'bomb-qti21.zip',
        bytes: zipBombQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);
      expect(loaded.draft.status).toBe('unparseable');
      expect(loaded.draft.error ?? '').toMatch(/limit/);
    });

    it('stages the bytes where no session can read them, and deletes them after', async () => {
      const bankId = await makeBank('bytes');
      const created = await createImportDraft(examiner, {
        input: { bankId },
        file: { name: 'physics-qti21.zip', bytes: sampleQtiPackage() },
      });
      if ('error' in created) throw new Error(created.error);

      // No grant for `authenticated` at all (0009 §4).
      const { error: readError } = await examiner
        .from('import_draft_files')
        .select('draft_id')
        .eq('draft_id', created.draftId);
      expect(readError, 'a session must not read staged upload bytes').not.toBeNull();

      await parseOne(service, created.draftId);

      // And once parsed, the question paper is gone.
      const { data: left } = await service
        .from('import_draft_files')
        .select('draft_id')
        .eq('draft_id', created.draftId);
      expect(left ?? []).toHaveLength(0);
    });
  });

  /* =======================================================================
   * 3. Export, and the round trip
   * ===================================================================== */

  describe('3 · export', () => {
    it('exports a bank and re-imports it into equivalent questions', async () => {
      const source = await makeBank('export-source');
      const draftId = await uploadAndParse(source, {
        name: 'physics-qti21.zip',
        bytes: sampleQtiPackage(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const rows = loaded.draft.rows.map((row) =>
        row.flags.includes('qti_unsupported_interaction') ? { ...row, excluded: true } : row,
      );
      const committed = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows,
      });
      if ('error' in committed) throw new Error(committed.error);

      // --- export --------------------------------------------------------
      const exported = await exportBankToQti(examiner, { bankId: source });
      expect('error' in exported ? exported.error : '').toBe('');
      if ('error' in exported) return;

      expect(exported.result.summary.items).toBe(7);
      expect(exported.result.fileName).toMatch(/-qti21\.zip$/);

      const archive = readZip(exported.result.bytes);
      expect(archive.ok).toBe(true);
      if (!archive.ok) return;
      expect(archive.entries.map((entry) => entry.path)).toContain('imsmanifest.xml');
      expect(archive.entries.map((entry) => entry.path)).toContain('README.txt');

      // The export is audited, once, as an act in its own right.
      const { data: audit } = await service
        .from('audit_log')
        .select('action')
        .eq('entity_id', source)
        .eq('action', 'qti.export');
      expect((audit ?? []).length).toBe(1);

      // --- re-import -----------------------------------------------------
      const target = await makeBank('export-target');
      const reDraftId = await uploadAndParse(target, {
        name: exported.result.fileName,
        bytes: exported.result.bytes,
      });

      const reloaded = await loadImportDraft(examiner, reDraftId);
      if ('error' in reloaded) throw new Error(reloaded.error);

      expect(reloaded.draft.status).toBe('ready');
      expect(reloaded.draft.rows).toHaveLength(7);
      // Our own export has nothing to flag: every item it wrote is a type this
      // platform has.
      expect(reloaded.draft.rows.flatMap((row) => row.flags)).toEqual([]);
      expect(reloaded.draft.committable).toBe(true);

      const reCommitted = await commitImportDraft(examiner, reDraftId, {
        fingerprint: reloaded.draft.fingerprint,
        rows: reloaded.draft.rows,
      });
      if ('error' in reCommitted) throw new Error(reCommitted.error);
      expect(reCommitted.result.questionsCreated).toBe(7);

      // --- the two banks hold the same questions --------------------------
      const summarise = async (bankId: string) => {
        const { data } = await examiner
          .from('questions')
          .select(
            `id, question_versions!question_versions_question_id_fkey (
               type, stem_rich, payload_jsonb, default_marks, negative_marks
             )`,
          )
          .eq('bank_id', bankId);

        return (data ?? [])
          .flatMap((question) => question.question_versions)
          .map((version) => ({
            type: version.type,
            stem: version.stem_rich,
            marks: Number(version.default_marks),
            negative: Number(version.negative_marks),
            payload: JSON.stringify(version.payload_jsonb),
          }))
          .sort((a, b) => a.stem.localeCompare(b.stem));
      };

      expect(await summarise(target)).toEqual(await summarise(source));
    });

    it('reports a coding question as unexportable instead of writing a wrong one', async () => {
      const bankId = await makeBank('coding');

      /**
       * Authored through the ORDINARY authoring path, not by inserting the row.
       *
       * A coding question's hidden tests live in the protected answer-key column,
       * and `tests/unit/answer-key-containment.test.ts` fails the build if that
       * column's name appears in code outside a short allow-list. Going through
       * `authorQuestion()` means this suite does not have to be added to it —
       * the point of the allow-list is that it stays short.
       */
      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            type: 'coding',
            stemRich: 'Reverse a string.',
            payload: {
              languages: ['python3'],
              limits: { timeSec: 2, memoryKb: 128_000, outputKb: 64 },
              visibleTests: [{ id: 't1', stdin: 'ab', expectedStdout: 'ba' }],
            },
            answerKey: {
              hiddenTests: [{ id: 'h1', stdin: 'xyz', expectedStdout: 'zyx' }],
            },
            defaultMarks: 10,
            negativeMarks: 0,
          },
          meta: { tags: [], difficulty: null, section: null, externalRef: null },
        },
      });
      expect('error' in authored ? JSON.stringify(authored) : '').toBe('');

      const exported = await exportBankToQti(examiner, { bankId });
      // The only question in the bank cannot be expressed, so there is nothing
      // to write — and the refusal names the reason rather than producing an
      // empty package.
      expect('error' in exported ? exported.error : '').toMatch(/no interaction for it/);
    });
  });

  /* =======================================================================
   * 4. The grant traps
   * ===================================================================== */

  describe('4 · no new anonymous-callable surface', () => {
    it('anon cannot reach the upload RPC with the new kind either', async () => {
      const anon = anonClient();
      const { error } = await anon.rpc('create_import_draft', {
        p_bank_id: '00000000-0000-4000-8000-000000000000',
        p_filename: 'evil.zip',
        p_kind: 'qti',
        p_fingerprint: 'a'.repeat(64),
        p_data_base64: 'UEsDBA==',
      });

      expect(error, 'anon must not reach create_import_draft()').not.toBeNull();
      expect(`${error?.code ?? ''} ${error?.message ?? ''}`).toMatch(
        /42501|permission denied|not find the function|schema cache/i,
      );
    });

    it('still refuses a kind nothing can read', async () => {
      const bankId = await makeBank('kind');
      const { error } = await examiner.rpc('create_import_draft', {
        p_bank_id: bankId,
        p_filename: 'x.bin',
        p_kind: 'docx',
        p_fingerprint: 'a'.repeat(64),
        p_data_base64: 'AAAA',
      });
      expect(error?.message ?? '').toMatch(/unknown document kind/);
    });

    it('a candidate cannot export a bank', async () => {
      const bankId = await makeBank('candidate');
      const student = await signInAs('student');
      try {
        const exported = await exportBankToQti(student, { bankId });
        expect('error' in exported ? exported.error : '').toMatch(/not found|permit/i);
      } finally {
        await signOutLocal(student);
      }
    });
  });

  /* =======================================================================
   * 5. The reader itself, against the same bytes the database stored
   * ===================================================================== */

  it('reads the staged bytes back identically (base64 round trip)', async () => {
    const bankId = await makeBank('bytes-roundtrip');
    const bytes = sampleQtiPackage();

    const created = await createImportDraft(examiner, {
      input: { bankId },
      file: { name: 'physics-qti21.zip', bytes },
    });
    if ('error' in created) throw new Error(created.error);

    const { data: base64 } = await service.rpc('read_import_draft_file', {
      p_draft_id: created.draftId,
    });

    const restored = new Uint8Array(Buffer.from(String(base64), 'base64'));
    expect(Buffer.from(restored).equals(Buffer.from(bytes))).toBe(true);

    // And the reader gets the same answer from the restored bytes.
    const read = readQtiPackage({ name: 'physics-qti21.zip', bytes: restored });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.read.rows).toHaveLength(8);
  });
});
