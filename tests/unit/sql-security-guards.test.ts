import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Mechanical guard against the two Pass 3 traps that Pass 4 found and Pass 5 is
 * required to keep closed (docs/PASS-4-VERIFICATION.md §3.1, §3.2).
 *
 *   **Trap 1 — `current_user` inside a SECURITY DEFINER function.**
 *   It is the function's OWNER, not the caller: `postgres` for everybody. Every
 *   "only the worker may do this" guard written that way passed for anyone who
 *   could reach the function. `app.is_system_caller()` is the replacement.
 *
 *   **Trap 2 — `revoke … from public` is not enough on Supabase, and neither is
 *   `revoke … from anon` on its own.**
 *   The stack's default privileges grant EXECUTE on every new public function to
 *   `anon` and `authenticated` BY NAME, and SQL's own default grants it to
 *   PUBLIC. A function needs BOTH revokes; either alone leaves a path in. (The
 *   `from public` half is what this migration shipped without at first — every
 *   new Pass 5 function was anon-callable until `has_function_privilege` was
 *   actually asked.)
 *
 * This reads the migrations the way Postgres applies them: in order, keeping the
 * LAST definition of each function. A guard that merely grepped every file would
 * flag the Pass 3 body of `finalize_attempt()` for ever, even though migration
 * 0008 replaces it — and would then have to be suppressed, which is how a guard
 * stops guarding.
 *
 * The live counterpart is in tests/integration/integrity-invigilation.test.ts,
 * which asks the database itself: `has_function_privilege('anon', …)` over every
 * function in `public` must be zero. This one fails at review time; that one
 * fails against a real schema. Both matter, and neither replaces the other.
 */

const MIGRATIONS = join(process.cwd(), 'supabase', 'migrations');

function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS)
    .filter((name) => /^\d+_.*\.sql$/.test(name))
    .sort()
    .map((name) => join(MIGRATIONS, name));
}

/** Strips line and block comments so the guard polices SQL, not the prose. */
function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
}

interface FunctionDef {
  /** `public.finalize_attempt` or `app.is_system_caller`. */
  qualifiedName: string;
  schema: string;
  name: string;
  body: string;
  file: string;
}

/**
 * Every `create or replace function` block, in file order, with its body.
 *
 * The body runs to the closing dollar-quote, so a function containing a
 * semicolon-laden PL/pgSQL block is one definition rather than twenty.
 */
function functionDefinitions(sql: string, file: string): FunctionDef[] {
  const out: FunctionDef[] = [];
  const header = /create\s+or\s+replace\s+function\s+(app|public)\.([a-z0-9_]+)\s*\(/gi;

  let match: RegExpExecArray | null;
  while ((match = header.exec(sql)) !== null) {
    const schema = (match[1] ?? '').toLowerCase();
    const name = (match[2] ?? '').toLowerCase();
    const rest = sql.slice(match.index);

    // The body is delimited by a matching pair of dollar quotes ($fn$ … $fn$).
    const quote = /\$([A-Za-z_]*)\$/.exec(rest);
    let body = '';
    if (quote) {
      const tag = quote[0];
      const start = rest.indexOf(tag);
      const end = rest.indexOf(tag, start + tag.length);
      body = end === -1 ? rest.slice(start) : rest.slice(start, end + tag.length);
    }

    out.push({ qualifiedName: `${schema}.${name}`, schema, name, body, file });
  }

  return out;
}

/** The schema as applied: the last definition of each function wins. */
function appliedFunctions(): Map<string, FunctionDef> {
  const applied = new Map<string, FunctionDef>();

  for (const file of migrationFiles()) {
    const sql = stripComments(readFileSync(file, 'utf8'));
    for (const definition of functionDefinitions(sql, basename(file))) {
      applied.set(definition.qualifiedName, definition);
    }
  }

  return applied;
}

const ALL_SQL = migrationFiles()
  .map((file) => ({ file: basename(file), sql: stripComments(readFileSync(file, 'utf8')) }));

describe('the Pass 3 current_user trap stays closed', () => {
  const applied = appliedFunctions();

  it('reads a meaningful number of function definitions', () => {
    expect(applied.size).toBeGreaterThan(25);
  });

  it('no function in the APPLIED schema authorises with current_user', () => {
    const offenders = [...applied.values()]
      .filter((definition) => /\bcurrent_user\b/i.test(definition.body))
      .map((definition) => `${definition.qualifiedName} (last defined in ${definition.file})`);

    expect(
      offenders,
      'current_user inside a SECURITY DEFINER function is the function OWNER, not the ' +
        'caller, so it enforces nothing. Use app.is_system_caller() or an explicit ' +
        'role predicate.',
    ).toEqual([]);
  });

  it('app.is_system_caller() exists and reads the JWT claim, not current_user', () => {
    const definition = applied.get('app.is_system_caller');
    expect(definition, 'app.is_system_caller() must exist — every system guard depends on it').toBeDefined();
    expect(definition?.body).toContain('request.jwt.claims');
    expect(definition?.body).toMatch(/\bsession_user\b/);
    expect(definition?.body).not.toMatch(/\bcurrent_user\b/);
  });

  it('every system-only guard uses the predicate rather than rolling its own', () => {
    // These are the functions that must only answer to the worker or a migration.
    const systemOnly = [
      'public.suspend_attempt',
      'public.login_throttle_state',
      'public.login_throttle_fail',
      'public.login_throttle_reset',
      'public.record_login_lock',
      'public.get_attempt_grading_inputs',
      'public.apply_attempt_grade',
      // Pass 9 (BUILD-SPEC §15.1): the retention machinery. Retention must not
      // be triggerable — or suppressible — with anybody's session credentials.
      'public.purge_expired_captures',
      'public.claim_storage_purge',
      'public.complete_storage_purge',
      // Pass 10 (BUILD-SPEC §14): a section locking on time is a server
      // decision, exactly as a Pass 5 suspension is.
      'public.lock_due_sections',
      /**
       * Pass 11 (BUILD-SPEC §14). The SSO functions run DURING a login, when
       * there is no session to authorise against — so they cannot be
       * ownership-checked and must instead be unreachable from a session. A
       * Safe Exam Browser verdict is the server's for the same reason a Pass 5
       * suspension is: a session that could write one could write itself an
       * acceptance.
       */
      'public.record_seb_decision',
      'public.sso_user_for_subject',
      'public.provision_sso_identity',
      'public.sso_role_mappings_for',
    ];

    for (const name of systemOnly) {
      const definition = applied.get(name);
      expect(definition, `${name} should exist`).toBeDefined();
      expect(definition?.body, `${name} must guard with app.is_system_caller()`).toContain(
        'app.is_system_caller()',
      );
    }
  });
});

describe('the Pass 3 grant trap stays closed', () => {
  /** `public.foo` → true when some migration revokes it from the role. */
  function revokedFrom(name: string, role: 'public' | 'anon' | 'authenticated'): boolean {
    const bare = name.replace(/^public\./, '');
    for (const { sql } of ALL_SQL) {
      const pattern = new RegExp(
        `revoke\\s+all\\s+on\\s+function\\s+public\\.${bare}\\s*\\([^)]*\\)\\s*\\n?\\s*from\\s+([^;]+);`,
        'gi',
      );
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(sql)) !== null) {
        const roles = (match[1] ?? '').toLowerCase();
        if (new RegExp(`\\b${role}\\b`).test(roles)) return true;
      }
    }
    return false;
  }

  const publicFunctions = [...appliedFunctions().values()].filter((d) => d.schema === 'public');

  it('finds the public API surface', () => {
    expect(publicFunctions.length).toBeGreaterThan(15);
  });

  it.each(publicFunctions.map((d) => d.qualifiedName))(
    '%s is revoked from BOTH the PUBLIC pseudo-role and anon',
    (name) => {
      expect(
        revokedFrom(name, 'public'),
        `${name} keeps SQL's implicit PUBLIC grant, so anon can reach it through PUBLIC. ` +
          'Add `revoke all on function … from public, anon;`.',
      ).toBe(true);

      expect(
        revokedFrom(name, 'anon'),
        `${name} keeps Supabase's named anon grant — default privileges grant EXECUTE on ` +
          'every new public function to anon. Add `revoke all on function … from public, anon;`.',
      ).toBe(true);
    },
  );

  it('nothing in the migrations grants execute to anon', () => {
    const offenders: string[] = [];
    for (const { file, sql } of ALL_SQL) {
      const pattern = /grant\s+execute\s+on\s+function\s+[^;]*?\bto\s+([^;]+);/gi;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(sql)) !== null) {
        if (/\banon\b/i.test(match[1] ?? '')) offenders.push(`${file}: ${match[0].slice(0, 120)}`);
      }
    }
    expect(offenders, 'no RPC in this system is meant to be callable without a session').toEqual(
      [],
    );
  });

  it('the Pass 5 worker-only functions are revoked from authenticated too', () => {
    const workerOnly = [
      'public.suspend_attempt',
      'public.login_throttle_state',
      'public.login_throttle_fail',
      'public.login_throttle_reset',
      'public.record_login_lock',
      'public.purge_expired_captures',
      'public.claim_storage_purge',
      'public.complete_storage_purge',
      // Pass 10: the per-section expiry path.
      'public.due_sections',
      'public.lock_due_sections',
      // Pass 11: the SSO identity layer and the SEB verdict.
      'public.record_seb_decision',
      'public.sso_user_for_subject',
      'public.provision_sso_identity',
      'public.sso_role_mappings_for',
    ];

    for (const name of workerOnly) {
      expect(
        revokedFrom(name, 'authenticated'),
        `${name} is a server-side decision and must not be callable from a session`,
      ).toBe(true);
    }
  });
});

describe('every migration ships a rollback', () => {
  it('each forward file has a matching .down.sql', () => {
    const rollbacks = new Set(readdirSync(join(MIGRATIONS, 'rollback')));
    const missing = migrationFiles()
      .map((file) => basename(file, '.sql'))
      .filter((stem) => !rollbacks.has(`${stem}.down.sql`));

    expect(missing, 'docs/BUILD-SPEC.md §13: migrations are versioned, forward AND back').toEqual(
      [],
    );
  });
});

/**
 * A table's grants must be WRITTEN DOWN, not inherited.
 *
 * Migration 0001 created seven tables and issued revokes only, leaving the
 * positive half of their privileges to Supabase's
 * `alter default privileges … grant all on tables to anon, authenticated,
 * service_role`. Under `supabase db reset` that configuration applies and the
 * grants appear, which is why fifteen passes of integration tests — including
 * the live posture guards — never saw a problem. Apply the same files by hand
 * in the hosted SQL Editor and it does not: those seven tables come up with no
 * DML grant at all, `select … from public.profiles` as `authenticated` fails
 * with 42501 before RLS is consulted, and every login reports "Signed in but no
 * profile row exists".
 *
 * Every migration from 0002 onward happened to grant explicitly, so the blast
 * radius was exactly 0001 plus one table in 0014. This guard is what makes that
 * an invariant rather than a habit: a `create table` in `public` must be
 * followed, somewhere in the migration set, by an explicit GRANT naming it, or
 * by an explicit REVOKE ALL naming it — the second being how this schema says
 * "this table is reachable through SECURITY DEFINER functions only".
 *
 * Silence is the one thing a table may not say about its own privileges.
 *
 * ## The hole this guard had, and the second assertion that closes it
 *
 * "An explicit GRANT or REVOKE ALL naming the table" was satisfied by
 * `revoke all on public.attempts from anon, authenticated` — which says nothing
 * whatever about `service_role`. So the guard was green while twenty-eight
 * tables left that role's privileges to the same Supabase default, and a
 * hand-applied hosted database gave the worker REFERENCES, TRIGGER and TRUNCATE
 * and no DML: `permission denied for table attempts` on pre-create and
 * auto-submit, `permission denied for table schedule_analytics` on the analytics
 * job, and nothing wrong anywhere in the request path, which runs as
 * `authenticated`.
 *
 * The rule is therefore per ROLE, not per table: each table must be named by a
 * statement that also names `service_role`. See migration 0021.
 */
describe('a table never relies on default privileges', () => {
  const sql = migrationFiles()
    .map((file) => stripComments(readFileSync(file, 'utf8')))
    .join('\n')
    .replace(/\s+/g, ' ');

  const created = [
    ...sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?public\.([a-z0-9_]+)/gi),
  ].map((m) => (m[1] ?? '').toLowerCase());

  it('finds the tables to check', () => {
    // A regex that silently matched nothing would make every assertion below
    // pass. Pass 15 shipped the tables; the count is a floor, not a fixture.
    expect(created.length).toBeGreaterThanOrEqual(30);
    expect(created).toContain('profiles');
  });

  it.each([...new Set(created)].sort())(
    'public.%s states its own privileges',
    (table) => {
      const granted = new RegExp(
        `grant\\s+[a-z0-9_,()\\s]+\\s+on\\s+public\\.${table}\\s+to\\s`,
        'i',
      ).test(sql);
      const revokedWholesale = new RegExp(
        `revoke\\s+all\\s+on\\s+public\\.${table}\\s+from\\s`,
        'i',
      ).test(sql);

      expect(
        granted || revokedWholesale,
        `public.${table} has neither an explicit GRANT nor an explicit REVOKE ALL. ` +
          'Its privileges therefore come from Supabase default privileges, which ' +
          'do not apply when the migrations are run by hand in the hosted SQL ' +
          'Editor. State them (see migration 0019).',
      ).toBe(true);
    },
  );

  it.each([...new Set(created)].sort())(
    'public.%s states its privileges for service_role by name',
    (table) => {
      // `to authenticated, service_role` and `from anon, service_role` both
      // count: the role list is what matters, not which keyword introduces it.
      const named = new RegExp(
        `(?:grant|revoke)\\s+[a-z0-9_,()\\s]+\\s+on\\s+public\\.${table}\\s+` +
          `(?:to|from)\\s+[a-z_0-9,\\s]*service_role`,
        'i',
      ).test(sql);

      expect(
        named,
        `public.${table} is never named by a GRANT or REVOKE that also names ` +
          'service_role, so the worker\'s privileges on it come from Supabase ' +
          'default privileges — which do not apply to a database whose ' +
          'migrations were applied by hand. State them (see migration 0021).',
      ).toBe(true);
    },
  );
});
