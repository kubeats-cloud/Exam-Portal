import { z } from 'zod';
import { ExamSessionId } from './integrity';

/**
 * Coding-question contracts (Pass 12, BUILD-SPEC §14).
 *
 * The one input that matters is `RunCodeInput`, which carries a candidate's
 * source code to an execution service. It is validated tightly for the ordinary
 * reason — an unbounded string on a path that spawns a container is a denial of
 * service — and it deliberately has NO field for a test result: the results are
 * the mark, and `save_response()` refuses the key outright.
 */

export const CodeLanguage = z.enum([
  'python3',
  'javascript',
  'typescript',
  'java',
  'c',
  'cpp',
  'csharp',
  'go',
  'rust',
  'ruby',
  'php',
  'kotlin',
]);
export type CodeLanguage = z.infer<typeof CodeLanguage>;

export const CodeTestStatus = z.enum([
  'passed',
  'wrong_output',
  'timeout',
  'runtime_error',
  'compile_error',
  'output_limit',
  'internal_error',
]);
export type CodeTestStatus = z.infer<typeof CodeTestStatus>;

/** 100 kB of source. A solution is not a repository. */
export const MAX_SOURCE_CHARS = 100_000;

/** Body of POST /api/v1/attempts/:attemptId/items/:itemId/run. */
export const RunCodeInput = z
  .object({
    language: CodeLanguage,
    source: z.string().max(MAX_SOURCE_CHARS),
    /** Pass 5: a superseded tab must not be able to spend the attempt's runs. */
    sessionId: ExamSessionId.nullish(),
  })
  .strict();
export type RunCodeInput = z.infer<typeof RunCodeInput>;

/** One test's outcome, as the runner shows it. Visible tests only. */
export interface CodeTestResultView {
  testId: string;
  name: string | null;
  passed: boolean;
  status: CodeTestStatus;
  timeMs: number | null;
  memoryKb: number | null;
  /**
   * The program's output, truncated.
   *
   * Present for a VISIBLE test and null for a hidden one — withheld by the Judge0
   * client and blanked again by `complete_code_submission()`, because a hidden
   * test's stdout is the hidden test.
   */
  stdout: string | null;
  stderr: string | null;
  compileOutput: string | null;
}

/** What the runner gets back from a run. */
export interface CodeRunView {
  submissionId: string;
  status: 'done' | 'failed';
  language: CodeLanguage;
  /** So the runner can show "4 of 30 runs used" rather than discovering a 429. */
  runsUsed: number;
  runsAllowed: number;
  results: CodeTestResultView[];
}

/**
 * Body of POST /api/v1/banks/:bankId/questions for a coding item.
 *
 * The authoring surface. `hiddenTests` is accepted HERE, on an authoring
 * endpoint behind an authoring role, and is written to `answer_key_jsonb` — the
 * column `authenticated` cannot select. It appears in no candidate-facing schema
 * anywhere in this application.
 */
export const CodeTestInput = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9_-]+$/, 'a test id may contain letters, digits, _ and -'),
    name: z.string().trim().max(200).optional(),
    stdin: z.string().max(64 * 1024),
    expectedStdout: z.string().max(64 * 1024),
    weight: z.number().finite().positive().max(1000).optional(),
  })
  .strict();
export type CodeTestInput = z.infer<typeof CodeTestInput>;

export const CodeLimitsInput = z
  .object({
    timeSec: z.number().finite().min(0.5).max(15).default(5),
    memoryKb: z.number().int().min(16 * 1024).max(512 * 1024).default(128 * 1024),
    outputKb: z.number().int().min(1).max(4 * 1024).default(256),
  })
  .strict();
export type CodeLimitsInput = z.infer<typeof CodeLimitsInput>;

export const CodingPayloadInput = z
  .object({
    languages: z.array(CodeLanguage).min(1).max(12),
    /**
     * `partialRecord`, not `record`.
     *
     * Zod 4's `z.record(enum, v)` is EXHAUSTIVE: it demands a value for every
     * member of the enum, so a question offering Python and JavaScript with
     * starter code for both was refused for having none for Kotlin — and the
     * message named Kotlin, which tells an author nothing about what they did.
     * Starter code is per-language and optional per language, which is what the
     * engine's `Partial<Record<CodeLanguageKey, string>>` has always said.
     */
    starterCode: z.partialRecord(CodeLanguage, z.string().max(20_000)).optional(),
    limits: CodeLimitsInput.default({ timeSec: 5, memoryKb: 128 * 1024, outputKb: 256 }),
    visibleTests: z.array(CodeTestInput).max(50).default([]),
  })
  .strict();
export type CodingPayloadInput = z.infer<typeof CodingPayloadInput>;

export const CodingKeyInput = z
  .object({
    hiddenTests: z.array(CodeTestInput).min(1).max(50),
    referenceSolution: z
      .object({ language: CodeLanguage, source: z.string().min(1).max(MAX_SOURCE_CHARS) })
      .strict()
      .optional(),
  })
  .strict();
export type CodingKeyInput = z.infer<typeof CodingKeyInput>;

/** What the authoring console may know about this deployment's runners. */
export interface CodeLanguageView {
  key: CodeLanguage;
  label: string;
  /**
   * The Judge0 language id.
   *
   * Shown to STAFF only, and only so that an administrator checking a deployment
   * can see which runner a key maps to. It is not a secret — it identifies a
   * public image's compiler — but it is also not a candidate's business, and the
   * candidate-facing payload carries only the key.
   */
  languageId: number;
}
