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
