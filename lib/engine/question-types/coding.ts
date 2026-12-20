import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import { CODE_LANGUAGE_KEYS } from '../types';
import type {
  CandidatePresentation,
  CandidateView,
  CodeLanguageKey,
  CodeLimits,
  CodeTest,
  CodeTestResult,
  CodingKey,
  CodingPayload,
  CodingValue,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  Score,
  ScoringPolicy,
} from '../types';
import {
  mediaTargetIds,
  roundMarks,
  validatePolicy,
  validateQuestionMedia,
  withMedia,
} from './shared';

/**
 * coding — source code, executed against test cases (Pass 12, BUILD-SPEC §14).
 *
 * ```
 * payload   { languages, starterCode?, limits, visibleTests, media? }
 * answerKey { hiddenTests, referenceSolution? }
 * response  { language, source, testResults? } | null
 * ```
 *
 * ## The engine does not execute code
 *
 * It cannot: `lib/engine` is I/O-free and the purity guard enforces it. Execution
 * happens in an ISOLATED Judge0 service reached only by the server, and what
 * arrives here is a list of per-test PASS/FAIL verdicts. `grade()` then does
 * arithmetic.
 *
 * That split is not a limitation to work around — it is what makes the scoring of
 * a coding question testable. Every weighting rule, every partial-credit policy
 * and every edge (no tests, zero weights, a missing result, a test that was never
 * run) is exercised in unit tests with no container anywhere near them.
 *
 * ## What a candidate sees, and what they do not
 *
 * `toCandidatePayload` returns the problem, the allowed languages, the starter
 * code, the limits and the VISIBLE tests. The hidden tests and the reference
 * solution live in `answer_key_jsonb`, which `authenticated` has no SELECT grant
 * on (Pass 1) — so they are not stripped here so much as never present. The
 * candidate view is built field by field from the validated payload, so a hidden
 * test stored in the wrong place could not travel either.
 *
 * ## Why the limits are in the PAYLOAD
 *
 * The candidate is told them. A two-second CPU limit a candidate cannot see is a
 * trap: their solution is correct, it fails, and nothing on the screen explains
 * why. They are also what the server attaches to every submission, so the same
 * numbers are shown and enforced.
 */

export const MAX_SOURCE_CHARS = 100_000;
export const MAX_TESTS_PER_KIND = 50;
export const MAX_STDIN_CHARS = 64 * 1024;
export const MAX_EXPECTED_CHARS = 64 * 1024;
export const MAX_STARTER_CHARS = 20_000;

/** Ceilings on what an author may ask the execution service for. */
export const MAX_TIME_SEC = 15;
export const MAX_MEMORY_KB = 512 * 1024;
export const MAX_OUTPUT_KB = 4 * 1024;

export const DEFAULT_LIMITS: CodeLimits = {
  timeSec: 5,
  memoryKb: 128 * 1024,
  outputKb: 256,
};

/**
 * How often a candidate may press "run the visible tests".
 *
 * The numbers live in the ENGINE and are applied by Postgres atomically, which is
 * the Pass 5 shape: a check in Node cannot stop two simultaneous presses both
 * passing it, and a limit the application forgets to apply is not a limit.
 *
 * Generous on purpose. Running the examples is how a candidate debugs, and an
 * exam that rations debugging is examining their patience. Thirty runs in ten
 * minutes with three seconds between them stops a loop hammering the execution
 * service without any honest candidate ever noticing — and the execution service
 * is shared by every candidate in the hall, which is whose exam the limit
 * actually protects.
 */
export interface CodeRunPolicy {
  maxRuns: number;
  windowSec: number;
  minIntervalSec: number;
}

export const DEFAULT_RUN_POLICY: CodeRunPolicy = {
  maxRuns: 30,
  windowSec: 600,
  minIntervalSec: 3,
};

export function codeRunPolicy(overrides?: Partial<CodeRunPolicy>): CodeRunPolicy {
  const clamp = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.trunc(value)))
      : fallback;

  return {
    maxRuns: clamp(overrides?.maxRuns, DEFAULT_RUN_POLICY.maxRuns, 1, 500),
    windowSec: clamp(overrides?.windowSec, DEFAULT_RUN_POLICY.windowSec, 10, 7200),
    minIntervalSec: clamp(overrides?.minIntervalSec, DEFAULT_RUN_POLICY.minIntervalSec, 0, 120),
  };
}

export type CodingDefinition = QuestionDefinition<CodingPayload, CodingKey>;
export type CodingVersion = QuestionVersionLike<CodingPayload, CodingKey>;

const TEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

function isLanguage(value: unknown): value is CodeLanguageKey {
  return typeof value === 'string' && (CODE_LANGUAGE_KEYS as readonly string[]).includes(value);
}

/* ---------------------------------------------------------------------------
 * Validation
 * ------------------------------------------------------------------------- */

function validateLimits(raw: unknown, path: string): Result<CodeLimits> {
  if (raw === null || raw === undefined) return ok({ ...DEFAULT_LIMITS });
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(issue(path, 'invalid_type', 'limits must be an object'));
  }

  const issues: EngineIssue[] = [];
  const { timeSec, memoryKb, outputKb } = raw as Partial<CodeLimits>;

  const bounded = (value: unknown, min: number, max: number): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

  const time = timeSec === undefined ? DEFAULT_LIMITS.timeSec : timeSec;
  const memory = memoryKb === undefined ? DEFAULT_LIMITS.memoryKb : memoryKb;
  const output = outputKb === undefined ? DEFAULT_LIMITS.outputKb : outputKb;

  if (!bounded(time, 0.5, MAX_TIME_SEC)) {
    issues.push(
      issue(`${path}.timeSec`, 'out_of_range', `the time limit must be 0.5…${MAX_TIME_SEC} seconds`),
    );
  }
  if (!bounded(memory, 16 * 1024, MAX_MEMORY_KB) || !Number.isInteger(memory)) {
    issues.push(
      issue(
        `${path}.memoryKb`,
        'out_of_range',
        `the memory limit must be a whole number of kilobytes, 16384…${MAX_MEMORY_KB}`,
      ),
    );
  }
  if (!bounded(output, 1, MAX_OUTPUT_KB) || !Number.isInteger(output)) {
    issues.push(
      issue(
        `${path}.outputKb`,
        'out_of_range',
        `the output limit must be a whole number of kilobytes, 1…${MAX_OUTPUT_KB}`,
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok({ timeSec: time, memoryKb: memory, outputKb: output });
}

/**
 * Validates one list of tests.
 *
 * `expectedStdout` may be EMPTY — a program whose correct answer is to print
 * nothing is a legitimate test, and refusing it would be the engine inventing a
 * rule the author did not ask for. `stdin` may be empty for the same reason.
 */
function validateTests(
  raw: unknown,
  path: string,
  seen: Set<string>,
): Result<CodeTest[]> {
  if (!Array.isArray(raw)) {
    return fail(issue(path, 'invalid_type', 'tests must be an array'));
  }
  if (raw.length > MAX_TESTS_PER_KIND) {
    return fail(
      issue(path, 'out_of_range', `at most ${MAX_TESTS_PER_KIND} tests are allowed here`),
    );
  }

  const issues: EngineIssue[] = [];
  const tests: CodeTest[] = [];

  raw.forEach((entry, index) => {
    const at = `${path}.${index}`;

    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      issues.push(issue(at, 'invalid_type', 'a test must be an object'));
      return;
    }

    const { id, name, stdin, expectedStdout, weight } = entry as Partial<CodeTest>;

    if (typeof id !== 'string' || !TEST_ID.test(id)) {
      issues.push(
        issue(`${at}.id`, 'invalid_type', 'a test id is required (letters, digits, _ and -)'),
      );
    } else if (seen.has(id)) {
      /**
       * Ids are unique across BOTH lists, not just within one.
       *
       * A hidden test sharing an id with a visible one would make a result
       * ambiguous: the grading path joins results to tests by id, and two tests
       * answering to one id is how a hidden failure gets reported as a visible
       * pass.
       */
      issues.push(issue(`${at}.id`, 'duplicate', `test id "${id}" is used more than once`));
    } else {
      seen.add(id);
    }

    if (typeof stdin !== 'string') {
      issues.push(issue(`${at}.stdin`, 'invalid_type', 'stdin must be text (it may be empty)'));
    } else if (stdin.length > MAX_STDIN_CHARS) {
      issues.push(issue(`${at}.stdin`, 'out_of_range', `stdin may be at most ${MAX_STDIN_CHARS} characters`));
    }

    if (typeof expectedStdout !== 'string') {
      issues.push(
        issue(`${at}.expectedStdout`, 'invalid_type', 'the expected output must be text (it may be empty)'),
      );
    } else if (expectedStdout.length > MAX_EXPECTED_CHARS) {
      issues.push(
        issue(
          `${at}.expectedStdout`,
          'out_of_range',
          `the expected output may be at most ${MAX_EXPECTED_CHARS} characters`,
        ),
      );
    }

    if (name !== undefined && (typeof name !== 'string' || name.length > 200)) {
      issues.push(issue(`${at}.name`, 'invalid_type', 'a test name must be text under 200 characters'));
    }

    if (
      weight !== undefined &&
      (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0 || weight > 1000)
    ) {
      issues.push(issue(`${at}.weight`, 'out_of_range', 'a test weight must be between 0 and 1000'));
    }

    if (typeof id === 'string' && typeof stdin === 'string' && typeof expectedStdout === 'string') {
      tests.push({
        id,
        stdin,
        expectedStdout,
        ...(name === undefined ? {} : { name }),
        ...(weight === undefined ? {} : { weight }),
      });
    }
  });

  if (issues.length > 0) return fail(...issues);
  return ok(tests);
}

export function validateCodingPayload(payload: unknown, path = 'payload'): Result<CodingPayload> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];
  const source = payload as Partial<CodingPayload>;

  /* --- languages --------------------------------------------------------- */
  const languages: CodeLanguageKey[] = [];
  if (!Array.isArray(source.languages) || source.languages.length === 0) {
    issues.push(
      issue(`${path}.languages`, 'required', 'at least one programming language is required'),
    );
  } else {
    const seenLanguage = new Set<string>();
    source.languages.forEach((language, index) => {
      if (!isLanguage(language)) {
        issues.push(
          issue(
            `${path}.languages.${index}`,
            'not_allowed',
            `unknown language "${String(language)}"; expected one of: ${CODE_LANGUAGE_KEYS.join(', ')}`,
          ),
        );
        return;
      }
      if (seenLanguage.has(language)) {
        issues.push(issue(`${path}.languages.${index}`, 'duplicate', `${language} is listed twice`));
        return;
      }
      seenLanguage.add(language);
      languages.push(language);
    });
  }

  /* --- starter code ------------------------------------------------------ */
  const starterCode: Partial<Record<CodeLanguageKey, string>> = {};
  if (source.starterCode !== undefined) {
    if (typeof source.starterCode !== 'object' || source.starterCode === null) {
      issues.push(issue(`${path}.starterCode`, 'invalid_type', 'starterCode must be an object'));
    } else {
      for (const [language, code] of Object.entries(source.starterCode)) {
        if (!isLanguage(language)) {
          issues.push(
            issue(`${path}.starterCode.${language}`, 'not_allowed', `unknown language "${language}"`),
          );
          continue;
        }
        if (!languages.includes(language)) {
          /**
           * Starter code for a language the item does not offer is a mistake
           * worth naming rather than ignoring: it usually means the author
           * removed a language and left its template behind, and the candidate
           * would never see it.
           */
          issues.push(
            issue(
              `${path}.starterCode.${language}`,
              'inconsistent',
              `${language} has starter code but is not in the allowed languages`,
            ),
          );
          continue;
        }
        if (typeof code !== 'string' || code.length > MAX_STARTER_CHARS) {
          issues.push(
            issue(
              `${path}.starterCode.${language}`,
              'invalid_type',
              `starter code must be text under ${MAX_STARTER_CHARS} characters`,
            ),
          );
          continue;
        }
        starterCode[language] = code;
      }
    }
  }

  /* --- limits and visible tests ------------------------------------------ */
  const limits = validateLimits(source.limits, `${path}.limits`);
  if (!isOk(limits)) issues.push(...limits.errors);

  const visible = validateTests(source.visibleTests ?? [], `${path}.visibleTests`, new Set());
  if (!isOk(visible)) issues.push(...visible.errors);

  const media = validateQuestionMedia(payload, mediaTargetIds(), `${path}.media`);
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);

  return ok(
    withMedia(
      {
        languages,
        ...(Object.keys(starterCode).length === 0 ? {} : { starterCode }),
        limits: isOk(limits) ? limits.value : { ...DEFAULT_LIMITS },
        visibleTests: isOk(visible) ? visible.value : [],
      },
      isOk(media) ? media.value : undefined,
    ) as CodingPayload,
  );
}

export function validateCodingKey(
  key: unknown,
  payload: CodingPayload,
  path = 'answerKey',
): Result<CodingKey> {
  if (typeof key !== 'object' || key === null || Array.isArray(key)) {
    return fail(issue(path, 'invalid_type', 'answerKey must be an object'));
  }

  const issues: EngineIssue[] = [];
  const source = key as Partial<CodingKey>;

  /**
   * Ids are checked against the VISIBLE ones too, which is why the visible tests
   * are seeded into the set before the hidden list is read.
   */
  const seen = new Set(payload.visibleTests.map((test) => test.id));

  const hidden = validateTests(source.hiddenTests ?? [], `${path}.hiddenTests`, seen);
  if (!isOk(hidden)) issues.push(...hidden.errors);

  /**
   * At least one HIDDEN test is required.
   *
   * An item graded only on the tests the candidate can run is an item a candidate
   * can pass by printing the expected output — they have the inputs and the
   * answers. Refusing this at authoring time is the difference between a coding
   * question and a typing exercise.
   */
  if (isOk(hidden) && hidden.value.length === 0) {
    issues.push(
      issue(
        `${path}.hiddenTests`,
        'required',
        'at least one hidden test is required: an item graded only on visible tests can be passed ' +
          'by printing their expected output',
      ),
    );
  }

  if (source.referenceSolution !== undefined) {
    const reference = source.referenceSolution;
    if (typeof reference !== 'object' || reference === null || Array.isArray(reference)) {
      issues.push(issue(`${path}.referenceSolution`, 'invalid_type', 'must be an object'));
    } else {
      if (!isLanguage(reference.language)) {
        issues.push(
          issue(`${path}.referenceSolution.language`, 'not_allowed', 'unknown language'),
        );
      } else if (!payload.languages.includes(reference.language)) {
        issues.push(
          issue(
            `${path}.referenceSolution.language`,
            'inconsistent',
            'the reference solution is in a language this item does not allow',
          ),
        );
      }
      if (typeof reference.source !== 'string' || reference.source.trim().length === 0) {
        issues.push(issue(`${path}.referenceSolution.source`, 'required', 'source is required'));
      } else if (reference.source.length > MAX_SOURCE_CHARS) {
        issues.push(issue(`${path}.referenceSolution.source`, 'out_of_range', 'source is too long'));
      }
    }
  }

  if (issues.length > 0) return fail(...issues);

  return ok({
    hiddenTests: isOk(hidden) ? hidden.value : [],
    ...(source.referenceSolution === undefined
      ? {}
      : { referenceSolution: source.referenceSolution }),
  });
}

export function validateCodingDefinition(definition: CodingDefinition): Result<CodingDefinition> {
  const issues: EngineIssue[] = [];

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'the problem statement is required'));
  }

  const payload = validateCodingPayload(definition.payload);
  if (!isOk(payload)) {
    issues.push(...payload.errors);
  } else {
    const key = validateCodingKey(definition.answerKey, payload.value);
    if (!isOk(key)) issues.push(...key.errors);
  }

  const policy = validatePolicy(
    {
      maxMarks: definition.defaultMarks,
      negativeMarks: definition.negativeMarks,
      partialCredit: 'none',
    },
    'marks',
  );
  if (!isOk(policy)) {
    issues.push(
      ...policy.errors.map((e) =>
        issue(
          e.path.replace('marks.maxMarks', 'defaultMarks').replace('marks.', ''),
          e.code,
          e.message,
        ),
      ),
    );
  }

  /**
   * Negative marking is refused, as it is for the manual types.
   *
   * There is no "wrong answer" event to attach a penalty to: a submission that
   * passes no tests already scores zero, and docking marks below that for code
   * that merely failed to compile is not something an author can mean.
   */
  if (typeof definition.negativeMarks === 'number' && definition.negativeMarks > 0) {
    issues.push(
      issue(
        'negativeMarks',
        'not_allowed',
        'negative marking does not apply to a coding question: failing every test already scores zero',
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

/* ---------------------------------------------------------------------------
 * The candidate's view
 * ------------------------------------------------------------------------- */

export function toCodingCandidatePayload(
  version: CodingVersion,
  _presentation?: CandidatePresentation,
): Result<CandidateView<CodingPayload>> {
  const payload = validateCodingPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  /**
   * Built field by field from the VALIDATED payload.
   *
   * Not a spread of the stored object: a hidden test or a reference solution
   * written into the payload by a bad import would then travel to the browser.
   * `validateCodingPayload` knows only four keys plus media, so anything else is
   * dropped on the way through — and the hidden tests were never here anyway,
   * because they live in a column `authenticated` cannot select.
   *
   * Test cases are copied explicitly too, so a `weight` an author set is NOT
   * shown: how much each example is worth is marking information, and the
   * visible tests are examples rather than marks.
   */
  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: {
      languages: [...payload.value.languages],
      ...(payload.value.starterCode ? { starterCode: { ...payload.value.starterCode } } : {}),
      limits: { ...payload.value.limits },
      visibleTests: payload.value.visibleTests.map((test) => ({
        id: test.id,
        ...(test.name === undefined ? {} : { name: test.name }),
        stdin: test.stdin,
        expectedStdout: test.expectedStdout,
      })),
      ...(payload.value.media ? { media: payload.value.media } : {}),
    },
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

/* ---------------------------------------------------------------------------
 * The response
 * ------------------------------------------------------------------------- */

export function validateCodingResponse(value: unknown): Result<CodingValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const source = value as { language?: unknown; source?: unknown; testResults?: unknown };

  // An empty editor is unanswered, not an answer of zero lines.
  if (
    (source.source === undefined || source.source === null || String(source.source).trim() === '') &&
    source.language === undefined
  ) {
    return ok(null);
  }

  const issues: EngineIssue[] = [];

  if (!isLanguage(source.language)) {
    issues.push(issue('value.language', 'not_allowed', 'a programming language is required'));
  }
  if (typeof source.source !== 'string') {
    issues.push(issue('value.source', 'invalid_type', 'the submitted code must be text'));
  } else if (source.source.length > MAX_SOURCE_CHARS) {
    issues.push(
      issue('value.source', 'out_of_range', `the code may be at most ${MAX_SOURCE_CHARS} characters`),
    );
  }

  let testResults: CodeTestResult[] | undefined;
  if (source.testResults !== undefined) {
    const parsed = validateTestResults(source.testResults, 'value.testResults');
    if (!isOk(parsed)) issues.push(...parsed.errors);
    else testResults = parsed.value;
  }

  if (issues.length > 0) return fail(...issues);

  if (typeof source.source === 'string' && source.source.trim().length === 0) {
    return ok(null);
  }

  return ok({
    language: source.language as CodeLanguageKey,
    source: source.source as string,
    ...(testResults === undefined ? {} : { testResults }),
  });
}

const STATUSES = new Set([
  'passed',
  'wrong_output',
  'timeout',
  'runtime_error',
  'compile_error',
  'output_limit',
  'internal_error',
]);

/**
 * Validates results the SERVER attached.
 *
 * Strict, even though the only writer is our own grading path: a result list is
 * what a mark is computed from, so a malformed one must fail loudly rather than
 * be read as "no tests passed". A candidate can never reach this —
 * `save_response()` refuses the `testResults` key outright.
 */
export function validateTestResults(raw: unknown, path = 'testResults'): Result<CodeTestResult[]> {
  if (!Array.isArray(raw)) {
    return fail(issue(path, 'invalid_type', 'test results must be an array'));
  }

  const issues: EngineIssue[] = [];
  const results: CodeTestResult[] = [];
  const seen = new Set<string>();

  raw.forEach((entry, index) => {
    const at = `${path}.${index}`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      issues.push(issue(at, 'invalid_type', 'a test result must be an object'));
      return;
    }

    const { testId, hidden, passed, status, timeMs, memoryKb } = entry as Partial<CodeTestResult>;

    if (typeof testId !== 'string' || !TEST_ID.test(testId)) {
      issues.push(issue(`${at}.testId`, 'invalid_type', 'a test id is required'));
      return;
    }
    if (seen.has(testId)) {
      issues.push(issue(`${at}.testId`, 'duplicate', `two results for test "${testId}"`));
      return;
    }
    seen.add(testId);

    if (typeof passed !== 'boolean') {
      issues.push(issue(`${at}.passed`, 'invalid_type', 'passed must be true or false'));
      return;
    }
    if (typeof status !== 'string' || !STATUSES.has(status)) {
      issues.push(issue(`${at}.status`, 'not_allowed', `unknown status "${String(status)}"`));
      return;
    }
    /**
     * `passed` and `status` must agree.
     *
     * A result that says `passed: true, status: 'timeout'` is a bug in whatever
     * produced it, and silently trusting `passed` would turn that bug into
     * marks. The two are checked against each other rather than one being
     * derived, because both come from the execution service and disagreement is
     * the signal.
     */
    if (passed !== (status === 'passed')) {
      issues.push(
        issue(`${at}.status`, 'inconsistent', `status "${status}" disagrees with passed=${passed}`),
      );
      return;
    }

    results.push({
      testId,
      hidden: hidden === true,
      passed,
      status: status as CodeTestResult['status'],
      ...(typeof timeMs === 'number' && Number.isFinite(timeMs) ? { timeMs } : {}),
      ...(typeof memoryKb === 'number' && Number.isFinite(memoryKb) ? { memoryKb } : {}),
    });
  });

  if (issues.length > 0) return fail(...issues);
  return ok(results);
}

/* ---------------------------------------------------------------------------
 * Scoring
 * ------------------------------------------------------------------------- */

export interface CodingScoreBreakdown {
  score: number;
  /** Weighted fraction of the graded tests that passed, 0…1. */
  fraction: number;
  passed: number;
  total: number;
  weightPassed: number;
  weightTotal: number;
  /** Tests that were expected but have no result at all. */
  missing: string[];
}

/**
 * The arithmetic, separated from the handler so it can be reported as well as
 * applied.
 *
 * ## Which tests count
 *
 * ALL of them — visible and hidden. The visible tests are examples a candidate
 * may run, not a separate category of correctness, and an author who wanted them
 * not to count would have made them hidden. Weighting is what expresses "this one
 * matters more".
 *
 * ## A missing result is a FAILED test, not an absent one
 *
 * If the execution service returned nothing for a test, the candidate's code did
 * not demonstrably pass it. Treating a missing result as "excluded from the
 * denominator" would mean a crashed run scoring full marks on the tests it never
 * reached. The missing ids are reported so a human can see which, because that is
 * also how an execution fault looks.
 */
export function scoreCoding(input: {
  tests: readonly CodeTest[];
  results: readonly CodeTestResult[];
  policy: ScoringPolicy;
}): CodingScoreBreakdown {
  const { tests, results, policy } = input;

  const byId = new Map(results.map((result) => [result.testId, result]));

  let weightTotal = 0;
  let weightPassed = 0;
  let passed = 0;
  const missing: string[] = [];

  for (const test of tests) {
    const weight = typeof test.weight === 'number' && test.weight > 0 ? test.weight : 1;
    weightTotal += weight;

    const result = byId.get(test.id);
    if (!result) {
      missing.push(test.id);
      continue;
    }
    if (result.passed) {
      weightPassed += weight;
      passed += 1;
    }
  }

  /**
   * No tests at all scores ZERO, not full marks.
   *
   * `0/0` is the shape of a bug — authoring validation refuses an item with no
   * hidden tests — and an item that somehow reached grading with nothing to
   * check must not pay out. Awarding the maximum for an empty denominator is how
   * a broken import becomes a hundred full marks.
   */
  const fraction = weightTotal === 0 ? 0 : weightPassed / weightTotal;

  /**
   * `partialCredit: 'none'` means all-or-nothing: every test, or no marks.
   *
   * Both policies are defensible and the author chooses. Partial credit is the
   * usual choice for a coding question — a solution that handles the ordinary
   * cases and fails one edge case has demonstrably done most of the work — and
   * all-or-nothing suits an item where a partly-correct program is worth nothing
   * (a parser, a protocol implementation).
   *
   * `partial_with_penalty` deliberately behaves as plain `partial` here. The
   * penalty in the other types applies to a WRONG answer; a coding submission
   * that fails tests has no analogue, and scoring below zero for code that
   * compiles is not something an examiner means.
   */
  const earned = policy.partialCredit === 'none' ? (fraction >= 1 ? 1 : 0) : fraction;

  return {
    score: roundMarks(earned * policy.maxMarks),
    fraction: roundMarks(fraction),
    passed,
    total: tests.length,
    weightPassed: roundMarks(weightPassed),
    weightTotal: roundMarks(weightTotal),
    missing,
  };
}

/**
 * `grade()` for the registry.
 *
 * Returns 0 when there are no results, which is NOT the same decision the manual
 * types make. A coding item is auto-graded: by the time grading runs, the worker
 * has executed the code against every test, so an absence of results means the
 * candidate submitted nothing — and the grading service refuses to score an
 * attempt whose executions failed rather than reaching here with an empty list.
 * See lib/services/coding: an execution fault fails the job and the attempt stays
 * ungraded, because the absence of a result row is the right way to say "we do
 * not know the score yet" (Pass 8).
 */
export function gradeCoding(
  value: CodingValue,
  answerKey: CodingKey,
  policy: ScoringPolicy,
  payload?: CodingPayload,
): Score {
  if (value === null) return 0;

  const tests = [...(payload?.visibleTests ?? []), ...(answerKey?.hiddenTests ?? [])];
  return scoreCoding({ tests, results: value.testResults ?? [], policy }).score;
}

export const codingHandler: QuestionTypeHandler<
  CodingPayload,
  CodingValue,
  CodingKey,
  CodingPayload
> = {
  key: 'coding',
  /**
   * NOT manual. The marks come from a machine — just not from this one.
   *
   * `manual: true` would park every coding item in the human marking queue, and
   * `grade()` would have to return NEEDS_MANUAL, which is the sentinel for "a
   * person must decide". A person does not decide this; an isolated execution
   * service does, and the engine scores what it reports.
   */
  manual: false,
  validateDefinition: (definition) => validateCodingDefinition(definition),
  toCandidatePayload: (version, presentation) => toCodingCandidatePayload(version, presentation),
  validateResponse: validateCodingResponse,
  grade: gradeCoding,
};
