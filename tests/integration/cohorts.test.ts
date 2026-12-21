import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { demoEmail, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { querySql, sqlAvailable } from './helpers-sql';
import {
  addCohortMembers,
  createCohort,
  listCohortMembers,
  listCohorts,
  removeCohortMember,
  updateCohort,
} from '@/lib/services/cohorts';

/**
 * Cohort management against local Supabase (parity backlog §E #2).
 *
 * The claims under test:
 *
 *   1. a staff member can create a cohort, rename it, archive it, and add and
 *      remove members — the whole thing that previously needed psql;
 *   2. a student's insert is refused BY THE POLICY, not by a missing grant.
 *
 * (2) is the assertion worth arguing for. `tests/integration/rls.test.ts`
 * already asserts a student cannot create a cohort — and a missing INSERT grant
 * would satisfy it too, for the wrong reason, with the policy broken and the
 * test still green (the hosted-deployment lesson). So the grant is probed
 * separately and the refusal's SQLSTATE is pinned: `42501` from a policy with
 * the privilege PRESENT is a different fact from `42501` for want of it.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();

describeDb('Cohort management', () => {
  let admin: SupabaseClient<Database>;
  let examiner: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let analyst: SupabaseClient<Database>;
  let invigilator: SupabaseClient<Database>;

  let orgId: string;
  let adminId: string;
  let candidateId: string;
  const created: string[] = [];

  beforeAll(async () => {
    [admin, examiner, student, analyst, invigilator] = await Promise.all([
      signInAs('admin'),
      signInAs('examiner'),
      signInAs('student'),
      signInAs('analyst'),
      signInAs('invigilator'),
    ]);

    const {
      data: { user },
    } = await admin.auth.getUser();
    adminId = user!.id;

    const { data: profile } = await admin
      .from('profiles')
      .select('org_id')
      .eq('id', adminId)
      .single();
    orgId = profile!.org_id!;

    /* A SECOND candidate, so "enrol somebody" is not "enrol the only person
       whose profile this session can read". student2 exists in the seed for the
       reason Pass 9 added it. */
    const service = serviceClient();
    const { data: candidate } = await service
      .from('profiles')
      .select('id')
      .eq('id', await userIdFor('student2'))
      .single();
    candidateId = candidate!.id;
  });

  afterAll(async () => {
    const service = serviceClient();
    for (const id of created) await service.from('cohorts').delete().eq('id', id);
    await Promise.all([
      signOutLocal(admin),
      signOutLocal(examiner),
      signOutLocal(student),
      signOutLocal(analyst),
      signOutLocal(invigilator),
    ]);
  });

  async function userIdFor(local: string): Promise<string> {
    const service = serviceClient();
    const { data } = await service.auth.admin.listUsers({ perPage: 200 });
    const match = data.users.find((user) => user.email === demoEmail(local));
    if (!match) throw new Error(`seed user ${demoEmail(local)} is missing`);
    return match.id;
  }

  async function freshCohort(label: string): Promise<string> {
    const outcome = await createCohort(admin, orgId, adminId, {
      name: `Cohort ${label} ${RUN}`,
      status: 'active',
    });
    if ('error' in outcome) throw new Error(`could not create cohort: ${outcome.error}`);
    created.push(outcome.cohortId);
    return outcome.cohortId;
  }

  describe('creating', () => {
    it('writes the cohort and an audit row naming it', async () => {
      const id = await freshCohort('create');

      const { data } = await admin
        .from('cohorts')
        .select('id, name, status, org_id, created_by')
        .eq('id', id)
        .single();

      expect(data?.status).toBe('active');
      expect(data?.org_id).toBe(orgId);
      expect(data?.created_by).toBe(adminId);

      const { data: audit } = await admin
        .from('audit_log')
        .select('action, entity, entity_id')
        .eq('entity_id', id)
        .eq('action', 'cohort.create');

      expect(audit, 'cohort.create must be audited').toHaveLength(1);
      expect(audit?.[0]?.entity).toBe('cohort');
    });

    it('lets an examiner create one too — the policy names three roles', async () => {
      const { data: profile } = await examiner
        .from('profiles')
        .select('id, org_id')
        .limit(1)
        .single();

      const outcome = await createCohort(examiner, profile!.org_id!, profile!.id, {
        name: `Cohort examiner ${RUN}`,
        status: 'active',
      });

      expect('cohortId' in outcome, JSON.stringify(outcome)).toBe(true);
      if ('cohortId' in outcome) created.push(outcome.cohortId);
    });

    it('refuses a duplicate name with 409, not with the policy error', async () => {
      const name = `Cohort duplicate ${RUN}`;
      const first = await createCohort(admin, orgId, adminId, { name, status: 'active' });
      if ('cohortId' in first) created.push(first.cohortId);

      const second = await createCohort(admin, orgId, adminId, { name, status: 'active' });

      expect('error' in second && second.status).toBe(409);
      expect('error' in second && second.error).toMatch(/already exists/i);
    });

    it('rejects an empty name before it reaches Postgres', async () => {
      const outcome = await createCohort(admin, orgId, adminId, { name: '   ' });
      expect('error' in outcome && outcome.status).toBe(400);
    });
  });

  describe('renaming and archiving', () => {
    it('renames, and records what it was called before', async () => {
      const id = await freshCohort('rename');

      const outcome = await updateCohort(admin, id, { name: `Cohort renamed ${RUN}` });
      expect('cohort' in outcome, JSON.stringify(outcome)).toBe(true);
      if ('cohort' in outcome) expect(outcome.cohort.name).toBe(`Cohort renamed ${RUN}`);

      const { data: audit } = await admin
        .from('audit_log')
        .select('action, before_jsonb, after_jsonb')
        .eq('entity_id', id)
        .eq('action', 'cohort.update')
        .single();

      expect((audit?.before_jsonb as { name?: string })?.name).toBe(`Cohort rename ${RUN}`);
      expect((audit?.after_jsonb as { name?: string })?.name).toBe(`Cohort renamed ${RUN}`);
    });

    it('archives and restores — archiving is reversible on purpose', async () => {
      const id = await freshCohort('archive');

      const archived = await updateCohort(admin, id, { status: 'archived' });
      expect('cohort' in archived && archived.cohort.status).toBe('archived');

      /* The NAME survives an archive: a status-only patch must not send a null
         name, which the NOT NULL constraint would refuse. */
      if ('cohort' in archived) expect(archived.cohort.name).toBe(`Cohort archive ${RUN}`);

      const restored = await updateCohort(admin, id, { status: 'active' });
      expect('cohort' in restored && restored.cohort.status).toBe('active');
    });

    it('refuses a patch that changes nothing', async () => {
      const id = await freshCohort('noop');
      const outcome = await updateCohort(admin, id, {});
      expect('error' in outcome && outcome.status).toBe(400);
    });

    it('reports a cohort outside the caller org as not found, not as forbidden', async () => {
      const outcome = await updateCohort(admin, '00000000-0000-4000-8000-000000000000', {
        name: 'nope',
      });
      expect('error' in outcome && outcome.status).toBe(404);
    });
  });

  describe('members', () => {
    it('adds, lists, re-adds idempotently, and removes', async () => {
      const id = await freshCohort('members');

      const added = await addCohortMembers(admin, id, adminId, { userIds: [candidateId] });
      expect('added' in added && added.added).toBe(1);

      const listed = await listCohortMembers(admin, id);
      expect('members' in listed && listed.members.map((m) => m.userId)).toEqual([candidateId]);
      /* An org admin CAN read the directory, so the name is filled rather than null. */
      expect('members' in listed && listed.members[0]?.fullName).toBeTruthy();

      const again = await addCohortMembers(admin, id, adminId, { userIds: [candidateId] });
      expect('added' in again && again.added, 're-adding must not fail the batch').toBe(0);
      expect('alreadyMembers' in again && again.alreadyMembers).toBe(1);

      const removed = await removeCohortMember(admin, id, candidateId);
      expect('removed' in removed, JSON.stringify(removed)).toBe(true);

      const after = await listCohortMembers(admin, id);
      expect('members' in after && after.members).toHaveLength(0);

      const { data: audit } = await admin
        .from('audit_log')
        .select('action')
        .eq('entity_id', id)
        .in('action', ['cohort.member_add', 'cohort.member_remove']);

      expect(
        (audit ?? []).map((row) => row.action).sort(),
        'both membership changes must be audited',
      ).toEqual(['cohort.member_add', 'cohort.member_remove']);
    });

    it('reports removing somebody who is not a member as 404', async () => {
      const id = await freshCohort('absent');
      const outcome = await removeCohortMember(admin, id, candidateId);
      expect('error' in outcome && outcome.status).toBe(404);
    });
  });

  /**
   * The authorisation half.
   *
   * Every refusal below comes from a policy, with the caller's client holding
   * the privilege. Checked both ways round: the SQLSTATE from the database, and
   * the status the service turns it into.
   */
  describe('a role the policy excludes', () => {
    it('refuses a student INSERT with 42501 while the grant is present', async () => {
      const { data: profile } = await student.from('profiles').select('org_id').single();

      const { error } = await student
        .from('cohorts')
        .insert({ org_id: profile!.org_id!, name: `Rogue ${RUN}`, status: 'active' });

      expect(error, 'a student must not be able to create a cohort').not.toBeNull();
      expect(
        error?.code,
        'the refusal must be the POLICY (42501 with the privilege held), not a missing grant',
      ).toBe('42501');

      if (sqlAvailable()) {
        /*
          A missing INSERT grant also yields 42501, so the assertion above is
          only about the policy if the privilege is genuinely there. Asked of
          Postgres rather than inferred from the migration text — the
          hosted-deployment lesson, where every RLS test was green and the grant
          was absent.
        */
        const [row] = querySql(
          `select has_table_privilege('authenticated', 'public.cohorts', 'insert')::text,
                  has_table_privilege('authenticated', 'public.cohort_members', 'insert')::text,
                  has_table_privilege('authenticated', 'public.cohort_members', 'delete')::text;`,
        );
        expect(row, 'authenticated must hold the grants the policies need').toEqual([
          'true',
          'true',
          'true',
        ]);
      }
    });

    it('refuses a student member INSERT into a real cohort', async () => {
      const id = await freshCohort('student-insert');
      const {
        data: { user },
      } = await student.auth.getUser();

      const { error } = await student
        .from('cohort_members')
        .insert({ cohort_id: id, user_id: user!.id });

      expect(error?.code).toBe('42501');
    });

    /**
     * An analyst can READ every cohort (`cohorts_select_own_org` is org-wide)
     * and change none. That combination is the one the service has to get
     * right: a SELECT-but-not-UPDATE caller matches the SELECT policy, the
     * UPDATE statement succeeds, and ZERO rows change with no error at all. A
     * service that trusted the absent error would report a rename that never
     * happened.
     */
    it('turns an analyst zero-row UPDATE into a 403 rather than a silent success', async () => {
      const id = await freshCohort('analyst-update');

      const { data: visible } = await analyst.from('cohorts').select('id').eq('id', id);
      expect(visible, 'an analyst reads the org-wide cohort list').toHaveLength(1);

      const outcome = await updateCohort(analyst, id, { name: `Analyst rename ${RUN}` });
      expect('error' in outcome && outcome.status).toBe(403);

      const { data: unchanged } = await admin
        .from('cohorts')
        .select('name')
        .eq('id', id)
        .single();
      expect(unchanged?.name).toBe(`Cohort analyst-update ${RUN}`);
    });

    /**
     * The membership table is NOT org-wide readable, and that changes the
     * answer.
     *
     * `cohorts_select_own_org` admits every signed-in member of the org, so an
     * analyst sees the cohort LIST and a refused rename is a 403 — "you can see
     * it, you may not change it". `cohort_members_select_staff` admits only
     * `super_admin`, `org_admin`, `examiner` and `invigilator`, so the same
     * analyst cannot see the membership at all and a refused remove is a 404 —
     * "there is no such row as far as you are concerned".
     *
     * Both are the truth about what that session can observe, and the asymmetry
     * is the POLICIES', not this service's. Pinned here so a later change to
     * either policy fails a test instead of quietly changing what a remove
     * button reports.
     */
    it('reports an analyst member DELETE as 404 — it cannot see memberships at all', async () => {
      const id = await freshCohort('analyst-delete');
      await addCohortMembers(admin, id, adminId, { userIds: [candidateId] });

      const { data: unseen } = await analyst
        .from('cohort_members')
        .select('user_id')
        .eq('cohort_id', id);
      expect(unseen, 'cohort_members_select_staff excludes analyst').toHaveLength(0);

      const outcome = await removeCohortMember(analyst, id, candidateId);
      expect('error' in outcome && outcome.status).toBe(404);

      const still = await listCohortMembers(admin, id);
      expect('members' in still && still.members, 'nothing was removed').toHaveLength(1);
    });

    /**
     * An INVIGILATOR is the role that can see a membership and not change it —
     * `cohort_members_select_staff` includes it, `_delete_staff` does not. So
     * this is where the 403 branch is genuinely reachable, and asserting it
     * with the analyst (which cannot see the row) would have passed while the
     * branch was wrong.
     */
    it('turns an invigilator zero-row member DELETE into a 403', async () => {
      const id = await freshCohort('invigilator-delete');
      await addCohortMembers(admin, id, adminId, { userIds: [candidateId] });

      const { data: seen } = await invigilator
        .from('cohort_members')
        .select('user_id')
        .eq('cohort_id', id);
      expect(seen, 'an invigilator reads the cohort roll').toHaveLength(1);

      const outcome = await removeCohortMember(invigilator, id, candidateId);
      expect('error' in outcome && outcome.status).toBe(403);

      const still = await listCohortMembers(admin, id);
      expect('members' in still && still.members, 'nothing was removed').toHaveLength(1);
    });
  });

  describe('listing', () => {
    it('counts members and assignments from the rows RLS returned', async () => {
      const id = await freshCohort('counts');
      await addCohortMembers(admin, id, adminId, { userIds: [candidateId] });

      const outcome = await listCohorts(admin);
      expect('cohorts' in outcome, JSON.stringify(outcome)).toBe(true);
      if (!('cohorts' in outcome)) return;

      const row = outcome.cohorts.find((cohort) => cohort.id === id);
      expect(row?.memberCount).toBe(1);
      expect(row?.assignmentCount).toBe(0);

      /* The seeded cohort IS on a sitting, so the assignment count is not
         structurally zero for every row — a count that is always 0 proves
         nothing about the query. */
      const seeded = outcome.cohorts.find((cohort) => cohort.assignmentCount > 0);
      expect(seeded, 'the seed assigns a cohort to a sitting').toBeDefined();
    });
  });
});
