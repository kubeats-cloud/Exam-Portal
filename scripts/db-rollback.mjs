/**
 * Applies a rollback migration and removes its row from
 * supabase_migrations.schema_migrations, so the forward migration applies again.
 *
 *   npm run db:rollback            # rolls back the latest migration
 *   npm run db:rollback -- 0001    # rolls back a specific version
 *
 * The Supabase CLI has no `migration down`, so rollback files live in
 * supabase/migrations/rollback/<version>_<name>.down.sql and are applied here
 * with psql inside the local database container (no local psql install needed).
 */
import { readdirSync, existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { execFileSync } from 'node:child_process';

const CWD = process.cwd();
const MIGRATIONS = join(CWD, 'supabase', 'migrations');
const ROLLBACKS = join(MIGRATIONS, 'rollback');

const forwards = readdirSync(MIGRATIONS)
  .filter((f) => /^\d+_.*\.sql$/.test(f))
  .sort();

if (forwards.length === 0) {
  console.error('✗ No migrations found in supabase/migrations');
  process.exit(1);
}

const versionOf = (file) => /^(\d+)_/.exec(basename(file))?.[1] ?? '';

const requested = process.argv[2];
const target = requested
  ? forwards.find((f) => Number(versionOf(f)) === Number(requested))
  : forwards[forwards.length - 1];

if (!target) {
  console.error(`✗ No migration matches "${requested}". Available: ${forwards.join(', ')}`);
  process.exit(1);
}

const version = versionOf(target);
const rollbackFile = join(ROLLBACKS, `${basename(target, '.sql')}.down.sql`);

if (!existsSync(rollbackFile)) {
  console.error(`✗ Missing rollback file: ${rollbackFile}`);
  console.error('  Every forward migration must ship a rollback (docs/BUILD-SPEC.md §13).');
  process.exit(1);
}

/** The local Postgres container started by `supabase start`. */
function dbContainer() {
  const out = execFileSync(
    'docker',
    ['ps', '--filter', 'name=supabase_db_', '--format', '{{.Names}}'],
    { encoding: 'utf8' },
  ).trim();
  const [name] = out.split('\n').filter(Boolean);
  if (!name) {
    console.error('✗ No running supabase_db_* container. Run `npm run db:start` first.');
    process.exit(1);
  }
  return name;
}

const container = dbContainer();
console.log(
  `→ Rolling back ${basename(target)} using ${basename(rollbackFile)} (container ${container})`,
);

// One transaction: undo the schema, then drop the migration row so the forward
// migration re-applies. The DELETE is qualified — the rule applies to our
// tooling too (docs/BUILD-SPEC.md §1).
const script = [
  'begin;',
  readFileSync(rollbackFile, 'utf8'),
  `delete from supabase_migrations.schema_migrations where version = '${version}';`,
  'commit;',
].join('\n');

try {
  const output = execFileSync(
    'docker',
    [
      'exec',
      '-i',
      container,
      'psql',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-v',
      'ON_ERROR_STOP=1',
      '-f',
      '-',
    ],
    { encoding: 'utf8', input: script },
  );
  if (output.trim()) console.log(output.trim());
  console.log(`✓ Rolled back ${version}. Re-apply with: npm run db:migrate`);
} catch (cause) {
  console.error('✗ Rollback failed:');
  if (cause.stdout) console.error(cause.stdout.toString());
  console.error(cause.stderr ? cause.stderr.toString() : cause.message);
  process.exit(1);
}
