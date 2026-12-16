import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The engine's contract is that it is pure: no I/O, no framework, no environment.
 * Guard it mechanically — a human reviewer will eventually let a `fetch` slip in.
 */

const ENGINE_DIR = join(process.cwd(), 'lib', 'engine');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      // __tests__ is allowed to touch the filesystem; the engine itself is not.
      return entry === '__tests__' ? [] : sourceFiles(full);
    }
    return full.endsWith('.ts') ? [full] : [];
  });
}

/**
 * Strips comments so the guard polices CODE, not the prose that documents the
 * rule. Without this, a comment saying "Math.random() is banned here" trips the
 * very check it is explaining.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((line) => {
      const index = line.indexOf('//');
      return index === -1 ? line : line.slice(0, index);
    })
    .join('\n');
}

const FORBIDDEN_IMPORTS = [
  'node:',
  'fs',
  'path',
  'crypto',
  'react',
  'next',
  '@supabase',
  'zod',
  '@/lib/db',
  '@/lib/services',
  'ioredis',
  'bullmq',
];

describe('lib/engine purity', () => {
  const files = sourceFiles(ENGINE_DIR);

  it('contains source files to check', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s imports nothing outside the engine', (file) => {
    const source = stripComments(readFileSync(file, 'utf8'));
    const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '');

    for (const specifier of specifiers) {
      const isRelative = specifier.startsWith('.');
      expect(
        isRelative,
        `${file} imports "${specifier}" — lib/engine may only import from within itself`,
      ).toBe(true);

      for (const forbidden of FORBIDDEN_IMPORTS) {
        expect(specifier.startsWith(forbidden)).toBe(false);
      }
    }
  });

  it.each(files)('%s performs no I/O and reads no environment', (file) => {
    const source = stripComments(readFileSync(file, 'utf8'));
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bprocess\.env\b/);
    expect(source).not.toMatch(/\brequire\s*\(/);
    expect(source).not.toMatch(/\bconsole\.\w+\s*\(/);
    // Date.now() would make timing maths untestable; the engine takes time as input.
    expect(source).not.toMatch(/\bDate\.now\s*\(/);
    expect(source).not.toMatch(/\bnew Date\s*\(\s*\)/);
    // Math.random() would break per-attempt reproducibility; draws take a seed.
    expect(source).not.toMatch(/\bMath\.random\s*\(/);
  });
});
