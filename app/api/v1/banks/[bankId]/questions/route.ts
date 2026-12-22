import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { AuthorQuestionInput, ListQuestionsInput, Uuid } from '@/lib/contracts';
import { badRequest, parseJson, parseQuery, serverError, unauthorized } from '@/lib/services/http';
import { authorQuestion } from '@/lib/services/questions';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/banks/:bankId/questions — the questions in a bank.
 *
 * The selected columns are listed explicitly and answer_key_jsonb is not among
 * them. That is belt-and-braces: `authenticated` has no SELECT grant on that
 * column, so even `select('*')` would be refused by Postgres (migration 0002 §5).
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ bankId: string }> },
) {
  const { bankId } = await context.params;

  const id = Uuid.safeParse(bankId);
  if (!id.success) return badRequest('bankId must be a UUID');

  const parsed = parseQuery(request, ListQuestionsInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();

  let builder = supabase
    .from('questions')
    .select(
      `id, bank_id, status, tags, difficulty, external_ref, current_version_id, created_at,
       question_versions!question_versions_question_id_fkey (
         id, version, type, stem_rich, payload_jsonb, default_marks, negative_marks
       ),
       current:question_versions!questions_current_version_fk ( id )`,
    )
    .eq('bank_id', id.data)
    .order('created_at')
    .limit(parsed.data.limit);

  if (parsed.data.status) builder = builder.eq('status', parsed.data.status);

  if (parsed.data.q) {
    // Matched on the CURRENT version only: wording an edit removed is not a hit.
    const literal = parsed.data.q.replace(/[\\%_]/g, (char) => `\\${char}`);
    builder = builder.ilike('current.stem_rich', `%${literal}%`).not('current', 'is', null);
  }

  const { data, error } = await builder;
  if (error) return serverError(error.message);

  return NextResponse.json({ questions: data ?? [] });
}

/**
 * POST /api/v1/banks/:bankId/questions — author one question (Pass 7).
 *
 * The third way a question enters a bank, after the XLSX sheet and the PDF
 * draft, and it writes through the SAME `import_questions_batch()` RPC as both
 * of them. The handler itself decides nothing: Zod shapes the body,
 * `lib/engine` judges the question, Postgres authorises the write and audits it.
 */
export async function POST(request: Request, context: { params: Promise<{ bankId: string }> }) {
  const { bankId } = await context.params;

  const id = Uuid.safeParse(bankId);
  if (!id.success) return badRequest('bankId must be a UUID');

  const parsed = await parseJson(request, AuthorQuestionInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const outcome = await authorQuestion(supabase, { bankId: id.data, input: parsed.data });

  if ('error' in outcome) {
    return NextResponse.json(
      { error: outcome.error, details: outcome.details ?? null },
      { status: outcome.status },
    );
  }

  return NextResponse.json(outcome.result, { status: 201 });
}
