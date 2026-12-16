import { NextResponse } from 'next/server';
import { deleteSection, updateSection } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** PATCH /api/v1/sections/:sectionId — edit a draft section. */
export async function PATCH(request: Request, context: { params: Promise<{ sectionId: string }> }) {
  const { sectionId } = await context.params;

  const id = checkUuid(sectionId, 'sectionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await updateSection(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);
  return NextResponse.json(outcome);
}

/** DELETE /api/v1/sections/:sectionId */
export async function DELETE(_request: Request, context: { params: Promise<{ sectionId: string }> }) {
  const { sectionId } = await context.params;

  const id = checkUuid(sectionId, 'sectionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await deleteSection(session.supabase, id);
  if ('error' in outcome) return failed(outcome);
  return NextResponse.json(outcome);
}
