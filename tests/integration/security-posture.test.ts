import { describe, expect, it } from 'vitest';
import { querySql, queryScalar, sqlAvailable } from './helpers-sql';

/**
 * The security-hardening pass's mechanical guards, asked of the LIVE database.
 *
 * Every assertion here is a class of defect that this codebase has either
 * already shipped once or come within one careless migration of shipping. The
 * point is not to re-prove today's state — the audit did that by hand — but to
 * make tomorrow's regression fail a test instead of an exam.
 *
 * ## Why live SQL rather than reading the migrations
 *
 * `tests/unit/sql-security-guards.test.ts` reads the migration files, and it is
 * worth having. It is also the guard that PASSED while every function in the
 * schema was anon-callable (Pass 5): the SQL said `revoke … from anon`, which
 * is true and insufficient, because SQL's implicit grant to PUBLIC is a
 * separate thing. Only `has_function_privilege` noticed.
 *
 * So: the static guard checks what we wrote, and this one checks what Postgres
 * actually did. Neither replaces the other.
 *
 * Skips when no local database container is running, which is the same
 * condition every other integration suite skips on.
 */

const describeDb = sqlAvailable() ? describe : describe.skip;

describeDb('security posture · function callability', () => {
  /**
   * The headline guarantee. Exhaustive by construction: it counts rows in
   * `pg_proc` rather than naming functions, so a function added next year is
   * covered the day it is created.
   */
  it.each(['public', 'app'])('no function in %s is executable by anon', (schema) => {
    const rows = querySql(`
      select p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = '${schema}' and has_function_privilege('anon', p.oid, 'execute')
      order by p.proname;
    `);
    expect(rows.flat(), `anon can execute these in ${schema}`).toEqual([]);
  });

  /**
   * The SECOND trap, and the one that is easy to miss: revoking the named
   * `anon` grant leaves SQL's implicit grant to the PUBLIC pseudo-role intact,
   * and PUBLIC includes anon. Pass 5 shipped exactly this mistake.
   */
  it.each(['public', 'app'])('no function in %s is executable by PUBLIC', (schema) => {
    const rows = querySql(`
      select p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = '${schema}' and has_function_privilege('public', p.oid, 'execute')
      order by p.proname;
    `);
    expect(rows.flat(), `PUBLIC can execute these in ${schema}`).toEqual([]);
  });

  it('anon cannot even name the app schema', () => {
    expect(queryScalar(`select has_schema_privilege('anon','app','usage')::text;`)).toBe('false');
  });

  /**
   * The RLS helpers MUST stay executable by `authenticated`: a policy that
   * calls `app.can_read_bank()` is evaluated as the caller, so revoking it
   * would not fail closed — it would fail with a permission error on every
   * read. This guard is here so a future "tighten everything" change cannot
   * quietly take the application down.
   */
  it('the app RLS helpers are still executable by authenticated', () => {
    const count = Number(
      queryScalar(`
        select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and has_function_privilege('authenticated', p.oid, 'execute');
      `),
    );
    expect(count).toBeGreaterThan(30);
  });
});

describeDb('security posture · SECURITY DEFINER', () => {
  /**
   * The Pass 4 hole. Inside a DEFINER function `current_user` is the function's
   * OWNER, so `current_user = 'service_role'` is a guard that is inert and
   * reads as if it were not. `app.is_system_caller()` is the correct test.
   */
  it('no SECURITY DEFINER function uses current_user', () => {
    const rows = querySql(`
      select n.nspname || '.' || p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','app') and p.prosecdef
        and p.prosrc ~* '\\mcurrent_user\\M'
      order by 1;
    `);
    expect(rows.flat(), 'current_user inside a DEFINER function authorises nothing').toEqual([]);
  });

  /**
   * A DEFINER function with a mutable `search_path` can be hijacked by anything
   * that can create an object in a schema it searches. Pinning it is the
   * standard mitigation and all 133 do; this fails the day one does not.
   */
  it('every SECURITY DEFINER function pins search_path', () => {
    const rows = querySql(`
      select n.nspname || '.' || p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in ('public','app') and p.prosecdef
        and (p.proconfig is null
             or not exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%'))
      order by 1;
    `);
    expect(rows.flat(), 'these DEFINER functions have a mutable search_path').toEqual([]);
  });

  /** And no session role may create the objects such a hijack would need. */
  it.each(['anon', 'authenticated'])('%s cannot create objects in public', (role) => {
    expect(queryScalar(`select has_schema_privilege('${role}','public','create')::text;`)).toBe(
      'false',
    );
  });
});

describeDb('security posture · RLS coverage', () => {
  it('every table in public has row-level security enabled', () => {
    const rows = querySql(`
      select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
      order by 1;
    `);
    expect(rows.flat(), 'these tables have RLS switched off').toEqual([]);
  });

  /**
   * A table with RLS and no policy denies everything, which is a legitimate
   * design — Pass 6's `import_draft_files`, Pass 8's `capture_tokens`, Pass 11's
   * `exam_seb_configs`. What must never happen is such a table ALSO carrying a
   * grant: the grant is what a future policy would act on.
   */
  it('no zero-policy table grants anything to anon or authenticated', () => {
    const rows = querySql(`
      select c.relname
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (select count(*) from pg_policy p where p.polrelid = c.oid) = 0
        and (has_table_privilege('anon', c.oid, 'select')
          or has_table_privilege('anon', c.oid, 'insert')
          or has_table_privilege('authenticated', c.oid, 'select')
          or has_table_privilege('authenticated', c.oid, 'insert')
          or has_table_privilege('authenticated', c.oid, 'update')
          or has_table_privilege('authenticated', c.oid, 'delete'))
      order by 1;
    `);
    expect(rows.flat(), 'a deny-all table must not also be granted').toEqual([]);
  });

  it('anon holds no table privilege anywhere in public', () => {
    const rows = querySql(`
      select c.relname
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (has_table_privilege('anon', c.oid, 'select')
          or has_table_privilege('anon', c.oid, 'insert')
          or has_table_privilege('anon', c.oid, 'update')
          or has_table_privilege('anon', c.oid, 'delete'))
      order by 1;
    `);
    expect(rows.flat(), 'anon must reach no table at all').toEqual([]);
  });
});

describeDb('security posture · secret columns', () => {
  /**
   * Pass 1's central guarantee, and Pass 8's and Pass 12's and Pass 15's: the
   * answer key is protected by a MISSING GRANT, so no query can be careless
   * enough to return it. `rubric_jsonb` is the same bargain for marking
   * guidance.
   */
  it.each(['answer_key_jsonb', 'rubric_jsonb'])(
    'authenticated cannot SELECT question_versions.%s',
    (column) => {
      expect(
        queryScalar(
          `select has_column_privilege('authenticated','public.question_versions','${column}','select')::text;`,
        ),
      ).toBe('false');
    },
  );

  /** INSERT must survive, or authoring breaks. */
  it.each(['answer_key_jsonb', 'rubric_jsonb'])(
    'authenticated can still INSERT question_versions.%s',
    (column) => {
      expect(
        queryScalar(
          `select has_column_privilege('authenticated','public.question_versions','${column}','insert')::text;`,
        ),
      ).toBe('true');
    },
  );
});

describeDb('security posture · storage', () => {
  /**
   * Every bucket in this system is private and policy-less by design: the only
   * way in is a server-side upload, and the only way out is a signed URL this
   * application mints after authorising the request itself (Passes 7, 8, 9).
   *
   * That design is load-bearing for candidate PHOTOGRAPHS, and nothing in the
   * repository was checking it. One permissive policy added through Studio and
   * every proctoring capture becomes readable by any signed-in user.
   */
  it('every bucket is private', () => {
    const rows = querySql(`select id from storage.buckets where public order by id;`);
    expect(rows.flat(), 'these buckets are PUBLIC').toEqual([]);
  });

  it('the three expected buckets exist and are the only ones', () => {
    const rows = querySql(`select id from storage.buckets order by id;`);
    expect(rows.flat()).toEqual(['answer-artifacts', 'proctor-captures', 'question-media']);
  });

  it('storage.objects has RLS enabled', () => {
    expect(
      queryScalar(`
        select c.relrowsecurity::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'storage' and c.relname = 'objects';
      `),
    ).toBe('true');
  });

  /**
   * Zero policies is what makes the grants on `storage.objects` harmless. If a
   * policy is ever added it must be reviewed deliberately — hence a failing
   * test rather than a cleverer assertion that tries to judge the policy.
   */
  it.each(['objects', 'buckets'])('storage.%s has no RLS policy', (table) => {
    const rows = querySql(`
      select pol.polname from pg_policy pol join pg_class c on c.oid = pol.polrelid
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'storage' and c.relname = '${table}' order by 1;
    `);
    expect(
      rows.flat(),
      'a storage policy would make private buckets session-reachable; review it deliberately',
    ).toEqual([]);
  });
});

describeDb('security posture · append-only audit', () => {
  it('authenticated may read and append to audit_log, never change it', () => {
    const [row] = querySql(`
      select has_table_privilege('authenticated','public.audit_log','select')::text,
             has_table_privilege('authenticated','public.audit_log','insert')::text,
             has_table_privilege('authenticated','public.audit_log','update')::text,
             has_table_privilege('authenticated','public.audit_log','delete')::text;
    `);
    expect(row).toEqual(['true', 'true', 'false', 'false']);
  });

  it('not even service_role may UPDATE or DELETE audit_log', () => {
    const [row] = querySql(`
      select has_table_privilege('service_role','public.audit_log','update')::text,
             has_table_privilege('service_role','public.audit_log','delete')::text;
    `);
    expect(row).toEqual(['false', 'false']);
  });

  it.each(['audit_log', 'question_versions'])(
    '%s carries the no-update / no-delete / no-truncate triggers',
    (table) => {
      const rows = querySql(`
        select t.tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where c.relname = '${table}' and not t.tgisinternal order by 1;
      `);
      const names = rows.flat();
      expect(names).toContain(`${table}_no_update`);
      expect(names).toContain(`${table}_no_delete`);
      expect(names).toContain(`${table}_no_truncate`);
    },
  );

  /**
   * The grants above are the first layer. This is the second, asked
   * empirically as the STRONGEST role there is: a superuser bypasses grants and
   * RLS, and is still refused by the trigger.
   */
  it('an UPDATE on audit_log is refused even for a superuser', () => {
    expect(() =>
      querySql(`update public.audit_log set action = action where true;`),
    ).toThrow(/append-only/i);
  });
});

/**
 * The grants migration 0001 left to Supabase's default privileges.
 *
 * 0001 §6 issued revokes only and let
 * `alter default privileges … grant all on tables to anon, authenticated,
 * service_role` supply the positive half. Under `supabase db reset` that
 * applies and everything works, which is why the suites above have been green
 * for fifteen passes. Applied by hand in the hosted SQL Editor it does not, and
 * the seven tables 0001 creates come up with no DML grant at all: a candidate's
 * `select … from public.profiles` then fails with 42501 before RLS is
 * consulted, and the portal reports "Signed in but no profile row exists" to
 * every single login.
 *
 * `tests/unit/sql-security-guards.test.ts` now refuses a `create table` with no
 * explicit GRANT or REVOKE ALL beside it, which catches the omission at review
 * time. This asks Postgres what it actually did — the same pairing, and the
 * same reason, as the function-callability guards at the top of this file.
 *
 * The expectation is derived from the RLS policies, not from the defaults: a
 * privilege no policy could ever use is not granted. `user_roles` and
 * `cohort_members` have no UPDATE policy and therefore no UPDATE grant, which
 * is the one place migration 0019 is narrower than what the default handed out.
 */
describeDb('security posture · core table grants', () => {
  /** [table, role, privilege, expected] — the whole intended matrix. */
  const MATRIX: ReadonlyArray<readonly [string, string, string, boolean]> = [
    // orgs: orgs_select_own_org, orgs_update_by_admin. Provisioned out of band.
    ['orgs', 'authenticated', 'select', true],
    ['orgs', 'authenticated', 'insert', false],
    ['orgs', 'authenticated', 'update', true],
    ['orgs', 'authenticated', 'delete', false],
    // profiles: read own / org admin. Written by the auth trigger; UPDATE is
    // column-level, asserted separately below.
    ['profiles', 'authenticated', 'select', true],
    ['profiles', 'authenticated', 'insert', false],
    ['profiles', 'authenticated', 'update', false],
    ['profiles', 'authenticated', 'delete', false],
    // roles: reference data, read by anyone signed in, written by nobody.
    ['roles', 'authenticated', 'select', true],
    ['roles', 'authenticated', 'insert', false],
    ['roles', 'authenticated', 'update', false],
    ['roles', 'authenticated', 'delete', false],
    ['roles', 'service_role', 'select', true],
    ['roles', 'service_role', 'insert', false],
    ['roles', 'service_role', 'update', false],
    ['roles', 'service_role', 'delete', false],
    // user_roles: own + org-admin management. No UPDATE policy, no UPDATE grant.
    ['user_roles', 'authenticated', 'select', true],
    ['user_roles', 'authenticated', 'insert', true],
    ['user_roles', 'authenticated', 'update', false],
    ['user_roles', 'authenticated', 'delete', true],
    // cohorts: org-wide read, staff write. All four verbs are policied.
    ['cohorts', 'authenticated', 'select', true],
    ['cohorts', 'authenticated', 'insert', true],
    ['cohorts', 'authenticated', 'update', true],
    ['cohorts', 'authenticated', 'delete', true],
    // cohort_members: own membership + staff. No UPDATE policy.
    ['cohort_members', 'authenticated', 'select', true],
    ['cohort_members', 'authenticated', 'insert', true],
    ['cohort_members', 'authenticated', 'update', false],
    ['cohort_members', 'authenticated', 'delete', true],
    // service_role bypasses RLS but still needs the grant. The worker and every
    // SECURITY INVOKER service path depend on these.
    ['orgs', 'service_role', 'select', true],
    ['profiles', 'service_role', 'select', true],
    ['profiles', 'service_role', 'update', true],
    ['user_roles', 'service_role', 'select', true],
    ['user_roles', 'service_role', 'insert', true],
    ['cohorts', 'service_role', 'select', true],
    ['cohort_members', 'service_role', 'select', true],
    // exam_seb_configs (0014) is unreachable from a session and read directly by
    // the service client on every SEB-gated request. A missing grant there is
    // SILENT: the read ignores its error and SEB reads as "no key configured".
    ['exam_seb_configs', 'authenticated', 'select', false],
    ['exam_seb_configs', 'service_role', 'select', true],
  ];

  it('every core table carries exactly the grants its policies need', () => {
    /*
      FOUR COLUMNS, not one concatenated string.

      `querySql` runs psql with `-F|` and splits every line on that separator,
      so a single cell built as `'orgs|authenticated|select|' || …` arrives
      already shredded: `row[0]` is `orgs`, `lastIndexOf('|')` is -1, and every
      lookup below misses. The matrix then reported all 41 pairs as wrong —
      including the ones it wanted FALSE — which is the shape of a lookup
      failure rather than of a grant failure, and is how this was found. Let the
      separator do the splitting it is there for.
    */
    const probes = MATRIX.map(
      ([table, role, priv]) =>
        `select '${table}' as t, '${role}' as r, '${priv}' as p, ` +
        `has_table_privilege('${role}', 'public.${table}', '${priv}')::text as granted`,
    ).join(' union all ');

    const actual = new Map(
      querySql(`${probes};`).map(
        (row) => [`${row[0]}|${row[1]}|${row[2]}`, row[3] === 'true'] as const,
      ),
    );

    const wrong = MATRIX.filter(
      ([table, role, priv, want]) => actual.get(`${table}|${role}|${priv}`) !== want,
    ).map(([table, role, priv, want]) => `${role} ${want ? 'needs' : 'must not have'} ${priv} on ${table}`);

    expect(wrong, 'see migration 0019 and scripts/sql/restore-core-grants.sql').toEqual([]);
  });

  it('profiles UPDATE is two columns, not a table', () => {
    const [row] = querySql(`
      select
        has_column_privilege('authenticated','public.profiles','full_name','update')::text,
        has_column_privilege('authenticated','public.profiles','status','update')::text,
        has_column_privilege('authenticated','public.profiles','org_id','update')::text,
        has_column_privilege('authenticated','public.profiles','id','update')::text;
    `);
    // A candidate edits their display name and nothing else. `org_id` is the
    // authorisation root for every policy in the schema.
    expect(row).toEqual(['true', 'true', 'false', 'false']);
  });

  /**
   * Migration 0020 adds `cohorts.status` and issues NO grant, on the claim that
   * 0001/0019 granted at TABLE level so a new column is covered.
   *
   * That claim is exactly the sort that is true until it is not — `profiles`
   * above is the counter-example in this very schema, where UPDATE is
   * column-level and a new column would arrive unwritable. So it is asked of
   * Postgres rather than reasoned about, and a future migration that switches
   * `cohorts` to column-level privileges fails here instead of silently making
   * the archive control a no-op.
   */
  it('a column added to cohorts is covered by the table grant, with no grant of its own', () => {
    const [row] = querySql(`
      select
        has_column_privilege('authenticated','public.cohorts','status','select')::text,
        has_column_privilege('authenticated','public.cohorts','status','update')::text,
        has_column_privilege('authenticated','public.cohorts','status','insert')::text,
        has_column_privilege('anon','public.cohorts','status','select')::text;
    `);
    expect(row).toEqual(['true', 'true', 'true', 'false']);
  });
});

/**
 * The same defect, one role further on — `service_role`, every public table.
 *
 * The block above was written for the login failure, so its matrix covers the
 * seven tables 0001 creates plus `exam_seb_configs`, on migration 0019's
 * finding that the blast radius was "exactly the seven tables 0001 creates and
 * nothing else, because 0002 onward all grant explicitly".
 *
 * That finding is true of `authenticated` and FALSE of `service_role`. From
 * 0002 to 0015 the pattern was `revoke all … from anon, authenticated` plus
 * `grant … to authenticated`, with `service_role` left to Supabase's
 * `alter default privileges`. Twenty-eight tables therefore came up with
 * REFERENCES, TRIGGER and TRUNCATE and NO DML on a hand-applied hosted
 * database, and the worker — the only `service_role` client there is — failed
 * with `permission denied for table attempts` on pre-create and auto-submit and
 * `permission denied for table schedule_analytics` on the analytics job.
 *
 * Nothing in the request path noticed, because the request path runs as
 * `authenticated`: the portal looked healthy while exam day had no pre-created
 * papers, no auto-submit and no analytics. Migration 0021 states the grants per
 * table; this is what asks Postgres whether it did them.
 *
 * ## Why it enumerates the schema instead of listing tables
 *
 * The hardening pass's own lesson — "ask the database, exhaustively, not by
 * name". A matrix of 43 tables can only ever prove something about those 43, so
 * the second test below asserts that the matrix and `pg_class` name the SAME
 * set: a table added next year fails this suite on the day it is created,
 * rather than on the day a worker job needs it.
 */
describeDb('security posture · service_role table grants', () => {
  /**
   * [table, select, insert, update, delete] — the whole intended matrix, and
   * the exact content of migration 0021 plus the explicit grants 0001/0011/0012
   * and 0019 already carried.
   *
   * `false` is never an oversight here. `service_role` bypasses RLS, so a verb
   * withheld from it is withheld on purpose and is restated beside the table.
   */
  const SERVICE_MATRIX: ReadonlyArray<
    readonly [string, boolean, boolean, boolean, boolean]
  > = [
    // 0001 / 0019 — core identity. `roles` is reference data written by nobody;
    // `audit_log` is append-only for everyone, service_role included.
    ['orgs', true, true, true, true],
    ['profiles', true, true, true, true],
    ['roles', true, false, false, false],
    ['user_roles', true, true, true, true],
    ['cohorts', true, true, true, true],
    ['cohort_members', true, true, true, true],
    ['audit_log', true, true, false, false],
    // 0002 — question bank. `question_versions` is append-only: author a new
    // version, never edit one. Its SELECT is table-level for service_role and
    // therefore includes the answer key, which is correct — the column-level
    // grant that hides the key is `authenticated`'s, and grading is server-side.
    ['question_banks', true, true, true, true],
    ['questions', true, true, true, true],
    ['question_versions', true, true, false, false],
    ['media_assets', true, true, true, true],
    // 0004 — exam builder. Publishing freezes a version by TRIGGER, not by a
    // missing privilege, so the grant is full DML.
    ['exams', true, true, true, true],
    ['exam_versions', true, true, true, true],
    ['sections', true, true, true, true],
    ['section_rules', true, true, true, true],
    ['schedules', true, true, true, true],
    ['assignments', true, true, true, true],
    ['accommodations', true, true, true, true],
    // 0005 — delivery core. An answer is superseded, never deleted;
    // response_events is a log of what the browser reported.
    ['attempts', true, true, true, true],
    ['attempt_items', true, true, true, true],
    ['responses', true, true, true, false],
    ['response_events', true, true, false, false],
    // 0007 — grading. A re-grade is an UPDATE (apply_attempt_grade() upserts by
    // primary key); release is one-way. Neither is ever a DELETE.
    ['grades', true, true, true, false],
    ['results', true, true, true, false],
    ['result_deliveries', true, true, true, true],
    ['schedule_analytics', true, true, true, true],
    // 0008 — integrity. Append-only, so a signal cannot be edited away after a
    // paper has been ended by it. login_attempts is cleared by
    // login_throttle_reset(), a DEFINER function, so service_role has no DELETE.
    ['integrity_events', true, true, false, false],
    ['invigilator_actions', true, true, false, false],
    ['login_attempts', true, true, true, false],
    // 0009 — imports. Staged bytes are written once and removed once parsed.
    ['import_drafts', true, true, true, true],
    ['import_draft_files', true, true, false, true],
    // 0011 — manual grading.
    ['answer_artifacts', true, true, true, true],
    ['grading_tasks', true, true, true, true],
    ['grader_marks', true, true, true, true],
    ['capture_tokens', true, true, true, true],
    // 0012 — proctoring and identity.
    ['attempt_identity', true, true, true, true],
    ['storage_purge_queue', true, true, true, true],
    // 0013 — section clocks.
    ['attempt_sections', true, true, true, true],
    // 0014 — SEB and SSO. A missing grant on exam_seb_configs is SILENT: the
    // read ignores its error and SEB reads as "no Browser Exam Key configured".
    ['exam_seb_configs', true, true, true, true],
    ['sso_identities', true, true, true, true],
    ['sso_role_mappings', true, true, true, true],
    // 0015 — coding questions.
    ['code_submissions', true, true, true, true],
    ['code_test_results', true, true, true, true],
  ];

  const VERBS = ['select', 'insert', 'update', 'delete'] as const;

  it('every public table carries exactly the service_role grants its code needs', () => {
    // Four columns, not one concatenated string — `querySql` splits on `|`.
    const probes = SERVICE_MATRIX.flatMap(([table]) =>
      VERBS.map(
        (priv) =>
          `select '${table}' as t, '${priv}' as p, ` +
          `has_table_privilege('service_role', 'public.${table}', '${priv}')::text as granted`,
      ),
    ).join(' union all ');

    const actual = new Map(
      querySql(`${probes};`).map((row) => [`${row[0]}|${row[1]}`, row[2] === 'true'] as const),
    );

    const wrong = SERVICE_MATRIX.flatMap(([table, ...want]) =>
      VERBS.flatMap((priv, index) =>
        actual.get(`${table}|${priv}`) === want[index]
          ? []
          : [`service_role ${want[index] ? 'needs' : 'must not have'} ${priv} on ${table}`],
      ),
    );

    expect(
      wrong,
      'see migration 0021 and scripts/sql/restore-service-role-grants.sql',
    ).toEqual([]);
  });

  /**
   * The matrix above is only as good as its coverage, and a list that silently
   * omits a table passes by not looking. Asked of `pg_class` in both
   * directions, so neither an added nor a removed table can go unnoticed.
   */
  it('the matrix names every table in public, and only tables that exist', () => {
    const live = querySql(`
      select c.relname
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
      order by c.relname;
    `).flat();

    const declared = new Set(SERVICE_MATRIX.map(([table]) => table));

    expect(
      live.filter((table) => !declared.has(table)),
      'a public table with no service_role expectation — add it to SERVICE_MATRIX, ' +
        'to scripts/sql/verify-grants.sql section A3 and to ' +
        'scripts/sql/restore-service-role-grants.sql',
    ).toEqual([]);

    expect(
      [...declared].filter((table) => !live.includes(table)).sort(),
      'SERVICE_MATRIX names a table that does not exist',
    ).toEqual([]);
  });

  /**
   * TRUNCATE is a DELETE that no trigger and no policy can see, so for the four
   * append-only tables it has to be withheld as well — and a hand-applied
   * database was reported holding exactly this privilege where it holds no DML
   * at all, which is why it is asserted separately rather than assumed to
   * follow from DELETE.
   */
  it('service_role cannot TRUNCATE an append-only table', () => {
    const appendOnly = [
      'audit_log',
      'question_versions',
      'integrity_events',
      'invigilator_actions',
    ];

    const rows = querySql(
      appendOnly
        .map(
          (table) =>
            `select '${table}' as t, ` +
            `has_table_privilege('service_role', 'public.${table}', 'truncate')::text as granted`,
        )
        .join(' union all ') + ';',
    );

    expect(
      rows.filter((row) => row[1] === 'true').map((row) => row[0]),
      'an append-only table must not be truncatable, by service_role either',
    ).toEqual([]);
  });
});
