import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type {
  ChoicePayload,
  MatchEntry,
  MediaRef,
  QuestionMedia,
  QuestionOption,
  ScoringPolicy,
} from '../types';

/**
 * Helpers shared by the question-type handlers. Pure, like everything under
 * lib/engine: no I/O, no clock, no randomness.
 */

/**
 * question_versions.default_marks / negative_marks are numeric(8,3), so the
 * engine rounds to the same precision. Without this, proportional partial credit
 * returns values like 0.30000000000000004 that no longer round-trip through the
 * database or compare cleanly in a test table.
 */
export function roundMarks(marks: number): number {
  const rounded = Math.round(marks * 1000) / 1000;
  // Collapse -0 to 0. `-Math.abs(0)` is -0, which would otherwise travel into a
  // score column and compare unequal to 0 under Object.is.
  return rounded === 0 ? 0 : rounded;
}

export const MIN_CHOICE_OPTIONS = 2;
export const MAX_CHOICE_OPTIONS = 26;

/** A finite, non-NaN number. Rejects Infinity, -Infinity and NaN. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validates the shared `{ options: [...] }` payload used by every choice type. */
export function validateChoicePayload(
  payload: unknown,
  path = 'payload',
  { min = MIN_CHOICE_OPTIONS, max = MAX_CHOICE_OPTIONS }: { min?: number; max?: number } = {},
): Result<ChoicePayload> {
  const issues: EngineIssue[] = [];

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const options = (payload as { options?: unknown }).options;
  if (!Array.isArray(options)) {
    return fail(issue(`${path}.options`, 'required', 'payload.options must be an array'));
  }

  if (options.length < min) {
    issues.push(
      issue(`${path}.options`, 'out_of_range', `at least ${min} options are required`),
    );
  }
  if (options.length > max) {
    issues.push(issue(`${path}.options`, 'out_of_range', `at most ${max} options are allowed`));
  }

  const seen = new Set<string>();
  const cleaned: QuestionOption[] = [];

  options.forEach((raw, index) => {
    const at = `${path}.options.${index}`;
    if (typeof raw !== 'object' || raw === null) {
      issues.push(issue(at, 'invalid_type', 'option must be an object'));
      return;
    }
    const { id, text } = raw as { id?: unknown; text?: unknown };

    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(issue(`${at}.id`, 'required', 'option id is required'));
      return;
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      issues.push(issue(`${at}.text`, 'required', 'option text is required'));
      return;
    }
    if (seen.has(id)) {
      issues.push(issue(`${at}.id`, 'duplicate', `duplicate option id "${id}"`));
      return;
    }
    seen.add(id);
    cleaned.push({ id, text });
  });

  if (issues.length > 0) return fail(...issues);
  return ok({ options: cleaned });
}

/**
 * Applies a per-attempt permutation to the authored option list.
 *
 * `optionOrder` holds indices into `options`. It must be a true permutation —
 * every index exactly once — or the candidate would see a paper with a missing
 * or duplicated option. Omitting it keeps the authored order.
 */
export function applyOptionOrder(
  options: readonly QuestionOption[],
  optionOrder?: readonly number[],
): Result<QuestionOption[]> {
  if (optionOrder === undefined) return ok([...options]);

  if (optionOrder.length !== options.length) {
    return fail(
      issue(
        'optionOrder',
        'inconsistent',
        `optionOrder has ${optionOrder.length} entries for ${options.length} options`,
      ),
    );
  }

  const seen = new Set<number>();
  const ordered: QuestionOption[] = [];

  for (const [position, index] of optionOrder.entries()) {
    if (!Number.isInteger(index) || index < 0 || index >= options.length) {
      return fail(
        issue(`optionOrder.${position}`, 'out_of_range', `index ${index} is out of range`),
      );
    }
    if (seen.has(index)) {
      return fail(issue(`optionOrder.${position}`, 'duplicate', `index ${index} appears twice`));
    }
    seen.add(index);
    const option = options[index];
    if (option === undefined) {
      return fail(issue(`optionOrder.${position}`, 'out_of_range', `index ${index} is missing`));
    }
    ordered.push(option);
  }

  return ok(ordered);
}

/** Validates a scoring policy before it is used to grade. */
export function validatePolicy(policy: ScoringPolicy, path = 'policy'): Result<ScoringPolicy> {
  const issues: EngineIssue[] = [];

  if (!isFiniteNumber(policy.maxMarks) || policy.maxMarks <= 0) {
    issues.push(issue(`${path}.maxMarks`, 'out_of_range', 'maxMarks must be greater than 0'));
  }
  if (!isFiniteNumber(policy.negativeMarks) || policy.negativeMarks < 0) {
    issues.push(
      issue(`${path}.negativeMarks`, 'out_of_range', 'negativeMarks must be 0 or greater'),
    );
  }
  if (issues.length > 0) return fail(...issues);
  return ok(policy);
}

/** The penalty for a wrong answer, as a negative number (or 0 when none applies). */
export function penalty(policy: ScoringPolicy): number {
  return roundMarks(-Math.abs(policy.negativeMarks));
}

/** Full marks for a fully correct answer. */
export function fullMarks(policy: ScoringPolicy): number {
  return roundMarks(policy.maxMarks);
}

/* ---------------------------------------------------------------------------
 * Pass 7 — media on questions, and the shared "list of identified entries"
 * ------------------------------------------------------------------------- */

/** A uuid, in the one form Postgres prints a `media_assets.id` as. */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const MAX_ALT_TEXT = 500;

/**
 * Validates one image reference.
 *
 * Alt text being REQUIRED is the whole point of this function: the upload
 * endpoint demands it, the authoring form demands it, Postgres has a CHECK that
 * demands it, and so does this. Four layers for one rule looks excessive until
 * you remember the failure mode — a blind candidate sitting a paper with a
 * question they cannot read, discovered at 09:00 on exam day.
 */
export function validateMediaRef(value: unknown, path: string): Result<MediaRef> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(issue(path, 'invalid_type', 'an image reference must be an object'));
  }

  const { assetId, alt } = value as { assetId?: unknown; alt?: unknown };
  const issues: EngineIssue[] = [];

  if (typeof assetId !== 'string' || !UUID_RE.test(assetId.trim())) {
    issues.push(issue(`${path}.assetId`, 'invalid_type', 'assetId must be a media asset id'));
  }
  if (typeof alt !== 'string' || alt.trim().length === 0) {
    issues.push(
      issue(
        `${path}.alt`,
        'required',
        'alternative text is required for every image — describe what the picture shows',
      ),
    );
  } else if (alt.trim().length > MAX_ALT_TEXT) {
    issues.push(
      issue(
        `${path}.alt`,
        'out_of_range',
        `alternative text must be at most ${MAX_ALT_TEXT} characters`,
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok({ assetId: (assetId as string).trim(), alt: (alt as string).trim() });
}

/**
 * Validates the optional `media` block of any payload.
 *
 * `knownIds` is the set of ids a `parts` key may refer to — the option, prompt,
 * target or item ids of the payload it hangs on. A picture pinned to something
 * the question does not contain is an authoring mistake that would otherwise
 * surface as an image nobody ever sees.
 */
export function validateQuestionMedia(
  payload: unknown,
  knownIds: readonly string[],
  path = 'payload.media',
): Result<QuestionMedia | undefined> {
  const raw = (payload as { media?: unknown } | null | undefined)?.media;
  if (raw === undefined || raw === null) return ok(undefined);

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(issue(path, 'invalid_type', 'media must be an object'));
  }

  const issues: EngineIssue[] = [];
  const media: QuestionMedia = {};

  const stem = (raw as { stem?: unknown }).stem;
  if (stem !== undefined && stem !== null) {
    const ref = validateMediaRef(stem, `${path}.stem`);
    if (isOk(ref)) media.stem = ref.value;
    else issues.push(...ref.errors);
  }

  const parts = (raw as { parts?: unknown }).parts;
  if (parts !== undefined && parts !== null) {
    if (typeof parts !== 'object' || Array.isArray(parts)) {
      issues.push(issue(`${path}.parts`, 'invalid_type', 'media.parts must be an object'));
    } else {
      const known = new Set(knownIds);
      const cleaned: Record<string, MediaRef> = {};
      for (const [id, entry] of Object.entries(parts as Record<string, unknown>)) {
        if (!known.has(id)) {
          issues.push(
            issue(
              `${path}.parts.${id}`,
              'inconsistent',
              `"${id}" is not one of this question's options`,
            ),
          );
          continue;
        }
        const ref = validateMediaRef(entry, `${path}.parts.${id}`);
        if (isOk(ref)) cleaned[id] = ref.value;
        else issues.push(...ref.errors);
      }
      if (Object.keys(cleaned).length > 0) media.parts = cleaned;
    }
  }

  if (issues.length > 0) return fail(...issues);
  return ok(Object.keys(media).length > 0 ? media : undefined);
}

/** Spreads `media` onto a candidate payload only when there is one. */
export function withMedia<T extends object>(payload: T, media: QuestionMedia | undefined): T {
  return media === undefined ? payload : { ...payload, media };
}

/** Every id a payload's media may be pinned to, for `validateQuestionMedia`. */
export function mediaTargetIds(
  ...lists: ReadonlyArray<readonly { id: string }[] | undefined>
): string[] {
  return lists.flatMap((list) => (list ?? []).map((entry) => entry.id));
}

export const MIN_LIST_ENTRIES = 2;
export const MAX_LIST_ENTRIES = 20;

/**
 * Validates a list of `{ id, text }` entries — matching prompts, matching
 * targets, ordering items.
 *
 * Deliberately not `validateChoicePayload`: that validates the whole
 * `{ options }` wrapper, and its ceiling is the 26 letters an option list can
 * be labelled with. A matching item with 26 prompts on screen is unusable,
 * hence the tighter cap here.
 */
export function validateEntryList(
  value: unknown,
  path: string,
  { min = MIN_LIST_ENTRIES, max = MAX_LIST_ENTRIES }: { min?: number; max?: number } = {},
): Result<MatchEntry[]> {
  if (!Array.isArray(value)) {
    return fail(issue(path, 'required', `${path} must be an array`));
  }

  const issues: EngineIssue[] = [];
  if (value.length < min) {
    issues.push(issue(path, 'out_of_range', `at least ${min} entries are required`));
  }
  if (value.length > max) {
    issues.push(issue(path, 'out_of_range', `at most ${max} entries are allowed`));
  }

  const seen = new Set<string>();
  const cleaned: MatchEntry[] = [];

  value.forEach((raw, index) => {
    const at = `${path}.${index}`;
    if (typeof raw !== 'object' || raw === null) {
      issues.push(issue(at, 'invalid_type', 'entry must be an object'));
      return;
    }
    const { id, text } = raw as { id?: unknown; text?: unknown };
    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(issue(`${at}.id`, 'required', 'entry id is required'));
      return;
    }
    if (typeof text !== 'string' || text.trim().length === 0) {
      issues.push(issue(`${at}.text`, 'required', 'entry text is required'));
      return;
    }
    if (seen.has(id)) {
      issues.push(issue(`${at}.id`, 'duplicate', `duplicate entry id "${id}"`));
      return;
    }
    seen.add(id);
    cleaned.push({ id, text });
  });

  if (issues.length > 0) return fail(...issues);
  return ok(cleaned);
}

/**
 * Turns a credit fraction into marks under the three scoring policies.
 *
 * Shared by matching and ordering so the two types cannot drift apart about
 * what "partial" means. `credit` is the share of the item earned (0…1) and
 * `wrong` the share actively got wrong; what the candidate simply left alone is
 * `1 − credit − wrong` and costs marks under neither policy.
 *
 *   'none'                 exact → +maxMarks, anything else → −negativeMarks
 *   'partial'              +maxMarks × credit
 *   'partial_with_penalty' +maxMarks × credit − negativeMarks × wrong
 *
 * Under the penalty policy a wholly wrong answer scores exactly −negativeMarks
 * and a wholly right one exactly +maxMarks, so both ends of the scale are the
 * numbers the paper advertises.
 *
 * An unanswered item must never reach here: the handlers return 0 first.
 */
export function scoreFromCredit(policy: ScoringPolicy, credit: number, wrong: number): number {
  const exact = credit >= 1;

  switch (policy.partialCredit) {
    case 'none':
      return exact ? fullMarks(policy) : penalty(policy);
    case 'partial':
      return exact ? fullMarks(policy) : roundMarks(policy.maxMarks * credit);
    case 'partial_with_penalty':
      return exact
        ? fullMarks(policy)
        : roundMarks(policy.maxMarks * credit - Math.abs(policy.negativeMarks) * wrong);
  }
}
