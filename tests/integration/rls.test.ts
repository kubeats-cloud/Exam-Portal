import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import {
  anonClient,
  demoEmail,
  hasLocalSupabase,
  serviceClient,
  signInAs,
  signOutLocal,
} from './helpers';

/**
 * RLS behaviour against local Supabase. Skipped when the stack is not running so
 * `npm test` stays green on a laptop with no Docker; CI runs it with the stack up.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

describeDb('RLS: profiles', () => {
  let student: SupabaseClient<Database>;
  let admin: SupabaseClient<Database>;
  let examiner: SupabaseClient<Database>;

  beforeAll(async () => {
    [student, admin, examiner] = await Promise.all([
      signInAs('student'),
      signInAs('admin'),
      signInAs('examiner'),
    ]);
  });

  afterAll(async () => {
    await Promise.all([
      signOutLocal(student),
      signOutLocal(admin),
      signOutLocal(examiner),
    ]);
  });

  it('a student reads only their own profile', async () => {
    const { data, error } = await student.from('profiles').select('id, full_name');
    expect(error).toBeNull();
    expect(data).toHaveLength(1);

    const { data: me } = await student.auth.getUser();
    expect(data?.[0]?.id).toBe(me.user?.id);
  });

  it('an examiner reads only their own profile (no org-wide read)', async () => {
    const { data, error } = await examiner.from('profiles').select('id');
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
  });

  it('an org admin reads every profile in their org', async () => {
    const { data, error } = await admin.from('profiles').select('id');
    expect(error).toBeNull();
    // 5 seeded users: super_admin, org_admin, examiner, invigilator, student.
    expect((data ?? []).length).toBeGreaterThanOrEqual(5);
  });

  it('an anonymous client reads nothing', async () => {
    const { data, error } = await anonClient().from('profiles').select('id');
    // anon has no grant at all, so this is an error rather than an empty set.
    expect(error ?? data).toBeTruthy();
    expect(data ?? []).toHaveLength(0);
  });

  it('a student cannot see another user by id', async () => {
    const service = serviceClient();
    const { data: all } = await service.from('profiles').select('id');
    const { data: me } = await student.auth.getUser();
    const other = (all ?? []).find((p) => p.id !== me.user?.id);
    expect(other).toBeDefined();

    const { data } = await student.from('profiles').select('id').eq('id', other!.id);
    expect(data).toHaveLength(0);
  });

  it('a student cannot move themselves to another org', async () => {
    const { data: me } = await student.auth.getUser();
    const { error } = await student
      .from('profiles')
      .update({ org_id: '00000000-0000-4000-8000-000000000000' })
      .eq('id', me.user!.id);
    // Column-level grant: authenticated may update full_name/status only.
    expect(error).not.toBeNull();
  });

  it('a student may rename themselves', async () => {
    const { data: me } = await student.auth.getUser();
    const { error } = await student
      .from('profiles')
      .update({ full_name: 'Sita Student' })
      .eq('id', me.user!.id);
    expect(error).toBeNull();
  });
});

describeDb('RLS: user_roles and staff scoping', () => {
  it('a student sees only their own grant', async () => {
    const student = await signInAs('student');
    const { data, error } = await student.from('user_roles').select('role_key, scope_type');
    expect(error).toBeNull();
    expect(data).toEqual([expect.objectContaining({ role_key: 'student' })]);
    await signOutLocal(student);
  });

  it('an org admin sees every grant in their org', async () => {
    const admin = await signInAs('admin');
    const { data, error } = await admin.from('user_roles').select('role_key');
    expect(error).toBeNull();
    const keys = (data ?? []).map((r) => r.role_key);
    expect(keys).toEqual(expect.arrayContaining(['org_admin', 'examiner', 'invigilator', 'student']));
    await signOutLocal(admin);
  });

  it('a student cannot grant themselves a role', async () => {
    const student = await signInAs('student');
    const { data: me } = await student.auth.getUser();
    const { data: profile } = await student.from('profiles').select('org_id').single();

    const { error } = await student.from('user_roles').insert({
      user_id: me.user!.id,
      role_key: 'org_admin',
      scope_type: 'org',
      scope_id: profile!.org_id,
      granted_by: me.user!.id,
    });
    expect(error).not.toBeNull();
    await signOutLocal(student);
  });

  it('an org admin cannot mint a super_admin', async () => {
    const admin = await signInAs('admin');
    const { data: me } = await admin.auth.getUser();
    const { data: profile } = await admin.from('profiles').select('org_id').eq('id', me.user!.id).single();

    const { error } = await admin.from('user_roles').insert({
      user_id: me.user!.id,
      role_key: 'super_admin',
      scope_type: 'org',
      scope_id: profile!.org_id,
      granted_by: me.user!.id,
    });
    expect(error).not.toBeNull();
    await signOutLocal(admin);
  });

  it('nobody writes the roles catalogue', async () => {
    const admin = await signInAs('admin');
    const { error } = await admin
      .from('roles')
      .insert({ key: 'hacker', label: 'Hacker', is_staff: true, sort_order: 1 });
    expect(error).not.toBeNull();
    await signOutLocal(admin);
  });
});

describeDb('RLS: cohorts', () => {
  it('a student sees only their own membership', async () => {
    const student = await signInAs('student');
    const { data: me } = await student.auth.getUser();
    const { data, error } = await student.from('cohort_members').select('cohort_id, user_id');
    expect(error).toBeNull();
    expect(data?.every((m) => m.user_id === me.user?.id)).toBe(true);
    await signOutLocal(student);
  });

  it('an examiner sees cohorts in their org', async () => {
    const examiner = await signInAs('examiner');
    const { data, error } = await examiner.from('cohorts').select('id, name');
    expect(error).toBeNull();
    expect((data ?? []).length).toBeGreaterThanOrEqual(1);
    await signOutLocal(examiner);
  });

  it('a student cannot create a cohort', async () => {
    const student = await signInAs('student');
    const { data: profile } = await student.from('profiles').select('org_id').single();
    const { error } = await student
      .from('cohorts')
      .insert({ org_id: profile!.org_id!, name: 'Rogue cohort', created_by: null });
    expect(error).not.toBeNull();
    await signOutLocal(student);
  });
});

describeDb('RLS: orgs', () => {
  it('a user sees only their own org', async () => {
    const student = await signInAs('student');
    const { data, error } = await student.from('orgs').select('id, slug');
    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    await signOutLocal(student);
  });
});

describeDb('Auth: every seeded role can sign in', () => {
  it.each(['superadmin', 'admin', 'examiner', 'invigilator', 'student'])(
    '%s signs in with email + password',
    async (local) => {
      const client = await signInAs(local);
      const { data } = await client.auth.getUser();
      expect(data.user?.email).toBe(demoEmail(local));
      await signOutLocal(client);
    },
  );

  it('rejects a wrong password', async () => {
    const client = anonClient();
    const { error } = await client.auth.signInWithPassword({
      email: demoEmail('student'),
      password: 'WrongPassword1',
    });
    expect(error).not.toBeNull();
  });
});
