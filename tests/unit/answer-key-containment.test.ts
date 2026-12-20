import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Mechanical guard for the Pass 1 confidentiality rule: answer keys reach
 * authoring roles only, through one audited path.
 *
 * The database already refuses to hand the column to `authenticated`
 * (migration 0002 §5), but the generated Database type still *lists*
 * answer_key_jsonb — the generator reads columns, not grants — so TypeScript
 * would happily let someone write `.select('answer_key_jsonb')` and discover the
 * problem only at runtime. This closes that gap at review time instead.
 *
 * Comments are stripped before scanning: this polices code, not the prose that
 * documents the rule.
 */

const ROOT = process.cwd();
const COLUMN = 'answer_key_jsonb';

/** Files allowed to reference the column in CODE, and why. */
const ALLOWED_CODE = new Set(
  [
    // Generated schema type: necessarily names every column.
    'lib/db/database.types.ts',
    // The import writer. INSERT on the column is granted; SELECT is not.
    'lib/services/imports/index.ts',
    // The suites that prove the column cannot be read, and the fixtures that
    // seed question content for them.
    'tests/integration/question-bank-rls.test.ts',
    'tests/integration/reviewer-access.test.ts',
    // Pass 12. A coding question's HIDDEN TESTS live in this column, so the
    // suite that proves they never reach a candidate has to try to read it.
    'tests/integration/coding.test.ts',
    // Pass 15. Same reason: a fill-in-the-blank item's ACCEPTED ANSWERS live in
    // this column, and the suite proves an examiner's own session cannot read
    // them back — the protection is a missing GRANT, not a careful query.
    'tests/integration/fill-in-blank.test.ts',
    // Security-hardening pass. The live posture guard asserts the column-level
    // GRANT itself — that `authenticated` may INSERT it and may not SELECT it —
    // so it has to name the column to ask about it.
    'tests/integration/security-posture.test.ts',
    'tests/unit/answer-key-containment.test.ts',
  ].map((p) => p.split('/').join(sep)),
);

/** Removes // line comments and block comments, leaving code behind. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[^\n]*?\/\/[^\n]*$/gm, (line) => {
    // Keep anything before the // so real code on the same line is still scanned.
    const index = line.indexOf('//');
    return index === -1 ? line : line.slice(0, index);
  });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    if (['node_modules', '.next', '.git', 'dist', 'coverage'].includes(entry)) return [];
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return ['.ts', '.tsx'].includes(extname(full)) ? [full] : [];
  });
}

const ALL_FILES = ['app', 'lib', 'tests', 'worker'].flatMap((dir) =>
  sourceFiles(join(ROOT, dir)),
);

describe('answer key containment', () => {
  it('scans a meaningful number of files', () => {
    expect(ALL_FILES.length).toBeGreaterThan(30);
  });

  it('no file outside the allow-list references the column in code', () => {
    const offenders = ALL_FILES.map((file) => relative(ROOT, file))
      .filter((rel) => !ALLOWED_CODE.has(rel))
      .filter((rel) => stripComments(readFileSync(join(ROOT, rel), 'utf8')).includes(COLUMN));

    expect(
      offenders,
      `${COLUMN} must not appear in code outside the generated types, the import ` +
        'writer and the tests that prove it is unreadable. Read a key through ' +
        'public.get_answer_key() instead.',
    ).toEqual([]);
  });

  it('nothing under app/ selects the column', () => {
    const offenders = sourceFiles(join(ROOT, 'app'))
      .map((file) => relative(ROOT, file))
      .filter((rel) => stripComments(readFileSync(join(ROOT, rel), 'utf8')).includes(COLUMN));

    expect(offenders).toEqual([]);
  });

  it('no select("*") on question_versions anywhere in app/ or lib/', () => {
    // `select('*')` would be refused by Postgres, but failing in CI beats failing
    // in front of an examiner.
    const offenders = ['app', 'lib']
      .flatMap((dir) => sourceFiles(join(ROOT, dir)))
      .map((file) => relative(ROOT, file))
      .filter((rel) => {
        const code = stripComments(readFileSync(join(ROOT, rel), 'utf8'));
        return /from\(\s*['"]question_versions['"]\s*\)\s*\.?\s*[\s\S]{0,80}?select\(\s*['"]\*/.test(
          code,
        );
      });

    expect(offenders).toEqual([]);
  });

  it('the engine never names the database column in code', () => {
    for (const file of sourceFiles(join(ROOT, 'lib', 'engine'))) {
      expect(stripComments(readFileSync(file, 'utf8')), relative(ROOT, file)).not.toContain(COLUMN);
    }
  });

  it('the candidate view type has no answer-key field', () => {
    // CandidateView is the shape handed to a student. If someone adds a key field
    // to it, every handler could leak one without changing a line of its own.
    const types = readFileSync(join(ROOT, 'lib', 'engine', 'types.ts'), 'utf8');
    const candidateView = /export interface CandidateView[\s\S]*?\n}/.exec(types)?.[0] ?? '';
    expect(candidateView).not.toBe('');
    expect(candidateView.toLowerCase()).not.toContain('answerkey');
    expect(candidateView.toLowerCase()).not.toContain('correct');
    expect(candidateView.toLowerCase()).not.toContain('expected');
  });
});
