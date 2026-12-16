import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as XLSX from '@e965/xlsx';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import {
  cancelImportDraft,
  commitImportDraft,
  createImportDraft,
  listImportDrafts,
  loadImportDraft,
  saveImportDraftRows,
} from '@/lib/services/imports/drafts';
import { commitImport, dryRunImport } from '@/lib/services/imports';
import { parseOne } from '@/worker/processors/import-parse';
import {
  inlineKeyPdfQuestionPaper,
  notAPdf,
  prosePdf,
  samplePdfQuestionPaper,
  scannedPdf,
} from '@/tests/fixtures/pdfs';
import type { DraftQuestionRow } from '@/lib/contracts';

/**
 * Pass 6 — PDF-assisted import, against local Supabase.
 *
 * The claims under test, in the order they matter:
 *
 *   * **nothing auto-publishes** — a parsed document produces drafts and stops;
 *   * **a PDF import and an XLSX import are the same import** — proven by
 *     importing identical content down both paths and comparing the stored
 *     question versions field by field, answer keys included;
 *   * a document that cannot be parsed writes NOTHING and says so;
 *   * the parse never happens in a request;
 *   * the Pass 3/4/5 grant and `current_user` traps are not reintroduced.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** The four questions in `samplePdfQuestionPaper()`, as the XLSX template. */
const PAPER = [
  {
    stem: 'Which planet is closest to the Sun?',
    options: ['Venus', 'Mercury', 'Mars', 'Earth'],
    correct: 'B',
  },
  {
    stem: 'What is the SI unit of force?',
    options: ['Joule', 'Pascal', 'Newton', 'Watt'],
    correct: 'C',
  },
  {
    stem: 'Which gas do plants absorb during photosynthesis?',
    options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium'],
    correct: 'C',
  },
  {
    stem: 'The acceleration due to gravity at sea level is closest to:',
    options: ['7.8 m/s2', '8.8 m/s2', '9.8 m/s2', '10.8 m/s2'],
    correct: 'C',
  },
];

const TEMPLATE_HEADERS = [
  'type',
  'stem',
  'optionA',
  'optionB',
  'optionC',
  'optionD',
  'correct',
  'marks',
  'negative',
  'tolerance',
  'toleranceMode',
  'unit',
  'section',
  'tags',
  'difficulty',
  'externalRef',
];

/** The same four questions as a spreadsheet, for the parity test. */
function equivalentWorkbook(): Uint8Array {
  const rows = PAPER.map((question) => [
    'mcq_single',
    question.stem,
    ...question.options,
    question.correct,
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
    '',
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([TEMPLATE_HEADERS, ...rows]),
    'Questions',
  );
  return new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

describeDb('Pass 6 · PDF-assisted import', () => {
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
        name: `pass6 ${label} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        owner_id: examinerId,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`bank: ${error.message}`);
    banks.push(data.id);
    return data.id;
  }

  /** Upload → parse, as the app and the worker do it, and return the draft id. */
  async function uploadAndParse(
    bankId: string,
    file: { name: string; bytes: Uint8Array },
  ): Promise<string> {
    const created = await createImportDraft(examiner, {
      input: { bankId },
      file: { name: file.name, bytes: file.bytes },
    });
    if ('error' in created) throw new Error(created.error);

    // The WORKER's job, run directly. In production the queue or the sweeper
    // calls exactly this; nothing in a request ever opens a PDF.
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
    // Drafts cascade with their bank; a bank whose questions are pinned by a
    // published exam cannot go, which is Pass 2's freeze and not a failure.
    for (const bankId of banks) {
      const { error } = await service.from('question_banks').delete().eq('id', bankId);
      if (error && !/violates foreign key/i.test(error.message)) {
        console.error('[pass6] bank cleanup failed', error.message);
      }
    }
    await signOutLocal(examiner);
  });

  /* =======================================================================
   * 1. The authorisation surface
   * ===================================================================== */

  describe('1 · the grant traps stay closed', () => {
    it('NO new function is callable by anon', async () => {
      const anon = anonClient();
      const nowhere = '00000000-0000-4000-8000-000000000000';

      const calls: Array<[string, Record<string, unknown>]> = [
        [
          'create_import_draft',
          {
            p_bank_id: nowhere,
            p_filename: 'x.pdf',
            p_kind: 'pdf',
            p_fingerprint: 'a'.repeat(64),
            p_data_base64: 'AAAA',
          },
        ],
        ['pending_import_drafts', { p_limit: 5 }],
        ['claim_import_draft', { p_draft_id: nowhere }],
        ['read_import_draft_file', { p_draft_id: nowhere }],
        ['complete_import_draft', { p_draft_id: nowhere, p_status: 'ready' }],
        ['save_import_draft_rows', { p_draft_id: nowhere, p_rows: [] }],
        ['commit_import_draft', { p_draft_id: nowhere, p_rows: [] }],
        ['cancel_import_draft', { p_draft_id: nowhere }],
      ];

      for (const [name, args] of calls) {
        const { error } = await anon.rpc(name as never, args as never);
        expect(error, `anon must not reach public.${name}()`).not.toBeNull();
        expect(
          `${error?.code ?? ''} ${error?.message ?? ''}`,
          `anon reached public.${name}() far enough to run it`,
        ).toMatch(/42501|permission denied|not find the function|schema cache/i);
      }
    });

    it('the worker-only RPCs are unreachable from a signed-in session', async () => {
      const nowhere = '00000000-0000-4000-8000-000000000000';
      for (const [name, args] of [
        ['pending_import_drafts', { p_limit: 5 }],
        ['claim_import_draft', { p_draft_id: nowhere }],
        ['read_import_draft_file', { p_draft_id: nowhere }],
        ['complete_import_draft', { p_draft_id: nowhere, p_status: 'ready' }],
      ] as Array<[string, Record<string, unknown>]>) {
        const { error } = await examiner.rpc(name as never, args as never);
        expect(error, `an examiner must not reach public.${name}()`).not.toBeNull();
      }
    });

    it('the uploaded bytes are invisible to a signed-in session', async () => {
      // Not by policy — by grant. There is no path to them from PostgREST.
      const { data, error } = await examiner.from('import_draft_files').select('draft_id');
      expect(error ?? { message: '' }).toBeTruthy();
      expect(data ?? []).toEqual([]);
    });
  });

  /* =======================================================================
   * 2. Upload and parse
   * ===================================================================== */

  describe('2 · upload stages, the worker parses', () => {
    let bankId = '';
    let draftId = '';

    beforeAll(async () => {
      bankId = await makeBank('parse');
    }, 60_000);

    it('an upload writes a staging row and NOTHING else', async () => {
      const created = await createImportDraft(examiner, {
        input: { bankId },
        file: { name: 'physics.pdf', bytes: samplePdfQuestionPaper() },
      });
      if ('error' in created) throw new Error(created.error);
      draftId = created.draftId;

      expect(created.status).toBe('queued');

      // No question exists yet. This is the heart of "never auto-publish".
      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('audits the upload as its own act', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action, actor_id, after_jsonb')
        .eq('entity_id', draftId)
        .eq('action', 'import.draft_create');

      expect((data ?? []).length).toBe(1);
      expect(data?.[0]?.actor_id).toBe(examinerId);
      expect((data?.[0]?.after_jsonb as { fileName?: string })?.fileName).toBe('physics.pdf');
    });

    it('the worker parses it into drafts', async () => {
      const result = await parseOne(service, draftId);

      expect(result.status).toBe('ready');
      expect(result.rows).toBe(4);
      expect(result.flagged).toBe(0);
      expect(result.pages).toBe(2);
    }, 60_000);

    it('and releases the uploaded bytes', async () => {
      // A question paper that has been read has no reason to stay on the server.
      const { data } = await service
        .from('import_draft_files')
        .select('draft_id')
        .eq('draft_id', draftId);
      expect(data ?? []).toEqual([]);
    });

    it('the review screen sees every question, as parsed', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.draft.status).toBe('ready');
      expect(loaded.draft.rows).toHaveLength(4);
      expect(loaded.draft.rows[0]).toMatchObject({
        stem: 'Which planet is closest to the Sun?',
        options: ['Venus', 'Mercury', 'Mars', 'Earth'],
        correct: 'B',
      });
      expect(loaded.draft.committable).toBe(true);
      expect(loaded.draft.rowIssues).toEqual({});
    });

    it('STILL nothing in the bank', async () => {
      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('a reviewer cannot see somebody else\'s draft', async () => {
      // A reviewer may read the bank's published questions; a half-checked parse
      // of a document is a different thing.
      const reviewer = await signInAs('reviewer');
      try {
        const loaded = await loadImportDraft(reviewer, draftId);
        expect('error' in loaded).toBe(true);
      } finally {
        await signOutLocal(reviewer);
      }
    });

    it('an org admin can', async () => {
      const admin = await signInAs('admin');
      try {
        const loaded = await loadImportDraft(admin, draftId);
        expect('error' in loaded).toBe(false);
      } finally {
        await signOutLocal(admin);
      }
    });

    it('a reviewer cannot start an import at all', async () => {
      const reviewer = await signInAs('reviewer');
      try {
        const created = await createImportDraft(reviewer, {
          input: { bankId },
          file: { name: 'x.pdf', bytes: samplePdfQuestionPaper() },
        });
        expect('error' in created).toBe(true);
        if (!('error' in created)) return;
        // Refused at the UPLOAD, not at the commit: offering work that cannot be
        // finished is worse than refusing it.
        expect(created.error).toMatch(/do not permit importing/i);
      } finally {
        await signOutLocal(reviewer);
      }
    });

    it('a candidate cannot see the draft, read it or commit it', async () => {
      const student = await signInAs('student');
      try {
        expect('error' in (await loadImportDraft(student, draftId))).toBe(true);
        const { error } = await student.rpc('commit_import_draft', {
          p_draft_id: draftId,
          p_rows: [] as never,
        });
        expect(error).not.toBeNull();
      } finally {
        await signOutLocal(student);
      }
    });

    it('commits only when a human asks, and then writes versioned questions', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const committed = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: loaded.draft.rows,
      });
      if ('error' in committed) throw new Error(JSON.stringify(committed));

      expect(committed.result.questionsCreated).toBe(4);
      expect(committed.result.versionsCreated).toBe(4);
      expect(committed.result.auditEventId).toBeTruthy();

      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(4);
    }, 60_000);

    it('writes the SAME audit action an XLSX import writes', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('entity_id', bankId)
        .eq('action', 'import.commit');

      expect((data ?? []).length).toBe(1);
      expect((data?.[0]?.after_jsonb as { questionsCreated?: number })?.questionsCreated).toBe(4);
      // The trail names the document the questions came from.
      expect((data?.[0]?.after_jsonb as { fileName?: string })?.fileName).toBe('physics.pdf');
    });

    it('marks the draft committed, in the same transaction', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);
      expect(loaded.draft.status).toBe('committed');
      expect(loaded.draft.committedQuestions).toBe(4);
      expect(loaded.draft.committedAt).toBeTruthy();
    });

    it('refuses a second commit of the same draft', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const again = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: loaded.draft.rows,
      });

      expect('error' in again).toBe(true);
      if (!('error' in again)) return;
      expect(again.error).toMatch(/already been committed/i);

      // And it did not double the bank.
      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(4);
    });

    it('refuses to edit a committed draft', async () => {
      const saved = await saveImportDraftRows(examiner, draftId, { rows: [] });
      expect('error' in saved).toBe(true);
    });
  });

  /* =======================================================================
   * 3. THE PARITY CHECK — one import, two doors
   * ===================================================================== */

  describe('3 · a PDF import and an XLSX import produce identical questions', () => {
    let pdfBank = '';
    let xlsxBank = '';

    beforeAll(async () => {
      pdfBank = await makeBank('parity-pdf');
      xlsxBank = await makeBank('parity-xlsx');
    }, 60_000);

    /** Everything a candidate and a grader will ever see of a question. */
    async function storedQuestions(bankId: string) {
      const { data: questions } = await service
        .from('questions')
        .select('id, current_version_id, status, tags, difficulty, external_ref')
        .eq('bank_id', bankId);

      const rows = [];
      for (const question of questions ?? []) {
        const { data: version } = await service
          .from('question_versions')
          .select('id, version, type, stem_rich, payload_jsonb, default_marks, negative_marks')
          .eq('id', question.current_version_id!)
          .single();

        // The answer key through the SANCTIONED path — the same function the
        // reveal screen uses. Pass 1's rule is that there is no other way to
        // read one, and a test is not an exception to it.
        const { data: key } = await examiner.rpc('get_answer_key', {
          p_question_version_id: question.current_version_id!,
        });

        rows.push({
          status: question.status,
          tags: question.tags,
          difficulty: question.difficulty,
          externalRef: question.external_ref,
          version: version!.version,
          type: version!.type,
          stem: version!.stem_rich,
          payload: version!.payload_jsonb,
          marks: Number(version!.default_marks),
          negative: Number(version!.negative_marks),
          answerKey: key,
        });
      }

      return rows.sort((a, b) => a.stem.localeCompare(b.stem));
    }

    it('imports the paper as a PDF', async () => {
      const draftId = await uploadAndParse(pdfBank, {
        name: 'physics.pdf',
        bytes: samplePdfQuestionPaper(),
      });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);
      expect(loaded.draft.committable).toBe(true);

      const committed = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: loaded.draft.rows,
      });
      if ('error' in committed) throw new Error(JSON.stringify(committed));
      expect(committed.result.questionsCreated).toBe(4);
    }, 90_000);

    it('imports the identical paper as an XLSX', async () => {
      const bytes = equivalentWorkbook();
      const dry = await dryRunImport(examiner, { bankId: xlsxBank, file: { name: 'p.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);
      expect(dry.result.clean).toBe(true);

      const committed = await commitImport(examiner, {
        bankId: xlsxBank,
        file: { name: 'p.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });
      if ('error' in committed) throw new Error(JSON.stringify(committed));
      expect(committed.result.questionsCreated).toBe(4);
    }, 90_000);

    it('and the stored questions are IDENTICAL, answer keys included', async () => {
      const fromPdf = await storedQuestions(pdfBank);
      const fromXlsx = await storedQuestions(xlsxBank);

      expect(fromPdf).toHaveLength(4);
      // The whole point of Pass 6 sharing the Pass 1 pipeline: not "equivalent",
      // not "near enough" — the same rows, field for field, because the same
      // mapRow(), the same Zod shapes, the same lib/engine checks and the same
      // import_questions_batch() produced them.
      expect(fromPdf).toEqual(fromXlsx);
    }, 60_000);

    it('including the payloads a candidate is rendered from', async () => {
      const fromPdf = await storedQuestions(pdfBank);
      const photosynthesis = fromPdf.find((row) => row.stem.includes('photosynthesis'));

      expect(photosynthesis?.payload).toEqual({
        options: [
          { id: 'A', text: 'Oxygen' },
          { id: 'B', text: 'Nitrogen' },
          { id: 'C', text: 'Carbon dioxide' },
          { id: 'D', text: 'Helium' },
        ],
      });
      expect(photosynthesis?.answerKey).toEqual({ correctOptionId: 'C' });
    }, 60_000);
  });

  /* =======================================================================
   * 4. Flag, never guess — and the review gate
   * ===================================================================== */

  describe('4 · a question with no printed answer cannot be committed unread', () => {
    let bankId = '';
    let draftId = '';

    beforeAll(async () => {
      bankId = await makeBank('flags');
      draftId = await uploadAndParse(bankId, {
        name: 'chem.pdf',
        bytes: inlineKeyPdfQuestionPaper(),
      });
    }, 90_000);

    it('flags the question whose answer the document never states', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.draft.rows).toHaveLength(3);
      const third = loaded.draft.rows[2]!;
      expect(third.correct).toBe('');
      expect(third.flags).toContain('needs_answer_key');

      // The review screen says so in the reviewer's language…
      expect(loaded.draft.rowIssues[3]?.[0]?.message).toMatch(/no answer key was found/i);
      // …and the import is blocked.
      expect(loaded.draft.committable).toBe(false);
    });

    it('REFUSES the commit while it stands, and writes nothing', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const attempt = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: loaded.draft.rows,
      });

      expect('error' in attempt).toBe(true);
      if (!('error' in attempt)) return;
      expect(attempt.error).toMatch(/still need attention/i);

      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('accepts it once the reviewer supplies the answer', async () => {
      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const edited: DraftQuestionRow[] = loaded.draft.rows.map((row) =>
        row.ordinal === 3 ? { ...row, correct: 'B', reviewed: true } : { ...row, reviewed: true },
      );

      // Saved first, as the review screen does, so a closed tab costs nothing.
      const saved = await saveImportDraftRows(examiner, draftId, { rows: edited });
      expect('error' in saved).toBe(false);

      const reloaded = await loadImportDraft(examiner, draftId);
      if ('error' in reloaded) throw new Error(reloaded.error);
      expect(reloaded.draft.committable).toBe(true);

      const committed = await commitImportDraft(examiner, draftId, {
        fingerprint: reloaded.draft.fingerprint,
        rows: reloaded.draft.rows,
      });
      if ('error' in committed) throw new Error(JSON.stringify(committed));
      expect(committed.result.questionsCreated).toBe(3);
    }, 60_000);

    it('stores the reviewer\'s answer, not the parser\'s blank', async () => {
      const { data: questions } = await service
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId);

      const keys = [];
      for (const question of questions ?? []) {
        const { data } = await examiner.rpc('get_answer_key', {
          p_question_version_id: question.current_version_id!,
        });
        keys.push(data);
      }

      expect(keys).toContainEqual({ correctOptionId: 'B' });
      expect(keys).toHaveLength(3);
    }, 60_000);

    it('a tampered commit is still re-validated server-side', async () => {
      // The rows on a commit are the browser's. A client that sent a row with no
      // answer, or a stem it never showed anyone, is caught by the same pipeline
      // that produced the preview — not trusted because the server once said the
      // draft was fine.
      const other = await makeBank('tamper');
      const tamperDraft = await uploadAndParse(other, {
        name: 'chem.pdf',
        bytes: inlineKeyPdfQuestionPaper(),
      });

      const loaded = await loadImportDraft(examiner, tamperDraft);
      if ('error' in loaded) throw new Error(loaded.error);

      const tampered = loaded.draft.rows.map((row) => ({ ...row, flags: [], correct: 'Z' }));

      const attempt = await commitImportDraft(examiner, tamperDraft, {
        fingerprint: loaded.draft.fingerprint,
        rows: tampered as DraftQuestionRow[],
      });

      expect('error' in attempt).toBe(true);
      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', other);
      expect(count ?? 0).toBe(0);
    }, 90_000);

    it('refuses a commit that quotes the wrong document', async () => {
      const other = await makeBank('fingerprint');
      const otherDraft = await uploadAndParse(other, {
        name: 'physics.pdf',
        bytes: samplePdfQuestionPaper(),
      });

      const loaded = await loadImportDraft(examiner, otherDraft);
      if ('error' in loaded) throw new Error(loaded.error);

      const attempt = await commitImportDraft(examiner, otherDraft, {
        fingerprint: 'b'.repeat(64),
        rows: loaded.draft.rows,
      });

      expect('error' in attempt).toBe(true);
      if (!('error' in attempt)) return;
      expect(attempt.error).toMatch(/does not match the document/i);
    }, 90_000);
  });

  /* =======================================================================
   * 5. The documents that cannot be imported
   * ===================================================================== */

  describe('5 · a document that cannot be parsed writes nothing', () => {
    let bankId = '';

    beforeAll(async () => {
      bankId = await makeBank('unparseable');
    }, 60_000);

    it('a scan ends `unparseable`, with the manual-entry message', async () => {
      const draftId = await uploadAndParse(bankId, { name: 'scan.pdf', bytes: scannedPdf() });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.draft.status).toBe('unparseable');
      expect(loaded.draft.rows).toEqual([]);
      expect(loaded.draft.committable).toBe(false);
      expect(loaded.draft.error).toMatch(/no text layer|scan/i);
      // The message names the way out.
      expect(loaded.draft.notes.issues[0]?.message).toMatch(/by hand|XLSX|original document/i);
    }, 90_000);

    it('prose ends `unparseable` too — "we found no questions"', async () => {
      const draftId = await uploadAndParse(bankId, { name: 'minutes.pdf', bytes: prosePdf() });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.draft.status).toBe('unparseable');
      expect(loaded.draft.error).toMatch(/nothing in it looks like a numbered question/i);
    }, 90_000);

    it('a renamed text file is refused at the upload', async () => {
      const created = await createImportDraft(examiner, {
        input: { bankId },
        file: { name: 'fake.pdf', bytes: notAPdf() },
      });

      expect('error' in created).toBe(true);
      if (!('error' in created)) return;
      expect(created.error).toMatch(/rejected/i);
    });

    it('an unparseable draft can never be committed', async () => {
      const draftId = await uploadAndParse(bankId, { name: 'scan2.pdf', bytes: scannedPdf() });

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);

      const attempt = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: [
          {
            ordinal: 1,
            sourceNumber: null,
            sourcePage: null,
            type: 'mcq_single',
            stem: 'A question the reviewer typed in anyway',
            options: ['a', 'b'],
            correct: 'A',
            marks: '',
            negative: '',
            tags: '',
            difficulty: '',
            externalRef: '',
            flags: [],
            confidence: 0,
            reviewed: true,
          },
        ],
      });

      expect('error' in attempt).toBe(true);
      if (!('error' in attempt)) return;
      expect(attempt.error).toMatch(/cannot be committed/i);
    }, 90_000);

    it('NOTHING reached the bank from any of it', async () => {
      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count ?? 0).toBe(0);
    });

    it('a cancelled draft stays as the record of an upload that happened', async () => {
      const draftId = await uploadAndParse(bankId, {
        name: 'physics.pdf',
        bytes: samplePdfQuestionPaper(),
      });

      const cancelled = await cancelImportDraft(examiner, draftId);
      expect('error' in cancelled).toBe(false);

      const loaded = await loadImportDraft(examiner, draftId);
      if ('error' in loaded) throw new Error(loaded.error);
      expect(loaded.draft.status).toBe('cancelled');

      const again = await commitImportDraft(examiner, draftId, {
        fingerprint: loaded.draft.fingerprint,
        rows: loaded.draft.rows,
      });
      expect('error' in again).toBe(true);
    }, 90_000);

    it('lists the drafts for the uploader', async () => {
      const listed = await listImportDrafts(examiner, { bankId });
      if ('error' in listed) throw new Error(listed.error);
      expect(listed.drafts.length).toBeGreaterThanOrEqual(3);
      expect(listed.drafts.every((draft) => draft.bankId === bankId)).toBe(true);
    });
  });

  /* =======================================================================
   * 6. The draft's own guards
   * ===================================================================== */

  describe('6 · a draft\'s identity cannot be moved', () => {
    it('refuses to re-point a draft at another bank or re-stamp its fingerprint', async () => {
      const bankId = await makeBank('guard-a');
      const elsewhere = await makeBank('guard-b');
      const draftId = await uploadAndParse(bankId, {
        name: 'physics.pdf',
        bytes: samplePdfQuestionPaper(),
      });

      // An examiner HAS an update grant — commit_import_draft needs one — so the
      // trigger is what stops this, not the grant.
      const moved = await examiner
        .from('import_drafts')
        .update({ bank_id: elsewhere })
        .eq('id', draftId);
      expect(moved.error).not.toBeNull();
      expect(moved.error?.message).toMatch(/identity cannot be changed/i);

      const restamped = await examiner
        .from('import_drafts')
        .update({ fingerprint: 'c'.repeat(64) })
        .eq('id', draftId);
      expect(restamped.error).not.toBeNull();
    }, 90_000);

    it('refuses to hand-wave a draft into "ready" or "committed"', async () => {
      const bankId = await makeBank('guard-c');
      const created = await createImportDraft(examiner, {
        input: { bankId },
        file: { name: 'physics.pdf', bytes: samplePdfQuestionPaper() },
      });
      if ('error' in created) throw new Error(created.error);

      // The parsing edges belong to the worker.
      const forced = await examiner
        .from('import_drafts')
        .update({ status: 'ready' })
        .eq('id', created.draftId);
      expect(forced.error).not.toBeNull();
      expect(forced.error?.message).toMatch(/only the import worker/i);

      // And a draft that was never reviewed cannot be declared committed.
      const published = await examiner
        .from('import_drafts')
        .update({ status: 'committed' })
        .eq('id', created.draftId);
      expect(published.error).not.toBeNull();
    }, 90_000);
  });
});
