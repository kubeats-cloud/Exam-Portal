/**
 * Guards the KUbeats rule (docs/BUILD-SPEC.md §1): no unqualified DELETE/UPDATE
 * in any SQL we ship. Supabase preloads `safeupdate`, which rejects such a
 * statement at runtime as `authenticated` — this catches it at lint time instead,
 * and catches it for the migrations and seeds that run as a superuser too.
 *
 *   npm run lint:sql
 *
 * A statement passes if it carries a WHERE clause, or is one of the forms where
 * a predicate is meaningless (INSERT … ON CONFLICT DO UPDATE, UPDATE inside a
 * trigger body assigning NEW, CREATE/ALTER … statements that merely contain the
 * word "update", e.g. a policy named `..._update_...`).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const ROOTS = ['supabase'];
const CWD = process.cwd();

function sqlFiles(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sqlFiles(full);
    return extname(full) === '.sql' ? [full] : [];
  });
}

/** Strips line comments, block comments and quoted string literals. */
function strip(sql) {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

/**
 * Splits on semicolons that are not inside a dollar-quoted block, so a function
 * body counts as a single statement.
 */
function statements(sql) {
  const out = [];
  let buffer = '';
  let i = 0;
  let tag = null;

  while (i < sql.length) {
    if (tag) {
      if (sql.startsWith(tag, i)) {
        buffer += tag;
        i += tag.length;
        tag = null;
        continue;
      }
    } else {
      const match = /^\$[A-Za-z_]*\$/.exec(sql.slice(i));
      if (match) {
        tag = match[0];
        buffer += tag;
        i += tag.length;
        continue;
      }
      if (sql[i] === ';') {
        out.push(buffer);
        buffer = '';
        i += 1;
        continue;
      }
    }
    buffer += sql[i];
    i += 1;
  }
  if (buffer.trim()) out.push(buffer);
  return out;
}

const violations = [];

for (const root of ROOTS) {
  let files;
  try {
    files = sqlFiles(join(CWD, root));
  } catch {
    continue; // directory absent
  }

  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    const rel = relative(CWD, file);

    for (const statement of statements(strip(raw))) {
      const flat = statement.replace(/\s+/g, ' ').trim();
      if (!flat) continue;

      const head = flat.toLowerCase();

      // Only inspect statements that START with update/delete. A CREATE POLICY
      // or CREATE FUNCTION containing DML is checked by its own inner split
      // below, and names like `profiles_update_own` never reach here.
      const isTopLevelDml = /^(update|delete)\b/i.test(head);

      // Dollar-quoted bodies: check the DML inside them too.
      const inner = [...statement.matchAll(/\$[A-Za-z_]*\$([\s\S]*?)\$[A-Za-z_]*\$/g)].map(
        (m) => m[1] ?? '',
      );

      const candidates = [
        ...(isTopLevelDml ? [flat] : []),
        ...inner.flatMap((body) =>
          statements(body)
            .map((s) => s.replace(/\s+/g, ' ').trim())
            .filter((s) => /^(update|delete)\b/i.test(s)),
        ),
      ];

      for (const dml of candidates) {
        const lower = dml.toLowerCase();
        const hasWhere = /\bwhere\b/.test(lower);
        // `update ... set ... from x` still needs a predicate; `returning` does not count.
        if (!hasWhere) {
          violations.push({ file: rel, statement: dml.slice(0, 160) });
        }
      }
    }
  }
}

if (violations.length > 0) {
  console.error('✗ Unqualified DELETE/UPDATE found. Add a WHERE clause (`where true` at minimum):');
  for (const v of violations) {
    console.error(`  ${v.file}\n    ${v.statement}`);
  }
  process.exit(1);
}

console.log('✓ lint:sql — every DELETE/UPDATE in supabase/ is qualified');
