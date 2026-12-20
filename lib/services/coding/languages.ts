import 'server-only';

import { CODE_LANGUAGE_KEYS, type CodeLanguageKey } from '@/lib/engine';

/**
 * Our stable language keys mapped to Judge0 language ids (Pass 12).
 *
 * ## Why this map exists at all
 *
 * A Judge0 id identifies "Python (3.8.1)" in one build of Judge0 and something
 * else in the next. A frozen `question_versions` row that stored an id would mean
 * a paper quietly changing language between exam seasons — or, worse, running the
 * candidate's Python against a Bash interpreter because the ids shifted by one.
 *
 * So the ENGINE and the database speak in keys (`python3`), and exactly one place
 * — this file — knows what a key means to the execution service. The ids below
 * are the published ones for Judge0 1.13.x; a deployment running a different
 * build overrides them, per key, through the environment:
 *
 *   JUDGE0_LANGUAGE_PYTHON3=71
 *   JUDGE0_LANGUAGE_CPP=54
 *
 * That is deployment configuration for the same reason the Judge0 URL is: it
 * describes the service in front of us, not the exam.
 */

/** Judge0 1.13.x published ids. */
const DEFAULT_LANGUAGE_IDS: Record<CodeLanguageKey, number> = {
  python3: 71, // Python (3.8.1)
  javascript: 63, // JavaScript (Node.js 12.14.0)
  typescript: 74, // TypeScript (3.7.4)
  java: 62, // Java (OpenJDK 13.0.1)
  c: 50, // C (GCC 9.2.0)
  cpp: 54, // C++ (GCC 9.2.0)
  csharp: 51, // C# (Mono 6.6.0.161)
  go: 60, // Go (1.13.5)
  rust: 73, // Rust (1.40.0)
  ruby: 72, // Ruby (2.7.0)
  php: 68, // PHP (7.4.1)
  kotlin: 78, // Kotlin (1.3.70)
};

/** Human-readable names, for the runner's language selector. */
export const LANGUAGE_LABELS: Record<CodeLanguageKey, string> = {
  python3: 'Python 3',
  javascript: 'JavaScript (Node)',
  typescript: 'TypeScript',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  go: 'Go',
  rust: 'Rust',
  ruby: 'Ruby',
  php: 'PHP',
  kotlin: 'Kotlin',
};

const envKey = (language: CodeLanguageKey) =>
  `JUDGE0_LANGUAGE_${language.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;

/**
 * The Judge0 id for a key, or null when this deployment cannot run it.
 *
 * Null rather than a guess: submitting a candidate's Python to whatever language
 * id happened to be configured would produce a compile error they cannot explain
 * and a zero they did not earn. An unmapped language is a configuration problem
 * and says so.
 */
export function judge0LanguageId(language: CodeLanguageKey): number | null {
  const override = process.env[envKey(language)];
  if (override !== undefined && override.trim() !== '') {
    const parsed = Number.parseInt(override.trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
    console.error(`[coding] ${envKey(language)} is not a positive integer; ignoring it`);
  }

  return DEFAULT_LANGUAGE_IDS[language] ?? null;
}

/** Every language this deployment can run, for the authoring console. */
export function availableLanguages(): Array<{
  key: CodeLanguageKey;
  label: string;
  languageId: number;
}> {
  return CODE_LANGUAGE_KEYS.flatMap((key) => {
    const languageId = judge0LanguageId(key);
    return languageId === null ? [] : [{ key, label: LANGUAGE_LABELS[key], languageId }];
  });
}
