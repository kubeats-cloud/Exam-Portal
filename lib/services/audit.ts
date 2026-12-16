import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { AuditEventInput, AuditQueryInput, type AuditLogRow } from '@/lib/contracts';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;

/**
 * The audit trail. All writes go through public.record_audit_event(), which is
 * SECURITY INVOKER — RLS still applies and actor_id/org_id are taken from the
 * session, so a caller cannot forge who did what.
 */
export async function recordAuditEvent(
  supabase: Client,
  input: unknown,
): Promise<{ id: number } | { error: string }> {
  const parsed = AuditEventInput.safeParse(input);
  if (!parsed.success) {
    return { error: `Invalid audit event: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
  }
  const e = parsed.data;

  // Optional parameters are omitted rather than sent as null: the SQL defaults
  // cover absence, and `exactOptionalPropertyTypes` forbids an explicit undefined.
  const { data, error } = await supabase.rpc('record_audit_event', {
    p_action: e.action,
    p_entity: e.entity,
    ...(e.entityId ? { p_entity_id: e.entityId } : {}),
    ...(e.before ? { p_before: e.before as never } : {}),
    ...(e.after ? { p_after: e.after as never } : {}),
    ...(e.ip ? { p_ip: e.ip } : {}),
    ...(e.userAgent ? { p_user_agent: e.userAgent } : {}),
  });

  if (error) return { error: error.message };
  return { id: Number(data) };
}

/** Reads the trail the caller is allowed to see (own actions, or whole org for admins). */
export async function listAuditEvents(
  supabase: Client,
  query: unknown,
): Promise<{ rows: AuditLogRow[] } | { error: string }> {
  const parsed = AuditQueryInput.safeParse(query);
  if (!parsed.success) {
    return { error: parsed.error.issues.map((i) => i.message).join('; ') };
  }

  let builder = supabase
    .from('audit_log')
    .select('id, actor_id, org_id, action, entity, entity_id, ts')
    .order('ts', { ascending: false })
    .limit(parsed.data.limit);

  if (parsed.data.action) builder = builder.eq('action', parsed.data.action);

  const { data, error } = await builder;
  if (error) return { error: error.message };

  return { rows: (data ?? []) as AuditLogRow[] };
}
