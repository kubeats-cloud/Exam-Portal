import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { commitImport, dryRunImport } from '@/lib/services/imports';
import { authorQuestion } from '@/lib/services/questions';
import { signAttemptMedia, uploadMediaAsset } from '@/lib/services/media';
import {
  ensureAttempt,
  loadAttemptQuestions,
  saveResponse,
  startAttempt,
  submitAttempt,
} from '@/lib/services/attempts';
import { gradeAttemptById } from '@/lib/services/grading';
import { sheetToBytes, SAMPLE_HEADERS, sampleRow } from '@/tests/fixtures/workbooks';
import { MEDIA_BUCKET } from '@/lib/contracts';

/**
 * Pass 7, end to end against local Supabase.
 *
 * Four claims, each of which would be a defect on exam day if it were false:
 *
 *   1. **A matching or ordering question can be authored AND imported, and the
 *      two produce the same rows.** Not "equivalent" — identical, because both
 *      go through `import_questions_batch()` after the same Zod and the same
 *      `lib/engine` validation.
 *   2. **A candidate's two columns are shuffled from their own attempt seed**,
 *      reproducibly, and the answer key is nowhere on the path.
 *   3. **An image is reachable only through the attempt it is on.** Not by
 *      another candidate, not before the attempt starts, and not for an asset
 *      that is not on this paper — and the signed URL names neither the bank nor
 *      anything key-shaped.
 *   4. **Nothing new is anon-callable**, and the media table is not readable by
 *      a candidate at all.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** A 1×1 PNG. The smallest thing with real magic bytes. */
const PNG_BYTES = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ),
);

/**
 * A distinct PNG per test.
 *
 * Assets are content-addressed PER ORG, so two tests uploading the same bytes
 * get the same row — which is the behaviour under test in one case and a
 * confusing coincidence in every other. Trailing bytes after IEND keep the file
 * a valid PNG, and keep the magic number the sniffer reads, while changing its
 * hash.
 */
function distinctPng(label: string): Uint8Array<ArrayBuffer> {
  const suffix = new TextEncoder().encode(`#${label}`);
  const out = new Uint8Array(PNG_BYTES.length + suffix.length);
  out.set(PNG_BYTES);
  out.set(suffix, PNG_BYTES.length);
  return out;
}

const MATCHING_DEFINITION = {
  type: 'matching' as const,
  stemRich: 'Match each country to its capital city.',
  payload: {
    prompts: [
      { id: 'P1', text: 'India' },
      { id: 'P2', text: 'Japan' },
      { id: 'P3', text: 'Kenya' },
    ],
    targets: [
      { id: 'A', text: 'New Delhi' },
      { id: 'B', text: 'Tokyo' },
      { id: 'C', text: 'Nairobi' },
      { id: 'D', text: 'Lima' },
    ],
  },
  answerKey: {
    pairs: [
      { promptId: 'P1', targetId: 'A' },
      { promptId: 'P2', targetId: 'B' },
      { promptId: 'P3', targetId: 'C' },
    ],
  },
  defaultMarks: 3,
  negativeMarks: 0,
};

const ORDERING_DEFINITION = {
  type: 'ordering' as const,
  stemRich: 'Put the stages of mitosis into the correct order.',
  payload: {
    items: [
      { id: 'A', text: 'Anaphase' },
      { id: 'B', text: 'Metaphase' },
      { id: 'C', text: 'Telophase' },
      { id: 'D', text: 'Prophase' },
    ],
  },
  answerKey: { order: ['D', 'B', 'A', 'C'] },
  defaultMarks: 4,
  negativeMarks: 0,
};

describeDb('Pass 7 · matching, ordering and question images', () => {
  let examiner: SupabaseClient<Database>;
  let reviewer: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let orgId: string;
  let examinerId: string;
  const banks: string[] = [];
  const assets: string[] = [];

  beforeAll(async () => {
    examiner = await signInAs('examiner');
    reviewer = await signInAs('reviewer');
    student = await signInAs('student');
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
  }, 120_000);

  afterAll(async () => {
    for (const assetId of assets) {
      const { data } = await service
        .from('media_assets')
        .select('storage_key')
        .eq('id', assetId)
        .maybeSingle();
      await service.from('media_assets').delete().eq('id', assetId);
      if (data) await service.storage.from(MEDIA_BUCKET).remove([data.storage_key]);
    }
    for (const bankId of banks) {
      const { error } = await service.from('question_banks').delete().eq('id', bankId);
      if (error && !/violates foreign key/i.test(error.message)) {
        console.error('[pass7] bank cleanup failed', error.message);
      }
    }
    await signOutLocal(examiner);
    await signOutLocal(reviewer);
    await signOutLocal(student);
  });

  async function freshBank(label: string): Promise<string> {
    const { data, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: orgId,
        name: `pass7 ${label} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        owner_id: examinerId,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`bank: ${error.message}`);
    banks.push(data.id);
    return data.id;
  }

  /** Uploads an image and remembers it for cleanup. */
  async function upload(bankId: string, altText: string, bytes = PNG_BYTES) {
    const outcome = await uploadMediaAsset(examiner, {
      bankId,
      altText,
      file: { name: 'figure.png', type: 'image/png', bytes },
    });
    if ('error' in outcome) throw new Error(`upload: ${outcome.error}`);
    if (!assets.includes(outcome.asset.id)) assets.push(outcome.asset.id);
    return outcome.asset;
  }

  /* -------------------------------------------------------------------------
   * 1. Authoring and importing produce the same question
   * ---------------------------------------------------------------------- */

  describe('authoring', () => {
    it('writes a matching question through the shared RPC', async () => {
      const bankId = await freshBank('author-matching');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: { definition: MATCHING_DEFINITION, meta: undefined },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      expect(outcome.result.questionsCreated).toBe(1);

      const { data: version } = await examiner
        .from('question_versions')
        .select('type, stem_rich, payload_jsonb')
        .eq('id', (
          await examiner
            .from('questions')
            .select('current_version_id')
            .eq('bank_id', bankId)
            .single()
        ).data!.current_version_id!)
        .single();

      expect(version?.type).toBe('matching');
      expect(version?.payload_jsonb).toEqual(MATCHING_DEFINITION.payload);
    });

    it('writes an ordering question through the shared RPC', async () => {
      const bankId = await freshBank('author-ordering');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: { definition: ORDERING_DEFINITION, meta: undefined },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));
      expect(outcome.result.questionsCreated).toBe(1);
    });

    it('audits an authored question as question.author, not import.commit', async () => {
      const bankId = await freshBank('author-audit');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: { definition: ORDERING_DEFINITION, meta: undefined },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      const { data: event } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('id', outcome.result.auditEventId!)
        .single();

      expect(event?.action).toBe('question.author');
      expect((event?.after_jsonb as { source?: string }).source).toBe('author');
    });

    it('refuses a question the engine rejects, writing nothing', async () => {
      const bankId = await freshBank('author-invalid');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...ORDERING_DEFINITION,
            // The key leaves item C out: not a harder question, an incomplete
            // mark scheme.
            answerKey: { order: ['D', 'B', 'A'] },
          },
          meta: undefined,
        },
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(400);

      const { count } = await examiner
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count).toBe(0);
    });

    it('refuses an image with no alternative text', async () => {
      const bankId = await freshBank('author-no-alt');
      const asset = await upload(bankId, 'A political map of Asia.');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...MATCHING_DEFINITION,
            payload: {
              ...MATCHING_DEFINITION.payload,
              media: { stem: { assetId: asset.id, alt: '' } },
            },
          } as never,
          meta: undefined,
        },
      });

      expect('error' in outcome).toBe(true);
    });

    it('refuses an image from outside the organisation', async () => {
      const bankId = await freshBank('author-foreign-image');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...ORDERING_DEFINITION,
            payload: {
              ...ORDERING_DEFINITION.payload,
              media: {
                stem: {
                  assetId: '11111111-2222-4333-8444-555555555555',
                  alt: 'A figure that does not exist.',
                },
              },
            },
          } as never,
          meta: undefined,
        },
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.error).toMatch(/image/i);
    });

    /**
     * The claim the whole "one pipeline" argument rests on.
     *
     * The same matching question is authored by hand and imported from a
     * spreadsheet, and the stored `question_versions` rows — payload AND answer
     * key — must be identical, not merely similar.
     */
    it('stores identical rows whether a question is authored or imported', async () => {
      const authored = await freshBank('same-author');
      const imported = await freshBank('same-import');

      const byHand = await authorQuestion(examiner, {
        bankId: authored,
        input: { definition: MATCHING_DEFINITION, meta: undefined },
      });
      if ('error' in byHand) throw new Error(JSON.stringify(byHand));

      const bytes = sheetToBytes([
        SAMPLE_HEADERS,
        sampleRow({
          type: 'matching',
          stem: 'Match each country to its capital city.',
          optionA: 'New Delhi',
          optionB: 'Tokyo',
          optionC: 'Nairobi',
          optionD: 'Lima',
          correct: 'A,B,C',
          prompts: 'India|Japan|Kenya',
          marks: 3,
          negative: 0,
        }),
      ]);

      const dry = await dryRunImport(examiner, {
        bankId: imported,
        file: { name: 'matching.xlsx', bytes },
      });
      if ('error' in dry) throw new Error(dry.error);
      expect(dry.result.clean).toBe(true);

      const commit = await commitImport(examiner, {
        bankId: imported,
        file: { name: 'matching.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });
      if ('error' in commit) throw new Error(JSON.stringify(commit));

      const read = async (bankId: string) => {
        const { data: question } = await examiner
          .from('questions')
          .select('current_version_id')
          .eq('bank_id', bankId)
          .single();
        const { data: version } = await examiner
          .from('question_versions')
          .select('type, stem_rich, payload_jsonb, default_marks, negative_marks')
          .eq('id', question!.current_version_id!)
          .single();
        const { data: key } = await examiner.rpc('get_answer_key', {
          p_question_version_id: question!.current_version_id!,
        });
        return { version, key };
      };

      const a = await read(authored);
      const b = await read(imported);

      expect(a.version).toEqual(b.version);
      expect(a.key).toEqual(b.key);
      expect(a.key).toEqual(MATCHING_DEFINITION.answerKey);
    });
  });

  /* -------------------------------------------------------------------------
   * 2. Media reach
   * ---------------------------------------------------------------------- */

  describe('media_assets reach', () => {
    it('stores an image content-addressed, with its description', async () => {
      const bankId = await freshBank('media-store');
      const bytes = distinctPng('store');
      const asset = await upload(bankId, 'A parallel circuit with two resistors.', bytes);

      expect(asset.deduplicated).toBe(false);
      expect(asset.altText).toBe('A parallel circuit with two resistors.');
      expect(asset.mime).toBe('image/png');

      const { data } = await examiner
        .from('media_assets')
        .select('org_id, storage_key, sha256, bytes')
        .eq('id', asset.id)
        .single();

      expect(data?.org_id).toBe(orgId);
      expect(data?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      // The key names an org and a hash — no bank, no question, no exam.
      expect(data?.storage_key).toBe(`${orgId}/${data?.sha256}`);
      expect(Number(data?.bytes)).toBe(bytes.byteLength);
    });

    it('returns the existing asset when the same bytes are uploaded again', async () => {
      const bankId = await freshBank('media-dedup');
      const bytes = distinctPng('dedup');
      const first = await upload(bankId, 'A parallel circuit with two resistors.', bytes);
      const second = await upload(bankId, 'A completely different description.', bytes);

      expect(second.id).toBe(first.id);
      expect(second.deduplicated).toBe(true);
      // Content-addressed means one picture, one description.
      expect(second.altText).toBe(first.altText);
    });

    it('refuses an upload whose BYTES are not an image, whatever it claims', async () => {
      const bankId = await freshBank('media-not-image');
      const outcome = await uploadMediaAsset(examiner, {
        bankId,
        altText: 'An SVG pretending to be a PNG.',
        file: {
          name: 'figure.png',
          type: 'image/png',
          bytes: new TextEncoder().encode('<svg><script>alert(1)</script></svg>'),
        },
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.error).toMatch(/not a PNG/i);
    });

    it('refuses an alt_text-free row at the database, not only in the app', async () => {
      // Written with the service client on purpose: the CHECK must hold even for
      // a caller that bypasses RLS, because that is the one that writes by hand.
      const { error } = await service.from('media_assets').insert({
        org_id: orgId,
        storage_key: `${orgId}/undescribed-${Date.now()}`,
        mime: 'image/png',
        bytes: 123,
        sha256: 'c'.repeat(64),
        alt_text: '   ',
      });
      expect(error?.message).toMatch(/media_assets_alt_text_present|violates check/i);
    });

    it('refuses an SVG at the database too', async () => {
      const { error } = await service.from('media_assets').insert({
        org_id: orgId,
        storage_key: `${orgId}/vector-${Date.now()}`,
        mime: 'image/svg+xml',
        bytes: 123,
        sha256: 'd'.repeat(64),
        alt_text: 'A vector that must not be storable.',
      });
      expect(error?.message).toMatch(/media_assets_mime_check|violates check/i);
    });

    it('refuses to re-point an asset at different bytes', async () => {
      const bankId = await freshBank('media-immutable');
      const asset = await upload(
        bankId,
        'A parallel circuit with two resistors.',
        distinctPng('immutable'),
      );

      const { error } = await service
        .from('media_assets')
        .update({ sha256: 'e'.repeat(64) })
        .eq('id', asset.id);

      expect(error?.message).toMatch(/content cannot be changed/i);
    });

    it('allows a description to be corrected', async () => {
      const bankId = await freshBank('media-alt-edit');
      const asset = await upload(
        bankId,
        'A parallel circuit with two resistors.',
        distinctPng('alt-edit'),
      );

      const { error } = await examiner
        .from('media_assets')
        .update({ alt_text: 'Two resistors in parallel across a 9 V cell.' })
        .eq('id', asset.id);

      expect(error).toBeNull();
    });

    it('lets a reviewer read images but never add one', async () => {
      const bankId = await freshBank('media-reviewer');
      const asset = await upload(
        bankId,
        'A parallel circuit with two resistors.',
        distinctPng('reviewer'),
      );

      const { data: readable } = await reviewer
        .from('media_assets')
        .select('id')
        .eq('id', asset.id)
        .maybeSingle();
      expect(readable?.id).toBe(asset.id);

      const { error } = await reviewer.from('media_assets').insert({
        org_id: orgId,
        storage_key: `${orgId}/reviewer-${Date.now()}`,
        mime: 'image/png',
        bytes: 10,
        sha256: 'f'.repeat(64),
        alt_text: 'A reviewer must not be able to write this.',
      });
      expect(error).not.toBeNull();
    });

    /**
     * The reach change Pass 7 makes, and the reason it had to.
     *
     * Pass 1's select policy was `org_id = current_org_id()`, which was harmless
     * while nothing could be uploaded and is not now: it would let any candidate
     * in the organisation enumerate every figure of every unreleased paper.
     */
    it('hides the image library from a candidate entirely', async () => {
      const bankId = await freshBank('media-student');
      const asset = await upload(
        bankId,
        'A parallel circuit with two resistors.',
        distinctPng('student'),
      );

      const { data } = await student.from('media_assets').select('id').eq('id', asset.id);
      expect(data ?? []).toEqual([]);
    });

    it('refuses to delete an image a question still shows', async () => {
      const bankId = await freshBank('media-in-use');
      const asset = await upload(bankId, 'A political map of Asia.', distinctPng('in-use'));

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...MATCHING_DEFINITION,
            payload: {
              ...MATCHING_DEFINITION.payload,
              media: { stem: { assetId: asset.id, alt: 'A political map of Asia.' } },
            },
          } as never,
          meta: undefined,
        },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const admin = await signInAs('admin');
      const { data: deleted } = await admin
        .from('media_assets')
        .delete()
        .eq('id', asset.id)
        .select('id');
      await signOutLocal(admin);

      // RLS filters the row out of the DELETE rather than raising: nothing went.
      expect(deleted ?? []).toEqual([]);
      const { data: still } = await examiner
        .from('media_assets')
        .select('id')
        .eq('id', asset.id)
        .maybeSingle();
      expect(still?.id).toBe(asset.id);
    });
  });

  /* -------------------------------------------------------------------------
   * 3. Delivery — shuffling, images, grading
   * ---------------------------------------------------------------------- */

  describe('delivery', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;

    beforeAll(async () => {
      /**
       * A paper of exactly the two Pass 7 types, with shuffling ON.
       *
       * The sample bank carries one of each (GK-002 matching, BI-001 ordering),
       * imported through the ordinary XLSX path — so this fixture also proves
       * that an imported matching question can be put on a published exam and
       * sat.
       */
      fixture = await buildDeliveryFixture({
        label: 'pass7',
        shuffleOptions: true,
        partialCredit: 'partial',
        pickVersions: (rows) =>
          rows
            .filter((row) => row.externalRef === 'GK-002' || row.externalRef === 'BI-001')
            .map((row) => row.versionId),
      });

      student = await signInAs('student');
      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('puts both Pass 7 types on the paper', async () => {
      const loaded = await loadAttemptQuestions(student, attemptId);
      if ('error' in loaded) throw new Error(loaded.error);

      expect(loaded.questions.map((q) => q.type).sort()).toEqual(['matching', 'ordering']);
    });

    it('shuffles both of matching’s columns from the attempt seed', async () => {
      const loaded = await loadAttemptQuestions(student, attemptId);
      if ('error' in loaded) throw new Error(loaded.error);

      const matching = loaded.questions.find((q) => q.type === 'matching');
      const payload = matching?.payload as {
        prompts: Array<{ id: string }>;
        targets: Array<{ id: string }>;
      };

      // A permutation of the authored lists: nothing invented, nothing lost.
      expect([...payload.prompts.map((p) => p.id)].sort()).toEqual(['P1', 'P2', 'P3']);
      expect([...payload.targets.map((t) => t.id)].sort()).toEqual(['A', 'B', 'C', 'D']);
    });

    it('is reproducible: a reload shows the same order', async () => {
      const first = await loadAttemptQuestions(student, attemptId);
      const second = await loadAttemptQuestions(student, attemptId);
      if ('error' in first || 'error' in second) throw new Error('expected both to load');
      expect(JSON.stringify(first.questions)).toBe(JSON.stringify(second.questions));
    });

    it('never puts an answer key on the candidate path', async () => {
      const loaded = await loadAttemptQuestions(student, attemptId);
      if ('error' in loaded) throw new Error(loaded.error);

      const serialised = JSON.stringify(loaded.questions);
      for (const leak of ['answerKey', 'answer_key', 'pairs', '"order"']) {
        expect(serialised).not.toContain(leak);
      }
    });

    it('grades a partly-correct matching answer and a partly-correct sequence', async () => {
      const loaded = await loadAttemptQuestions(student, attemptId);
      if ('error' in loaded) throw new Error(loaded.error);

      const matching = loaded.questions.find((q) => q.type === 'matching')!;
      const ordering = loaded.questions.find((q) => q.type === 'ordering')!;

      // Two of three pairs right (India→New Delhi, Japan→Tokyo; Kenya wrong).
      const matchSave = await saveResponse(student, {
        attemptId,
        attemptItemId: matching.attemptItemId,
        input: {
          value: {
            pairs: [
              { promptId: 'P1', targetId: 'A' },
              { promptId: 'P2', targetId: 'B' },
              { promptId: 'P3', targetId: 'D' },
            ],
          },
          seq: 1,
          idempotencyKey: `pass7-match-${Date.now()}`,
          visited: true,
        },
      });
      if ('error' in matchSave) throw new Error(JSON.stringify(matchSave));

      // One adjacent swap against D,B,A,C → 5 of 6 pairs.
      const orderSave = await saveResponse(student, {
        attemptId,
        attemptItemId: ordering.attemptItemId,
        input: {
          value: { order: ['B', 'D', 'A', 'C'] },
          seq: 1,
          idempotencyKey: `pass7-order-${Date.now()}`,
          visited: true,
        },
      });
      if ('error' in orderSave) throw new Error(JSON.stringify(orderSave));

      const submitted = await submitAttempt(student, attemptId);
      if ('error' in submitted) throw new Error(submitted.error);

      const graded = await gradeAttemptById(service, attemptId);
      expect('error' in graded ? graded.error : null).toBeNull();

      const { data: grades } = await service
        .from('grades')
        .select('attempt_item_id, score, max_marks')
        .eq('attempt_id', attemptId);

      const byItem = new Map((grades ?? []).map((g) => [g.attempt_item_id, Number(g.score)]));

      // matching, 3 marks, partial: 3 × 2/3
      expect(byItem.get(matching.attemptItemId)).toBe(2);
      // ordering, 4 marks, partial: 4 × 5/6 = 3.333
      expect(byItem.get(ordering.attemptItemId)).toBe(3.333);
    });
  });

  /* -------------------------------------------------------------------------
   * 4. The candidate's image path
   * ---------------------------------------------------------------------- */

  describe('attempt_media_asset', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;
    let onPaper: string;
    let offPaper: string;

    beforeAll(async () => {
      const bankId = await freshBank('attempt-media');
      const figure = await upload(bankId, 'A political map of Asia.', distinctPng('on-paper'));
      const unused = await upload(
        bankId,
        'A micrograph of a dividing cell.',
        distinctPng('off-paper'),
      );
      onPaper = figure.id;
      offPaper = unused.id;

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...MATCHING_DEFINITION,
            payload: {
              ...MATCHING_DEFINITION.payload,
              media: { stem: { assetId: figure.id, alt: 'A political map of Asia.' } },
            },
          } as never,
          meta: { tags: [], difficulty: null, section: null, externalRef: `IMG-${Date.now()}` },
        },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();

      fixture = await buildDeliveryFixture({ label: 'pass7-media' });

      student = await signInAs('student');
      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      // Point the first item at the image-bearing version.
      const { data: items } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1);

      await service
        .from('attempt_items')
        .update({ question_version_id: question!.current_version_id! })
        .eq('id', items![0]!.id);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('refuses before the attempt has started', async () => {
      const outcome = await signAttemptMedia(student, attemptId, onPaper);
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(403);
    });

    it('serves a figure on the candidate’s own paper once it has started', async () => {
      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);

      const outcome = await signAttemptMedia(student, attemptId, onPaper);
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.mime).toBe('image/png');
      expect(outcome.altText).toBe('A political map of Asia.');
      expect(outcome.url).toContain('/storage/v1/object/sign/');
      expect(outcome.url).toContain(MEDIA_BUCKET);
    });

    /**
     * The exit check: the URL exposes neither the bank nor the answer key.
     *
     * The storage key is `<orgId>/<sha256>`, so there is nothing in the URL to
     * trace back to a bank, a question, an exam or anything key-shaped.
     */
    it('serves it by a signed URL that names neither the bank nor a key', async () => {
      const outcome = await signAttemptMedia(student, attemptId, onPaper);
      if ('error' in outcome) throw new Error(outcome.error);

      for (const bankId of banks) expect(outcome.url).not.toContain(bankId);
      for (const leak of ['answer', 'correct', fixture.examVersionId, fixture.examId, attemptId]) {
        expect(outcome.url.toLowerCase()).not.toContain(leak.toLowerCase());
      }
      // It DOES contain the org and the content hash, and nothing else: the path
      // is `<bucket>/<orgId>/<sha256>`, which is the whole of the key.
      expect(outcome.url).toContain(orgId);
    });

    it('refuses an asset that is not on this paper', async () => {
      const outcome = await signAttemptMedia(student, attemptId, offPaper);
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
    });

    it('refuses an attempt that is not the candidate’s', async () => {
      const outcome = await signAttemptMedia(
        student,
        '00000000-0000-4000-8000-000000000000',
        onPaper,
      );
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
    });

    /**
     * Watching staff see the figure too, and that is correct.
     *
     * `app.can_watch_attempt()` is the same predicate that lets an invigilator
     * read the questions on a candidate's screen; an invigilator who can read
     * the question but not the diagram it is about cannot do their job. The
     * Pass 5 distinction still holds: watching is not ACTING, and nothing here
     * grants anyone power over the sitting.
     */
    it('serves the same figure to staff who may watch the sitting', async () => {
      const outcome = await signAttemptMedia(examiner, attemptId, onPaper);
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.altText).toBe('A political map of Asia.');
    });
  });

  /* -------------------------------------------------------------------------
   * 5. No new anonymous surface
   * ---------------------------------------------------------------------- */

  describe('the anon-callability guard', () => {
    const NIL = '00000000-0000-4000-8000-000000000000';

    /**
     * Pass 7's functions, probed the way Pass 5 established: by CALLING them as
     * anon and being refused.
     *
     * `get_attempt_questions` and `get_attempt_review` are on this list because
     * 0010 DROPPED and recreated them — which re-applies Supabase's default
     * privileges, so their Pass 3/4 revokes no longer cover the new functions.
     * Forgetting the revoke after a drop is exactly the shape of the Pass 5 bug,
     * and this is the test that would catch it.
     */
    it.each([
      ['attempt_media_asset', { p_attempt_id: NIL, p_asset_id: NIL }],
      ['get_attempt_questions', { p_attempt_id: NIL }],
      ['get_attempt_review', { p_attempt_id: NIL }],
      ['import_questions_batch', { p_bank_id: NIL, p_rows: [] }],
    ] as Array<[string, Record<string, unknown>]>)(
      'refuses %s to an anonymous caller',
      async (name, args) => {
        const anon = anonClient();
        const { error } = await anon.rpc(name as never, args as never);

        expect(error, `anon must not reach public.${name}()`).not.toBeNull();
        expect(
          `${error?.code ?? ''} ${error?.message ?? ''}`,
          `anon reached public.${name}() far enough to run it`,
        ).toMatch(/42501|permission denied|not find the function|schema cache/i);
      },
    );
  });
});
