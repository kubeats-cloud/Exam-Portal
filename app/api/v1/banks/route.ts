import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { CreateBankInput } from '@/lib/contracts';
import { parseJson, serverError, unauthorized } from '@/lib/services/http';
import { recordAuditEvent } from '@/lib/services/audit';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/v1/banks — the banks RLS lets the caller see (owned, or own org as admin). */
export async function GET() {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const { data, error } = await supabase
    .from('question_banks')
    .select('id, name, description, owner_id, status, created_at')
    .order('name');

  if (error) return serverError(error.message);
  return NextResponse.json({ banks: data ?? [] });
}

/** POST /api/v1/banks — create a bank owned by the caller. */
export async function POST(request: Request) {
  const parsed = await parseJson(request, CreateBankInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();
  if (!profile.org_id) return serverError('This profile has no organisation');

  const supabase = await createClient();

  // owner_id must be the caller: question_banks_insert enforces it in RLS too.
  const { data, error } = await supabase
    .from('question_banks')
    .insert({
      org_id: profile.org_id,
      name: parsed.data.name,
      description: parsed.data.description,
      owner_id: profile.id,
      status: 'active',
    })
    .select('id, name, description, owner_id, status, created_at')
    .single();

  if (error) {
    if (error.code === '23505') {
      return NextResponse.json(
        { error: 'A bank with that name already exists in your organisation' },
        { status: 409 },
      );
    }
    // A policy violation surfaces as 42501 — the caller is not an authoring role.
    if (error.code === '42501') {
      return NextResponse.json(
        { error: 'Your roles do not permit creating a question bank' },
        { status: 403 },
      );
    }
    return serverError(error.message);
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'bank.create',
    entity: 'question_bank',
    entityId: data.id,
    after: { name: data.name },
  });
  if ('error' in audit) console.error('[audit] bank.create failed', audit.error);

  return NextResponse.json({ bank: data }, { status: 201 });
}
