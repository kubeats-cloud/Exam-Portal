import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { AuthorQuestionInput } from '@/lib/contracts';
import { isOk, validateDefinition } from '@/lib/engine';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Authoring one question by hand (Pass 7).
 *
 * ## The third source, joined at the same place
 *
 * Pass 6 established that both import paths must share one pipeline by CALLING
 * THE SAME FUNCTION, and that a new source is added the same way rather than by
 * growing a second mapper. This is that third source.
 *
 * It does not go through `mapCellRows()`, and the distinction matters. That
 * pipeline's job is to turn CELLS into a definition: resolve a header to a
 * field, read "B,D" as two option ids, decide that `9.8` in a `correct` column
 * is a number. An authoring form has no cells — it already holds a structured
 * definition, and pushing it through a spreadsheet round-trip would mean
 * serialising a matching pairing into a text cell in order to parse it straight
 * back out, with a new class of bug for every character a prompt might contain.
 *
 * What it DOES share is everything after that point, which is where the
 * guarantees live:
 *
 *     Zod `QuestionDefinitionInput`   shape
 *   → `lib/engine` validateDefinition  semantics
 *   → `public.import_questions_batch()`  the one writer, in one transaction,
 *                                        under RLS, with its audit row inside it
 *
 * So a matching question typed into the form and the same question imported from
 * a spreadsheet produce identical `question_versions` rows, written by identical
 * SQL, authorised by identical policies.
 */
export interface AuthoredQuestion {
  bankId: string;
  questionsCreated: number;
  versionsCreated: number;
  auditEventId: number | null;
}

export async function authorQuestion(
  supabase: Client,
  params: { bankId: string; input: AuthorQuestionInput },
): Promise<{ result: AuthoredQuestion } | Fail> {
  const { definition, meta } = params.input;

  /**
   * Layer 3, after the route's Zod (layer 2).
   *
   * The engine owns the semantics no schema can express: is every prompt
   * answered exactly once, is the correct order a permutation of the items, does
   * every image carry alternative text, is a relative tolerance around zero
   * sane. The import runs this; so must this path, or "one definition of a valid
   * question" would be two.
   */
  const semantic = validateDefinition(definition);
  if (!isOk(semantic)) {
    return {
      error: 'This question is not valid yet',
      status: 400,
      details: semantic.errors.map((e) => ({ path: e.path, message: e.message })),
    };
  }

  // RLS hides a bank the caller may not write to, so absent is also refused.
  const { data: bank, error: bankError } = await supabase
    .from('question_banks')
    .select('id, status')
    .eq('id', params.bankId)
    .maybeSingle();

  if (bankError) return { error: bankError.message, status: 400 };
  if (!bank) return { error: 'Question bank not found', status: 404 };
  if (bank.status !== 'active') return { error: 'This question bank is archived', status: 409 };

  const { data, error } = await supabase.rpc('import_questions_batch', {
    p_bank_id: params.bankId,
    p_rows: [
      {
        external_ref: meta?.externalRef ?? null,
        tags: meta?.tags ?? [],
        difficulty: meta?.difficulty ?? null,
        type: definition.type,
        stem_rich: definition.stemRich,
        payload: definition.payload,
        answer_key: definition.answerKey,
        default_marks: definition.defaultMarks,
        negative_marks: definition.negativeMarks,
        /**
         * Pass 8. Written to `question_versions.rubric_jsonb`, which has no
         * SELECT grant for `authenticated` — so it goes in through the same
         * single writer as everything else, and comes back out only through
         * `get_question_rubric()` and the grading path.
         *
         * A rubric on an auto-marked type is refused by the table's CHECK rather
         * than filtered here: the constraint is the rule, and a second copy in
         * TypeScript is one that can disagree with it.
         */
        rubric: params.input.rubric ?? null,
      },
    ] as never,
    p_file_name: null as never,
    p_fingerprint: null as never,
    // The only thing that differs from an import: the audit row says what it was.
    p_source: 'author',
  });

  if (error) {
    if (error.code === '23505') {
      return {
        error: `A question with the reference "${meta?.externalRef}" already exists in this bank`,
        status: 409,
      };
    }
    if (error.code === '42501') {
      return { error: 'Your roles do not permit authoring in this bank', status: 403 };
    }
    return {
      error: `The question was not saved: ${error.message}`,
      status: error.code === 'P0002' ? 404 : 400,
    };
  }

  const summary = (data ?? {}) as {
    questionsCreated?: number;
    versionsCreated?: number;
    auditEventId?: number;
  };

  return {
    result: {
      bankId: params.bankId,
      questionsCreated: summary.questionsCreated ?? 0,
      versionsCreated: summary.versionsCreated ?? 0,
      auditEventId: summary.auditEventId ?? null,
    },
  };
}
