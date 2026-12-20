import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { authorQuestion } from '@/lib/services/questions';
import { ensureAttempt, saveResponse, startAttempt, submitAttempt } from '@/lib/services/attempts';
import { gradeAttemptById } from '@/lib/services/grading';
import type { QuestionDefinitionInput } from '@/lib/contracts';

/**
 * Pass 15, end to end against local Supabase.
 *
 * The exit check this file exists to prove, in one sitting: a multi-blank
 * fill-in-the-blank question is AUTHORED with case and whitespace normalisation
 * and a regular-expression alternative, a candidate ANSWERS it, and the server
 * AUTO-GRADES it with the right per-blank partial credit.
 *
 * Alongside that, the two claims that would be defects in a real exam:
 *
 *   * the accepted answers go to `answer_key_jsonb` and **never reach the
 *     candidate** — not through `get_attempt_questions()`, not through the
 *     table; and
 *   * an unanswered item scores 0 and is never penalised, which is the rule
 *     every auto-marked type in this engine follows.
 */

const RUN = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Three gaps, each exercising a different part of the matcher:
 *
 *   B1  plain, case-insensitive, two accepted spellings
 *   B2  CASE-SENSITIVE — a chemical symbol, where "co" is not "Co"
 *   B3  a regular-expression alternative, and double weight
 */
const QUESTION: QuestionDefinitionInput = {
  type: 'fill_in_blank',
  stemRich:
    'Water is [[1]]. The symbol for cobalt is [[2]]. A four-digit year such as [[3]] is written in full.',
  payload: {
    blanks: [
      {
        id: 'B1',
        label: 'the common name',
        weight: 1,
        normalization: { trim: true, caseSensitive: false, collapseSpaces: true },
      },
      {
        id: 'B2',
        label: 'the chemical symbol',
        weight: 1,
        normalization: { trim: true, caseSensitive: true, collapseSpaces: true },
      },
      {
        id: 'B3',
        label: 'any four-digit year',
        weight: 2,
        normalization: { trim: true, caseSensitive: false, collapseSpaces: true },
      },
    ],
  },
  answerKey: {
    blanks: [
      { id: 'B1', accepted: ['water', 'H2O'] },
      { id: 'B2', accepted: ['Co'] },
      { id: 'B3', accepted: [], pattern: '[0-9]{4}' },
    ],
  },
  defaultMarks: 8,
  negativeMarks: 2,
};

const describeDb = hasLocalSupabase ? describe : describe.skip;

describeDb('Pass 15 · fill in the blank, end to end', () => {
  let examiner: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  const service = serviceClient();

  let examinerId: string;
  let orgId: string;
  const banks: string[] = [];
  const fixtures: DeliveryFixture[] = [];

  beforeAll(async () => {
    examiner = await signInAs('examiner');
    student = await signInAs('student');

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
    for (const fixture of fixtures) await fixture.cleanup();
    for (const bankId of banks) {
      const { error } = await service.from('question_banks').delete().eq('id', bankId);
      if (error && !/violates foreign key/i.test(error.message)) {
        console.error('[pass15] bank cleanup failed', error.message);
      }
    }
    await signOutLocal(examiner);
    await signOutLocal(student);
  });

  async function freshBank(label: string): Promise<string> {
    const { data, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: orgId,
        name: `pass15 ${label} ${RUN}`,
        owner_id: examinerId,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`bank: ${error.message}`);
    banks.push(data.id);
    return data.id;
  }

  /* -------------------------------------------------------------------------
   * 1. Authoring
   * ---------------------------------------------------------------------- */

  describe('authoring', () => {
    it('stores a three-gap question, and the accepted answers are unreadable', async () => {
      const bankId = await freshBank('authoring');

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: QUESTION,
          meta: { tags: [], difficulty: null, section: null, externalRef: `fib-author-${RUN}` },
        },
      });
      expect('error' in authored, JSON.stringify(authored)).toBe(false);

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();
      const versionId = question!.current_version_id!;

      // The PAYLOAD is readable and carries the gaps and their rules.
      const { data: version, error } = await examiner
        .from('question_versions')
        .select('type, stem_rich, payload_jsonb')
        .eq('id', versionId)
        .single();
      expect(error).toBeNull();
      expect(version!.type).toBe('fill_in_blank');
      expect(version!.stem_rich).toContain('[[2]]');
      const payload = version!.payload_jsonb as { blanks: Array<{ id: string }> };
      expect(payload.blanks.map((blank) => blank.id)).toEqual(['B1', 'B2', 'B3']);

      /**
       * The ANSWER KEY is not. Pass 1's protection is a missing GRANT, not a
       * careful query: `authenticated` has INSERT but no SELECT on
       * `answer_key_jsonb`, so asking for it is refused by Postgres — for the
       * examiner who wrote it, as for anyone else.
       */
      const refused = await examiner
        .from('question_versions')
        .select('answer_key_jsonb')
        .eq('id', versionId);
      expect(refused.error, 'answer_key_jsonb must not be selectable').not.toBeNull();
    });

    it('refuses a stem whose markers do not match its gaps', async () => {
      const bankId = await freshBank('bad-markers');
      const outcome = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...QUESTION,
            // Only [[1]] — the other two gaps can never be answered.
            stemRich: 'Water is [[1]].',
          },
          meta: { tags: [], difficulty: null, section: null, externalRef: `fib-bad-${RUN}` },
        },
      });
      expect('error' in outcome).toBe(true);
    });

    it('refuses a regular expression that could take forever to match', async () => {
      const bankId = await freshBank('bad-pattern');
      const outcome = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...QUESTION,
            answerKey: {
              blanks: [
                { id: 'B1', accepted: ['water'] },
                { id: 'B2', accepted: ['Co'] },
                { id: 'B3', accepted: ['1999'], pattern: '(a+)+' },
              ],
            },
          },
          meta: { tags: [], difficulty: null, section: null, externalRef: `fib-redos-${RUN}` },
        },
      });
      expect('error' in outcome).toBe(true);
    });
  });

  /* -------------------------------------------------------------------------
   * 2. A candidate sits it
   * ---------------------------------------------------------------------- */

  describe('a candidate answers and the server marks it', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;
    let blankItemId: string;

    beforeAll(async () => {
      const bankId = await freshBank('sitting');

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: QUESTION,
          meta: { tags: [], difficulty: null, section: null, externalRef: `fib-sit-${RUN}` },
        },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();

      /*
        `partial` credit, because the whole point of this item is the fraction
        of gaps a candidate got right. One auto item from the sample bank rides
        along so the total is a sum rather than a single number.
      */
      fixture = await buildDeliveryFixture({
        label: 'pass15',
        questionCount: 1,
        partialCredit: 'partial',
        releasePolicy: 'immediate',
        extraVersionIds: [question!.current_version_id!],
      });
      fixtures.push(fixture);

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);

      const { data: items } = await service
        .from('attempt_items')
        .select('id, question_versions!inner(type)')
        .eq('attempt_id', attemptId);

      blankItemId = (items ?? []).find(
        (item) => (item.question_versions as unknown as { type: string }).type === 'fill_in_blank',
      )!.id;
    }, 180_000);

    it('serves the gaps to the candidate and NOT the accepted answers', async () => {
      const { data } = await student.rpc('get_attempt_questions', { p_attempt_id: attemptId });
      const serialised = JSON.stringify(data);

      // What the candidate must see.
      expect(serialised).toContain('[[1]]');
      expect(serialised).toContain('the chemical symbol');
      expect(serialised).toContain('caseSensitive');

      /*
        What they must never see. Each of these could only have come from the
        answer key: "H2O" is an accepted spelling the stem never uses, and the
        pattern is the key's own regular expression.
      */
      for (const secret of ['H2O', '"Co"', '[0-9]{4}', 'accepted', 'pattern']) {
        expect(serialised, `the candidate payload leaked ${secret}`).not.toContain(secret);
      }
    });

    it('accepts a partly-correct answer and marks it per gap', async () => {
      /*
        B1 right through case-insensitivity and collapsed spaces  (weight 1)
        B2 WRONG — "co" is not "Co" on a case-sensitive gap        (weight 1)
        B3 right through the regular expression                    (weight 2)

        credit = (1 + 2) / 4 = 0.75 of 8 marks = 6
      */
      const saved = await saveResponse(student, {
        attemptId,
        attemptItemId: blankItemId,
        input: {
          value: { blanks: { B1: '  WaTeR  ', B2: 'co', B3: '1947' } },
          seq: 1,
          idempotencyKey: `fib-${RUN}-1`,
        },
      });
      expect('error' in saved, JSON.stringify(saved)).toBe(false);

      const submitted = await submitAttempt(student, attemptId);
      expect('error' in submitted, JSON.stringify(submitted)).toBe(false);

      const graded = await gradeAttemptById(service, attemptId);
      expect('error' in graded, JSON.stringify(graded)).toBe(false);

      const { data: grade } = await service
        .from('grades')
        .select('score, max_marks')
        .eq('attempt_id', attemptId)
        .eq('attempt_item_id', blankItemId)
        .single();

      expect(Number(grade!.max_marks)).toBe(8);
      expect(Number(grade!.score)).toBe(6);
    });
  });

  /* -------------------------------------------------------------------------
   * 3. An unanswered item is never penalised
   * ---------------------------------------------------------------------- */

  describe('an untouched gap', () => {
    it('scores 0 rather than the negative marks the item carries', async () => {
      const bankId = await freshBank('unanswered');

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: QUESTION,
          meta: { tags: [], difficulty: null, section: null, externalRef: `fib-blank-${RUN}` },
        },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();

      const fixture = await buildDeliveryFixture({
        label: 'pass15-blank',
        questionCount: 1,
        // All-or-nothing, which is the policy that WOULD penalise if the
        // "unanswered is never penalised" rule were not honoured first.
        partialCredit: 'none',
        releasePolicy: 'immediate',
        extraVersionIds: [question!.current_version_id!],
      });
      fixtures.push(fixture);

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);

      const started = await startAttempt(student, ensured.attemptId);
      if ('error' in started) throw new Error(started.error);

      const { data: items } = await service
        .from('attempt_items')
        .select('id, question_versions!inner(type)')
        .eq('attempt_id', ensured.attemptId);
      const itemId = (items ?? []).find(
        (item) => (item.question_versions as unknown as { type: string }).type === 'fill_in_blank',
      )!.id;

      // Typed into, then cleared — the gesture a candidate actually makes.
      const saved = await saveResponse(student, {
        attemptId: ensured.attemptId,
        attemptItemId: itemId,
        input: {
          value: { blanks: { B1: '', B2: '   ', B3: '' } },
          seq: 1,
          idempotencyKey: `fib-blank-${RUN}-1`,
        },
      });
      expect('error' in saved, JSON.stringify(saved)).toBe(false);

      const submitted = await submitAttempt(student, ensured.attemptId);
      expect('error' in submitted, JSON.stringify(submitted)).toBe(false);
      const graded = await gradeAttemptById(service, ensured.attemptId);
      expect('error' in graded, JSON.stringify(graded)).toBe(false);

      const { data: grade } = await service
        .from('grades')
        .select('score')
        .eq('attempt_id', ensured.attemptId)
        .eq('attempt_item_id', itemId)
        .single();

      expect(Number(grade!.score)).toBe(0);
    }, 180_000);
  });
});
