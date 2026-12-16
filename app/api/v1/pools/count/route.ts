import { NextResponse } from 'next/server';
import { PoolFilterInput } from '@/lib/contracts';
import { resolvePool } from '@/lib/services/exams';
import { failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/pools/count — how many questions a draw filter matches.
 *
 * The builder calls this while the author adjusts tags and difficulty, so the
 * "draw N from M" figure is live rather than discovered at publish time.
 */
export async function POST(request: Request) {
  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const parsed = PoolFilterInput.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Validation failed',
        details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      { status: 400 },
    );
  }

  const pool = await resolvePool(session.supabase, parsed.data);
  if ('error' in pool) return failed({ error: pool.error, status: 400 });

  return NextResponse.json({
    size: pool.pool.length,
    // Enough for the author to sanity-check the filter, with no question text.
    sample: pool.pool.slice(0, 5).map((candidate) => ({
      questionVersionId: candidate.questionVersionId,
      defaultMarks: candidate.defaultMarks,
    })),
  });
}
