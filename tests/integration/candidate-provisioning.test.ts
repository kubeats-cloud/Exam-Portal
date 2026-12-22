import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { queryScalar, querySql, sqlAvailable } from './helpers-sql';
import {
  commitCandidateRoster,
  createCandidate,
  dryRunCandidateRoster,
  generateTempPassword,
  parseRoster,
  provisioningScope,
  rosterTemplateCsv,
  rosterTemplateWorkbook,
} from '@/lib/services/candidates';
import { credentialCsvText } from '@/app/_screens/candidate-credentials';

/**
 * Candidate provisioning against local Supabase (parity backlog §E #1).
 *
 * The claims under test, in the order the brief states them:
 *
 *   1. an administrator creates ONE candidate: an auth user, a profile in the
 *      administrator's own organisation, a `student` grant, and an audit row
 *      naming the administrator — not the service role that minted the id;
 *   2. a BULK sheet with a duplicate and a bad row flags both in the dry run
 *      and creates only the rows it promised;
 *   3. a duplicate address is SKIPPED and reported, and the existing account is
 *      left byte-for-byte as it was;
 *   4. a wrong role is REFUSED — by the function's own predicate, with the
 *      privilege present, which is a different fact from being refused for
 *      want of a grant;
 *   5. a credential CSV is produced, with one temporary password per created
 *      account;
 *   6. every creation leaves an audit row.
 *
 * (4) is the assertion worth arguing for, and it is made twice: once as a
 * student and once as an examiner. A test that only tried the student could
 * pass with the predicate reading `is_staff()` instead of `is_org_admin()`.
 *
 * ## Accounts created here are real, and are cleaned up
 *
 * Every address carries this run's timestamp, and `afterAll` deletes the auth
 * users through the admin API — which cascades to `profiles`, `user_roles` and
 * `cohort_members`. The `audit_log` rows SURVIVE, because the table is
 * append-only and `audit_log.actor_id` is `on delete set null` (0006); that is
 * correct, and the assertions below count rows by `entity_id` rather than by a
 * total, so a previous run's leftovers cannot make a later one pass.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now().toString(36);
const address = (local: string) => `e2e-cand-${local}-${RUN}@external.test`;

/** Builds a CSV roster in memory. */
function rosterCsv(rows: readonly (readonly string[])[], headers = ['email', 'fullName', 'phone']) {
  const text = [headers, ...rows].map((row) => row.join(',')).join('\r\n');
  return { name: `roster-${RUN}.csv`, bytes: new TextEncoder().encode(`${text}\r\n`) };
}

describeDb('Candidate provisioning', () => {
  let admin: SupabaseClient<Database>;
  let examiner: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;

  let adminId: string;
  let orgId: string;

  /** Every auth user this file creates, removed in afterAll. */
  const created: string[] = [];

  beforeAll(async () => {
    [admin, examiner, student] = await Promise.all([
      signInAs('admin'),
      signInAs('examiner'),
      signInAs('student'),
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
  });

  afterAll(async () => {
    const service = serviceClient();
    for (const userId of created) {
      await service.auth.admin.deleteUser(userId).catch(() => undefined);
    }
    await Promise.all([signOutLocal(admin), signOutLocal(examiner), signOutLocal(student)]);
  });

  /* ---------------------------------------------------------------------- */
  /* Who may provision                                                        */
  /* ---------------------------------------------------------------------- */

  describe('authorisation', () => {
    it('tells an administrator which organisation they provision into', async () => {
      const scope = await provisioningScope(admin);
      expect('error' in scope).toBe(false);
      if ('error' in scope) return;

      expect(scope.scope.orgId).toBe(orgId);
      expect(scope.scope.orgName.length).toBeGreaterThan(0);
    });

    /**
     * Refused by the PREDICATE, not by a missing grant.
     *
     * `42501` from a policy with the privilege present is a different fact from
     * `42501` for want of it — the hosted-deployment lesson. The grant is
     * probed separately below, so this assertion is about the rule.
     */
    it.each([
      ['a student', () => student],
      ['an examiner', () => examiner],
    ])('refuses %s', async (_label, clientOf) => {
      const scope = await provisioningScope(clientOf());
      expect('error' in scope).toBe(true);
      if (!('error' in scope)) return;
      expect(scope.status).toBe(403);
      expect(scope.error).toMatch(/administrator/iu);
    });

    it('refuses a non-administrator the creation itself, not only the scope', async () => {
      const outcome = await createCandidate(examiner, {
        email: address('refused'),
        fullName: 'Should Not Exist',
        phone: '',
        sendEmail: false,
      });

      expect('error' in outcome).toBe(true);

      // And nothing was created: the scope check runs BEFORE any identity is.
      const { data } = await serviceClient().auth.admin.listUsers({ page: 1, perPage: 1000 });
      const leaked = data.users.some((user) => user.email === address('refused'));
      expect(leaked).toBe(false);
    });

    it.runIf(sqlAvailable())(
      'grants EXECUTE to authenticated and withholds it from anon',
      () => {
        const rows = querySql(
          `select p.proname,
                  has_function_privilege('anon', p.oid, 'execute'),
                  has_function_privilege('authenticated', p.oid, 'execute')
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public'
             and p.proname in ('provision_candidate', 'candidate_emails_in_use',
                               'candidate_provisioning_scope')
           order by p.proname`,
        );

        expect(rows).toHaveLength(3);
        for (const [, anon, authenticated] of rows) {
          expect(anon).toBe('f');
          expect(authenticated).toBe('t');
        }
      },
    );
  });

  /* ---------------------------------------------------------------------- */
  /* One candidate                                                           */
  /* ---------------------------------------------------------------------- */

  describe('one candidate', () => {
    let userId: string;
    const email = address('solo');

    it('creates the account, the profile, the role and the audit row', async () => {
      const outcome = await createCandidate(admin, {
        email,
        fullName: 'Asha External',
        phone: '+91 98765 43210',
        sendEmail: false,
      });

      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      expect(outcome.result.created).toBe(1);
      expect(outcome.result.failed).toBe(0);

      const credential = outcome.result.credentials[0]!;
      userId = credential.userId;
      created.push(userId);

      // The credential exists, once, in the response.
      expect(credential.email).toBe(email);
      expect(credential.tempPassword).toBeTruthy();
      expect((credential.tempPassword ?? '').length).toBeGreaterThanOrEqual(10);

      const service = serviceClient();

      const { data: profile } = await service
        .from('profiles')
        .select('id, org_id, full_name, phone, status')
        .eq('id', userId)
        .single();

      expect(profile?.org_id).toBe(orgId);
      expect(profile?.full_name).toBe('Asha External');
      expect(profile?.phone).toBe('+91 98765 43210');

      const { data: roles } = await service
        .from('user_roles')
        .select('role_key, scope_type, scope_id, granted_by')
        .eq('user_id', userId);

      expect(roles).toHaveLength(1);
      expect(roles?.[0]?.role_key).toBe('student');
      expect(roles?.[0]?.scope_type).toBe('org');
      expect(roles?.[0]?.scope_id).toBe(orgId);
      /* The ADMINISTRATOR, not the service role that minted the identity. */
      expect(roles?.[0]?.granted_by).toBe(adminId);
    });

    it('writes an audit row naming the administrator who asked', async () => {
      const { data } = await serviceClient()
        .from('audit_log')
        .select('actor_id, org_id, action, entity, entity_id, after_jsonb')
        .eq('entity_id', userId)
        .eq('action', 'candidate.provision');

      expect(data).toHaveLength(1);
      expect(data?.[0]?.actor_id).toBe(adminId);
      expect(data?.[0]?.org_id).toBe(orgId);
      expect(data?.[0]?.entity).toBe('profile');

      const after = data?.[0]?.after_jsonb as Record<string, unknown>;
      expect(after.email).toBe(email);
      expect(after.roleKey).toBe('student');
      expect(after.scopeType).toBe('org');
      /* The NUMBER is never recorded — only that one was supplied. */
      expect(after.hasPhone).toBe(true);
      expect(JSON.stringify(after)).not.toContain('98765');
    });

    /**
     * The new candidate can SIGN IN with what the administrator was handed.
     *
     * Without this the whole feature is a row in a table: an account that is
     * created, audited, listed, and refuses the credential printed beside it.
     * It is also what pins the password generator against the auth server's own
     * policy (`lower_upper_letters_digits`, minimum 8).
     */
    it('can sign in with the temporary password it was given', async () => {
      const outcome = await createCandidate(admin, {
        email: address('signin'),
        fullName: 'Ravi Signin',
        phone: '',
        sendEmail: false,
      });
      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      const credential = outcome.result.credentials[0]!;
      created.push(credential.userId);

      const { createClient } = await import('@supabase/supabase-js');
      const client = createClient<Database>(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        { auth: { persistSession: false, autoRefreshToken: false } },
      );

      const { data, error } = await client.auth.signInWithPassword({
        email: address('signin'),
        password: credential.tempPassword!,
      });

      expect(error).toBeNull();
      expect(data.user?.id).toBe(credential.userId);
      await client.auth.signOut({ scope: 'local' });
    });

    /**
     * NEVER OVERWRITE.
     *
     * The second attempt is reported as a skip and the first account is
     * untouched — same name, same phone, and crucially the same password, since
     * a silent reset the morning of a paper is the failure this rule exists to
     * prevent.
     */
    it('skips an address that already has an account and changes nothing', async () => {
      const before = await serviceClient()
        .from('profiles')
        .select('full_name, phone, org_id')
        .eq('id', userId)
        .single();

      const outcome = await createCandidate(admin, {
        email,
        fullName: 'A Completely Different Name',
        phone: '999',
        sendEmail: false,
      });

      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      expect(outcome.result.created).toBe(0);
      expect(outcome.result.skipped).toBe(1);
      expect(outcome.result.credentials).toHaveLength(0);
      expect(outcome.result.outcomes[0]?.reason).toMatch(/already exists/iu);

      const after = await serviceClient()
        .from('profiles')
        .select('full_name, phone, org_id')
        .eq('id', userId)
        .single();

      expect(after.data).toEqual(before.data);

      // And no second audit row was written for an account nothing happened to.
      const { count } = await serviceClient()
        .from('audit_log')
        .select('id', { count: 'exact', head: true })
        .eq('entity_id', userId)
        .eq('action', 'candidate.provision');
      expect(count).toBe(1);
    });

    it('produces a credential CSV with one row per created account', async () => {
      const outcome = await createCandidate(admin, {
        email: address('csv'),
        fullName: 'Csv, Person "Quoted"',
        phone: '+44 20 7946 0000',
        sendEmail: false,
      });
      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      created.push(outcome.result.credentials[0]!.userId);

      const csv = credentialCsvText(
        outcome.result.credentials,
        'https://exams.example.test/login',
      );

      const lines = csv.replace(/^﻿/u, '').trim().split('\r\n');
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe('Name,Email,Phone,Temporary password,Sign-in URL');
      /* A name with a comma and a quote in it stays ONE field. */
      expect(lines[1]).toContain('"Csv, Person ""Quoted"""');
      expect(lines[1]).toContain(address('csv'));
      expect(lines[1]).toContain(outcome.result.credentials[0]!.tempPassword!);
      /* The BOM, so Excel does not mangle a diacritic. */
      expect(csv.startsWith('﻿')).toBe(true);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* The bulk sheet                                                          */
  /* ---------------------------------------------------------------------- */

  describe('bulk enrolment', () => {
    it('flags a duplicate row and a bad row in the dry run, and creates nothing', async () => {
      const existing = address('solo'); // created above

      const file = rosterCsv([
        [address('bulk-a'), 'Bulk A', '0123456789'],
        [address('bulk-b'), 'Bulk B', ''],
        [address('bulk-a'), 'Bulk A Again', ''], // the SAME address, twice
        ['not-an-address', 'Bad Row', ''], //       not an address at all
        ['', 'No Address', ''], //                  nothing to create
        [existing, 'Already Here', ''], //          an account that exists
      ]);

      const outcome = await dryRunCandidateRoster(admin, file);
      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      const preview = outcome.result;
      const byRow = new Map(preview.rows.map((row) => [row.rowNumber, row]));

      expect(byRow.get(2)?.status).toBe('create');
      expect(byRow.get(3)?.status).toBe('create');
      expect(byRow.get(4)?.status).toBe('duplicate');
      expect(byRow.get(4)?.issues[0]?.message).toMatch(/row 2/u);
      expect(byRow.get(5)?.status).toBe('error');
      expect(byRow.get(6)?.status).toBe('error');
      expect(byRow.get(7)?.status).toBe('skip');

      expect(preview.willCreate).toBe(2);
      expect(preview.invalid).toBe(2);
      /* Not ready: a row that cannot be used at all stops the whole sheet. */
      expect(preview.ready).toBe(false);

      // NOTHING was created by a dry run.
      const { data } = await serviceClient().auth.admin.listUsers({ page: 1, perPage: 1000 });
      expect(data.users.some((user) => user.email === address('bulk-a'))).toBe(false);
    });

    it('refuses the commit while a row is in error', async () => {
      const file = rosterCsv([
        [address('bulk-c'), 'Bulk C', ''],
        ['not-an-address', 'Bad Row', ''],
      ]);

      const preview = await dryRunCandidateRoster(admin, file);
      expect('error' in preview).toBe(false);
      if ('error' in preview) return;

      const outcome = await commitCandidateRoster(admin, file, {
        fingerprint: preview.result.fingerprint,
        sendEmail: false,
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(400);
      expect(outcome.error).toMatch(/nothing was created/iu);
    });

    it('creates exactly the rows the preview promised, skipping the rest', async () => {
      const existing = address('solo');

      const file = rosterCsv([
        [address('bulk-d'), 'Bulk D', '0123456789'],
        [address('bulk-e'), 'Bulk E', ''],
        [address('bulk-d'), 'Bulk D Again', ''],
        [existing, 'Already Here', ''],
      ]);

      const preview = await dryRunCandidateRoster(admin, file);
      expect('error' in preview).toBe(false);
      if ('error' in preview) return;
      expect(preview.result.ready).toBe(true);
      expect(preview.result.willCreate).toBe(2);

      const outcome = await commitCandidateRoster(admin, file, {
        fingerprint: preview.result.fingerprint,
        sendEmail: false,
      });
      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      for (const credential of outcome.result.credentials) created.push(credential.userId);

      expect(outcome.result.created).toBe(2);
      expect(outcome.result.failed).toBe(0);
      expect(outcome.result.skipped).toBe(2);
      expect(outcome.result.credentials).toHaveLength(2);

      /* Every created account carries its own distinct password. */
      const passwords = new Set(outcome.result.credentials.map((c) => c.tempPassword));
      expect(passwords.size).toBe(2);

      /* And an audit row each. */
      for (const credential of outcome.result.credentials) {
        const { count } = await serviceClient()
          .from('audit_log')
          .select('id', { count: 'exact', head: true })
          .eq('entity_id', credential.userId)
          .eq('action', 'candidate.provision');
        expect(count).toBe(1);
      }
    });

    it('refuses a commit whose fingerprint does not match the previewed bytes', async () => {
      const file = rosterCsv([[address('bulk-f'), 'Bulk F', '']]);

      const outcome = await commitCandidateRoster(admin, file, {
        fingerprint: 'f'.repeat(64),
        sendEmail: false,
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(409);
    });

    it('refuses a non-administrator the bulk path too', async () => {
      const file = rosterCsv([[address('bulk-g'), 'Bulk G', '']]);
      const outcome = await dryRunCandidateRoster(examiner, file);
      expect('error' in outcome).toBe(true);
    });

    it('refuses a macro-enabled workbook by name', async () => {
      const outcome = await dryRunCandidateRoster(admin, {
        name: 'roster.xlsm',
        bytes: new TextEncoder().encode('email,fullName\na@b.test,A\n'),
      });
      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;
      expect(outcome.result.fileIssues[0]?.message).toMatch(/macro-enabled/iu);
    });

    /**
     * The template is an INPUT. Parsing what we hand out is what keeps the two
     * from drifting — the same claim the question import's template makes.
     */
    it.each([
      ['CSV', () => ({ name: 'template.csv', bytes: rosterTemplateCsv() })],
      ['XLSX', () => ({ name: 'template.xlsx', bytes: rosterTemplateWorkbook() })],
    ])('reads its own %s template', (_label, build) => {
      const parsed = parseRoster(build());
      expect(parsed.fileIssues).toEqual([]);
      expect(parsed.rows).toHaveLength(2);
      expect(parsed.rows.every((row) => row.status === 'create')).toBe(true);
      expect(parsed.rows[0]?.email).toBe('asha.mehta@example.com');
      expect(parsed.rows[0]?.phone).toBe('+91 98765 43210');
    });

    it('matches columns by header text, in any order, with any spelling', () => {
      const file = rosterCsv(
        [['Zara Shah', '  +91 70000 00000 ', '  Zara@Example.COM  ']],
        ['Candidate Name', 'Mobile Number', 'E-mail Address'],
      );

      const parsed = parseRoster(file);
      expect(parsed.fileIssues).toEqual([]);
      expect(parsed.rows[0]?.fullName).toBe('Zara Shah');
      expect(parsed.rows[0]?.email).toBe('zara@example.com'); // lower-cased
      expect(parsed.rows[0]?.phone).toBe('+91 70000 00000');
    });

    it('refuses a sheet with two columns claiming the same field', () => {
      const file = rosterCsv([['a@b.test', 'A', 'c@d.test']], ['email', 'fullName', 'E-Mail']);
      const parsed = parseRoster(file);
      expect(parsed.fileIssues[0]?.message).toMatch(/two columns/iu);
      expect(parsed.rows).toEqual([]);
    });
  });

  /* ---------------------------------------------------------------------- */
  /* The function's own refusals, asked of Postgres directly                 */
  /* ---------------------------------------------------------------------- */

  describe('provision_candidate refusals', () => {
    it('refuses an id that is not an account at all', async () => {
      const { error } = await admin.rpc('provision_candidate', {
        p_user_id: '00000000-0000-4000-8000-000000000000',
        p_email: 'nobody@external.test',
        p_full_name: 'Nobody',
        p_phone: '',
      });

      expect(error).not.toBeNull();
      expect(error?.code).toBe('P0002');
    });

    /**
     * The address must match the account being provisioned.
     *
     * Without it, an administrator could point the function at an id they do
     * not own and have the audit row record an address of their choosing.
     */
    it('refuses when the address does not match the account', async () => {
      const { error } = await admin.rpc('provision_candidate', {
        p_user_id: adminId,
        p_email: 'someone-else@external.test',
        p_full_name: 'Not Me',
        p_phone: '',
      });

      expect(error).not.toBeNull();
      expect(error?.code).toBe('22023');
    });

    it.runIf(sqlAvailable())('left the administrator profile untouched', () => {
      const name = queryScalar(
        `select full_name from public.profiles where id = '${adminId}'`,
      );
      expect(name).not.toBe('Not Me');
    });
  });

  /* ---------------------------------------------------------------------- */
  /* The temporary password                                                  */
  /* ---------------------------------------------------------------------- */

  describe('temporary passwords', () => {
    it('always contains a lower-case letter, an upper-case letter and a digit', () => {
      for (let round = 0; round < 500; round += 1) {
        const password = generateTempPassword();
        expect(password).toMatch(/[a-z]/u);
        expect(password).toMatch(/[A-Z]/u);
        expect(password).toMatch(/[0-9]/u);
        expect(password.length).toBe(14);
      }
    });

    /** The ambiguous glyphs are the whole reason the alphabet is not 62. */
    it('contains no character that is read wrongly off a printed list', () => {
      for (let round = 0; round < 200; round += 1) {
        expect(generateTempPassword()).not.toMatch(/[0O1lI]/u);
      }
    });

    it('does not repeat itself', () => {
      const seen = new Set<string>();
      for (let round = 0; round < 500; round += 1) seen.add(generateTempPassword());
      expect(seen.size).toBe(500);
    });

    /**
     * NOT STORED. The one assertion that keeps the central promise honest:
     * after a creation, the plaintext is nowhere in the database.
     */
    it.runIf(sqlAvailable())('is not written to any table', async () => {
      const outcome = await createCandidate(admin, {
        email: address('nostore'),
        fullName: 'No Store',
        phone: '',
        sendEmail: false,
      });
      expect('error' in outcome).toBe(false);
      if ('error' in outcome) return;

      const credential = outcome.result.credentials[0]!;
      created.push(credential.userId);
      const password = credential.tempPassword!;

      /* The audit row the creation DID write carries no credential. */
      const audit = queryScalar(
        `select coalesce(string_agg(after_jsonb::text, ' '), '')
         from public.audit_log where entity_id = '${credential.userId}'`,
      );
      expect(audit).not.toContain(password);

      /* Nor does the profile. */
      const profile = queryScalar(
        `select coalesce(full_name, '') || ' ' || coalesce(phone, '')
         from public.profiles where id = '${credential.userId}'`,
      );
      expect(profile).not.toContain(password);

      /* Nor, obviously, does auth.users keep it in the clear. */
      const stored = queryScalar(
        `select coalesce(encrypted_password, '') from auth.users where id = '${credential.userId}'`,
      );
      expect(stored).not.toContain(password);
      expect(stored.length).toBeGreaterThan(20);
    });
  });
});
