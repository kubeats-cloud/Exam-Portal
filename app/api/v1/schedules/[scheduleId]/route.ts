import { NextResponse } from 'next/server';
import { updateSchedule } from '@/lib/services/exams';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** PATCH /api/v1/schedules/:scheduleId — adjust the window, zone or status. */
export async function PATCH(request: Request, context: { params: Promise<{ scheduleId: string }> }) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await updateSchedule(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);
  return NextResponse.json(outcome);
}
