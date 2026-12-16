import { NextResponse } from 'next/server';
import { listMyResults } from '@/lib/services/results';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/me/results — the portal's "My Results" list.
 *
 * Returns ONLY released results, and that is enforced in Postgres rather than
 * here: `get_my_results()` filters on `released_at is not null`, and the
 * `results_select_own` policy says the same thing again for any direct read.
 * There is deliberately no query parameter by which a candidate could ask for
 * a held one.
 */
export async function GET() {
  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await listMyResults(session.supabase);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
