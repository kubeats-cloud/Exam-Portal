import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Pass 12's central claim, enforced mechanically: **the execution service is
 * reachable only from the server.**
 *
 * A candidate who could reach Judge0 directly could run whatever they liked on
 * it with none of this application's limits, accounting or rate limiting — and
 * could run their own program against the hidden tests until it passed. The
 * containment is the feature, and it rests on three facts this file checks
 * rather than trusts:
 *
 *   1. The production compose file publishes NO Judge0 port.
 *   2. No client module imports the Judge0 client, and no `'use client'`
 *      component mentions its address.
 *   3. `JUDGE0_*` never appears as a `NEXT_PUBLIC_` variable, which would put it
 *      in the browser bundle.
 *
 * The same shape as the Pass 1 answer-key guard and the Pass 11 SEB-key guard:
 * a rule whose failure mode is invisible on exam day gets a test that reads the
 * source.
 */

const ROOT = process.cwd();

/** Strips comments, so prose explaining the rule cannot trip the check. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.next' || entry === '.git') continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

describe('Pass 12 · Judge0 is reachable only from the server', () => {
  /* -------------------------------------------------------------------------
   * 1. The compose file
   * ---------------------------------------------------------------------- */

  describe('the production compose file', () => {
    const compose = readFileSync(join(ROOT, 'docker', 'docker-compose.yml'), 'utf8');

    it('publishes no port for any judge0 service', () => {
      /**
       * Parsed by indentation rather than with a YAML library, because the thing
       * being asserted is a property of THIS file as written — a dependency that
       * normalised it could hide the very key being looked for.
       */
      const lines = compose.split(/\r?\n/);
      const offenders: string[] = [];

      let service: string | null = null;
      for (const line of lines) {
        const serviceMatch = /^ {2}([a-z0-9_-]+):\s*$/.exec(line);
        if (serviceMatch) {
          service = serviceMatch[1] ?? null;
          continue;
        }
        if (service === null || !service.includes('judge0')) continue;
        // `ports:` is the publish key. `expose:` is not — it opens a port to the
        // compose network only, which is where Judge0 is supposed to be.
        if (/^ {4}ports:/.test(line)) offenders.push(`${service}: ${line.trim()}`);
      }

      expect(
        offenders,
        'a judge0 service publishes a port to the host — the containment of Pass 12 is gone',
      ).toEqual([]);
    });

    it('keeps judge0 on its own network, behind a profile', () => {
      expect(compose).toMatch(/exam-portal-judge0/);
      expect(compose).toMatch(/profiles:\s*\[\s*'judge0'\s*\]|profiles:\s*\n\s*- judge0/);
    });

    it('caps what any single submission may ask for', () => {
      const conf = readFileSync(join(ROOT, 'docker', 'judge0.conf'), 'utf8');
      /**
       * The ceilings are the second half of "every submission carries explicit
       * caps": ours go on each submission, and these refuse anything above them
       * whatever a bug in our arithmetic asks for.
       */
      expect(conf).toMatch(/MAX_CPU_TIME_LIMIT=\d+/);
      expect(conf).toMatch(/MAX_MEMORY_LIMIT=\d+/);
      expect(conf).toMatch(/MAX_MAX_FILE_SIZE=\d+/);
      // A submitted program has no business on the network.
      expect(conf).toMatch(/ENABLE_NETWORK=false/);
    });

    /**
     * The dev override that DOES publish a port exists, is separate, and is
     * loopback-only — so exposing the service is an explicit act with a file
     * name attached rather than a default nobody noticed.
     */
    it('puts the dev-only exposure in a separate file, bound to loopback', () => {
      const dev = readFileSync(join(ROOT, 'docker', 'docker-compose.judge0-dev.yml'), 'utf8');
      expect(dev).toMatch(/127\.0\.0\.1:2358:2358/);
      expect(dev).not.toMatch(/^\s*- ['"]?2358:2358/m);
    });
  });

  /* -------------------------------------------------------------------------
   * 2. The client bundle
   * ---------------------------------------------------------------------- */

  describe('the browser bundle', () => {
    const files = [
      ...walk(join(ROOT, 'app')),
      ...walk(join(ROOT, 'lib')),
      ...(() => {
        try {
          return walk(join(ROOT, 'components'));
        } catch {
          return [];
        }
      })(),
    ];

    it('has no client module importing the execution client', () => {
      const offenders: string[] = [];

      for (const file of files) {
        const raw = readFileSync(file, 'utf8');
        if (!/^\s*['"]use client['"]/m.test(raw)) continue;
        const source = stripComments(raw);
        if (/from\s+['"][^'"]*services\/coding/.test(source) || /judge0/i.test(source)) {
          offenders.push(relative(ROOT, file));
        }
      }

      expect(
        offenders,
        'a client component reaches the execution service — it must go through a route handler',
      ).toEqual([]);
    });

    it('never exposes a JUDGE0 variable to the browser', () => {
      const offenders: string[] = [];

      for (const file of files) {
        const source = stripComments(readFileSync(file, 'utf8'));
        if (/NEXT_PUBLIC_JUDGE0/.test(source)) offenders.push(relative(ROOT, file));
      }

      expect(offenders).toEqual([]);

      // And not in the example environment either, which is what a deployment copies.
      const example = readFileSync(join(ROOT, '.env.example'), 'utf8');
      expect(example).not.toMatch(/NEXT_PUBLIC_JUDGE0/);
      // It is documented there, though: an undocumented dependency is its own bug.
      expect(example).toMatch(/JUDGE0_URL/);
    });

    it('keeps the client module server-only', () => {
      const judge0 = readFileSync(join(ROOT, 'lib', 'services', 'coding', 'judge0.ts'), 'utf8');
      expect(judge0.startsWith("import 'server-only';")).toBe(true);

      const index = readFileSync(join(ROOT, 'lib', 'services', 'coding', 'index.ts'), 'utf8');
      expect(index.startsWith("import 'server-only';")).toBe(true);
    });
  });

  /* -------------------------------------------------------------------------
   * 3. The engine does not execute
   * ---------------------------------------------------------------------- */

  it('keeps execution out of the engine', () => {
    /**
     * `lib/engine` is I/O-free and the purity guard already enforces that. This
     * is the narrower statement the pass makes: the coding handler SCORES per-test
     * results and has no idea where they came from, so every weighting rule is
     * testable without a container and no exam depends on the engine knowing what
     * Judge0 is.
     */
    const handler = stripComments(
      readFileSync(join(ROOT, 'lib', 'engine', 'question-types', 'coding.ts'), 'utf8'),
    );
    expect(handler).not.toMatch(/judge0/i);
    expect(handler).not.toMatch(/\bfetch\s*\(/);
    expect(handler).not.toMatch(/process\.env/);
  });
});
