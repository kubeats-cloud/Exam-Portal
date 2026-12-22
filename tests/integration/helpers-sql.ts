import { execFileSync } from 'node:child_process';

/**
 * Raw catalog access for the security-posture guards.
 *
 * ## Why this exists at all
 *
 * The brief for the hardening pass asks for EXHAUSTIVE proof: not "these
 * fifteen functions refuse anon" but "no function anywhere is reachable by anon
 * or by PUBLIC". That is a question about `pg_proc` and `has_function_privilege`
 * across every row, and PostgREST deliberately exposes no way to ask it — there
 * is no arbitrary-SQL RPC in this schema and adding one would be a new surface
 * to secure in order to audit the surfaces.
 *
 * So the guard asks Postgres directly, through `psql` inside the local
 * container — the same mechanism `scripts/db-rollback.mjs` has used since
 * Pass 0, including the same container discovery, so there is one answer to
 * "how does our tooling reach the database".
 *
 * ## What it is NOT
 *
 * Not a route into the application. Nothing here ships: it is a test helper
 * that shells out to a container that only exists on a developer's machine and
 * in CI. The suite SKIPS rather than fails when the container is absent, which
 * is why `sqlAvailable()` is separate from `querySql()`.
 */

let cachedContainer: string | null | undefined;

/** The running local Postgres container, or null when there is not one. */
export function dbContainer(): string | null {
  if (cachedContainer !== undefined) return cachedContainer;

  try {
    const out = execFileSync(
      'docker',
      ['ps', '--filter', 'name=supabase_db_', '--format', '{{.Names}}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    cachedContainer = out.split('\n').filter(Boolean)[0] ?? null;
  } catch {
    cachedContainer = null;
  }

  return cachedContainer;
}

export function sqlAvailable(): boolean {
  return dbContainer() !== null;
}

/**
 * Runs read-only SQL and returns the rows, pipe-separated, already split.
 *
 * `-tA -F'|'` gives tuples-only, unaligned output with a known separator, which
 * is what makes the result parseable without a driver. Every query in the guard
 * suite is a catalog read, so the lack of parameter binding is not a risk — but
 * nothing here ever interpolates a value that did not come from this repository,
 * and that is the rule to keep.
 */
export function querySql(sql: string): string[][] {
  const container = dbContainer();
  if (container === null) throw new Error('no supabase_db_* container is running');

  const out = execFileSync(
    'docker',
    ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-tA', '-F|', '-v', 'ON_ERROR_STOP=1', '-c', sql],
    { encoding: 'utf8' },
  );

  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split('|'));
}

/** A single scalar, for the many `select count(*)` guards. */
export function queryScalar(sql: string): string {
  const rows = querySql(sql);
  return rows[0]?.[0] ?? '';
}

/**
 * Removes a fixture bank and its questions from the local test database.
 *
 * `question_versions` refuses every DELETE, so an ordinary cleanup leaves the
 * rows behind; for a bank of thousands that adds up on every run. Triggers are
 * off for this one transaction only. No exam may still point into the bank.
 */
export function dropFixtureBank(bankId: string): void {
  if (!/^[0-9a-f-]{36}$/.test(bankId)) throw new Error('not a bank id');
  querySql(`
    begin;
    set local session_replication_role = replica;
    delete from public.question_versions v using public.questions q
     where q.id = v.question_id and q.bank_id = '${bankId}';
    delete from public.questions where bank_id = '${bankId}';
    delete from public.question_banks where id = '${bankId}';
    commit;`);
}
