import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Mechanical guard for the Pass 11 confidentiality rule: a Safe Exam Browser key
 * reaches the verification path and nothing else.
 *
 * The database already refuses to hand `exam_seb_configs` to `authenticated` —
 * the table has no grant at all — but the generated `Database` type still lists
 * the columns, because the generator reads columns rather than grants. So
 * TypeScript would happily let someone write
 * `.from('exam_seb_configs').select('config_key')` in a route handler and
 * discover the problem when a candidate reads the key out of a JSON response.
 * This closes that at review time instead.
 *
 * Modelled on tests/unit/answer-key-containment.test.ts, which does the same job
 * for `answer_key_jsonb`. Comments are stripped before scanning: this polices
 * code, not the prose that documents the rule.
 */

const ROOT = process.cwd();

/**
 * What may not be named outside the verification path.
 *
 * The TABLE is the boundary, which is the Pass 6 rule: you cannot read
 * `config_key` without naming `exam_seb_configs`, and the table name is
 * unambiguous. The column name `config_key` on its own is NOT in this list,
 * because `'config_key'` is also the name of a key KIND in
 * `settings_jsonb.seb.accept_keys` — a policy value that the engine, the
 * contracts and the builder all legitimately mention. (The first version of this
 * guard listed it and flagged seven files that were right.)
 *
 * `browser_exam_keys` and `quit_password_hash` exist only as columns, so they are
 * listed as well: naming either is naming the table in all but words.
 */
const SECRET_COLUMNS = ['exam_seb_configs', 'browser_exam_keys', 'quit_password_hash'];

/** Files allowed to reference those columns in CODE, and why. */
const ALLOWED_CODE = new Set(
  [
    // Generated schema type: necessarily names every column.
    'lib/db/database.types.ts',
    /**
     * The ONE reader. `loadSebPolicy()` holds the service-role client, and
     * `sebConfigDownload()` reads the generated file from the same table after
     * the caller has been authorised by `get_exam_seb_status()`.
     */
    'lib/services/seb/index.ts',
    /**
     * The suites that prove the table is unreachable, and the fixtures that put
     * a key in place for one.
     *
     * A fixture needs it because an exam that REQUIRES Safe Exam Browser cannot
     * be published without a key (`sebPublishReadiness()`), so a locked-down test
     * exam has to be given one before it is frozen — and it has to be given it
     * with the service-role client, because several of these tests are about what
     * happens when somebody who may NOT configure the exam tries.
     */
    'tests/integration/seb-sso.test.ts',
    'tests/integration/helpers-seb.ts',
    'tests/integration/helpers-delivery.ts',
    'tests/unit/seb-key-containment.test.ts',
    /**
     * Names the TABLE in a grant probe and never a column of it: it asks
     * `has_table_privilege` whether `authenticated` is still locked out and
     * `service_role` still let in. That second half is why the probe is worth
     * the allow-list entry — `lib/services/seb/index.ts` ignores the error on
     * its read, so a missing service_role grant would make SEB report "no
     * Browser Exam Key configured" rather than fail, which is a lockdown that
     * silently switches itself off.
     */
    'tests/integration/security-posture.test.ts',
  ].map((p) => p.split('/').join(sep)),
);

/** Removes // line comments and block comments, leaving code behind. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[^\n]*?\/\/[^\n]*$/gm, (line) => {
    const index = line.indexOf('//');
    return index === -1 ? line : line.slice(0, index);
  });
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.next' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (['.ts', '.tsx', '.mjs', '.js'].includes(extname(full))) out.push(full);
  }
  return out;
}

const SOURCE_DIRS = ['app', 'lib', 'worker', 'tests', 'scripts'].filter((dir) => {
  try {
    return statSync(join(ROOT, dir)).isDirectory();
  } catch {
    return false;
  }
});

const FILES = SOURCE_DIRS.flatMap((dir) => walk(join(ROOT, dir)));

describe('the Safe Exam Browser key stays on the server', () => {
  it('scans a meaningful number of files', () => {
    expect(FILES.length).toBeGreaterThan(100);
  });

  for (const column of SECRET_COLUMNS) {
    it(`"${column}" appears only where it must`, () => {
      const offenders: string[] = [];

      for (const file of FILES) {
        const rel = relative(ROOT, file);
        if (ALLOWED_CODE.has(rel)) continue;

        if (stripComments(readFileSync(file, 'utf8')).includes(column)) {
          offenders.push(rel);
        }
      }

      expect(
        offenders,
        `A Safe Exam Browser key must never be selected outside lib/services/seb. A candidate ` +
          `who can read the Config Key can compute a valid request hash from any browser, which ` +
          `makes the whole lockdown decorative. If a new reader is genuinely needed, add it to ` +
          `ALLOWED_CODE with a reason.`,
      ).toEqual([]);
    });
  }

  it('no response view declares a key field', () => {
    /**
     * The status view's shape IS the discipline: `hasConfigKey`, never
     * `configKey`. This asserts the negative, so that adding the convenient
     * field a console might one day want fails here first.
     */
    const contracts = readFileSync(join(ROOT, 'lib', 'contracts', 'seb.ts'), 'utf8');
    const statusBlock = contracts.slice(
      contracts.indexOf('export interface SebConfigStatusView'),
      contracts.indexOf('/** What the runner is told'),
    );

    expect(statusBlock).toContain('hasConfigKey');
    expect(statusBlock).not.toMatch(/^\s*configKey\s*:/m);
    expect(statusBlock).not.toMatch(/browserExamKeys\s*:/);
  });

  it('the generated .seb configuration carries no key', () => {
    // SEB derives the Config Key FROM the configuration; a key inside the file
    // would hand every lab machine the secret it exists to prove it holds.
    const config = stripComments(
      readFileSync(join(ROOT, 'lib', 'engine', 'seb', 'config.ts'), 'utf8'),
    );
    expect(config).not.toMatch(/configKey\s*[:=]/);
    expect(config).not.toMatch(/browserExamKey\s*[:=]/);
  });
});
