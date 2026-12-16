import { NextResponse } from 'next/server';
import { ClaimItemInput } from '@/lib/contracts';
import { parseJson } from '@/lib/services/http';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { claimGradingItem } from '@/lib/services/grading';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/grading/items/:attemptItemId/claim
 *
 * "I have this one open." ADVISORY, never a lock: a grader who closes their
 * laptop must not strand an item, so nothing checks the claim before accepting a
 * mark and any marker may take over. It exists so two people working the same
 * queue do not silently duplicate each other.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptItemId: string }> },
) {
  const { attemptItemId } = await context.params;

  const id = checkUuid(attemptItemId, 'attemptItemId');
  if (isResponse(id)) return id;

  const parsed = await parseJson(request, ClaimItemInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await claimGradingItem(
    session.supabase,
    id,
    session.profile.id,
    parsed.data.release,
  );

  if ('error' in outcome) return failed(outcome);
  return NextResponse.json(outcome);
}
