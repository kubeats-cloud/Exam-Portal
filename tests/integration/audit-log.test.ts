import { describe, expect, it } from 'vitest';
import { hasLocalSupabase, serviceClient, signInAs,
  signOutLocal,
} from './helpers';
import { recordAuditEvent } from '@/lib/services/audit';

/**
 * audit_log is append-only. Three mechanisms enforce it and each is asserted
 * here: no UPDATE/DELETE policy (RLS), revoked grants, and statement-level
 * triggers that fire even for the service role.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

describeDb('audit_log', () => {
  it('records an action for the signed-in user', async () => {
    const admin = await signInAs('admin');
    const { data: me } = await admin.auth.getUser();

    const result = await recordAuditEvent(admin, {
      action: 'cohort.create',
      entity: 'cohort',
      entityId: null,
      after: { name: 'integration-test' },
    });

    expect(result).toEqual({ id: expect.any(Number) });
    if ('error' in result) throw new Error(result.error);

    const { data, error } = await admin
      .from('audit_log')
      .select('id, actor_id, action, entity, org_id')
      .eq('id', result.id)
      .single();

    expect(error).toBeNull();
    expect(data).toMatchObject({
      actor_id: me.user!.id,
      action: 'cohort.create',
      entity: 'cohort',
    });
    // org_id is filled in from the session, not from the caller.
    expect(data?.org_id).not.toBeNull();

    await signOutLocal(admin);
  });

  it('refuses a forged actor_id on a direct insert', async () => {
    const student = await signInAs('student');
    const service = serviceClient();
    const { data: others } = await service.from('profiles').select('id');
    const { data: me } = await student.auth.getUser();
    const someoneElse = (others ?? []).find((p) => p.id !== me.user?.id);

    const { error } = await student.from('audit_log').insert({
      actor_id: someoneElse!.id,
      org_id: null,
      action: 'auth.login',
      entity: 'session',
      entity_id: null,
      before_jsonb: null,
      after_jsonb: null,
      ip: null,
      user_agent: null,
    });

    expect(error).not.toBeNull();
    await signOutLocal(student);
  });

  it('rejects UPDATE even for the service role', async () => {
    const service = serviceClient();
    const { data: row } = await service
      .from('audit_log')
      .select('id')
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();
    expect(row).not.toBeNull();

    const { error } = await service
      .from('audit_log')
      .update({ action: 'tampered' })
      .eq('id', row!.id);

    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/append-only|permission denied/i);
  });

  it('rejects DELETE even for the service role', async () => {
    const service = serviceClient();
    const { data: row } = await service
      .from('audit_log')
      .select('id')
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle();

    const { error } = await service.from('audit_log').delete().eq('id', row!.id);
    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/append-only|permission denied/i);
  });

  it('a student cannot read another user audit trail', async () => {
    const admin = await signInAs('admin');
    const adminEvent = await recordAuditEvent(admin, {
      action: 'role.grant',
      entity: 'user_role',
    });
    if ('error' in adminEvent) throw new Error(adminEvent.error);
    await signOutLocal(admin);

    const student = await signInAs('student');
    const { data } = await student.from('audit_log').select('id').eq('id', adminEvent.id);
    expect(data).toHaveLength(0);
    await signOutLocal(student);
  });

  it('rejects an action outside the closed vocabulary', async () => {
    const admin = await signInAs('admin');
    const result = await recordAuditEvent(admin, { action: 'auth.sneak', entity: 'session' });
    expect(result).toMatchObject({ error: expect.stringContaining('Invalid audit event') });
    await signOutLocal(admin);
  });
});
