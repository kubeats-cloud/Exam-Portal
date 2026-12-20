import { fail, issue, ok, type EngineIssue, type Result } from '../result';
import { NAVIGATION_MODES, TIMING_MODES } from '../exam/types';
import type { NavigationMode, ResolvedExamMode, TimingMode } from './types';

/**
 * Reading `exam_versions.settings_jsonb.navigation` and `.timing`.
 *
 * Same two-speed shape as the Pass 5 integrity policy and the Pass 9 proctoring
 * policy, for the same reason: a PUBLISHED exam version is frozen, so a version
 * published in Pass 2 carries whatever Pass 2 wrote and must keep delivering.
 *
 *   resolve...   forgiving. Used when READING a frozen version. Absence and
 *                nonsense both become the Pass 3 behaviour - free navigation on
 *                one clock - because that is what every exam published before
 *                this pass actually ran as, and changing the meaning of their
 *                stored settings retrospectively would change their papers.
 *   validate...  strict. Used at PUBLISH, where an author typing nonsense should
 *                be told before the version is frozen around it. The per-field
 *                half lives in lib/engine/exam/validate.ts with the rest of
 *                publish validation; the cross-cutting half is at the foot of
 *                this file.
 *
 * ## The input vocabulary is wider than the stored one
 *
 * BUILD-SPEC §14 and the Pass 10 brief call the timing modes `global` and
 * `per_section`; Pass 2 stored them as `exam` and `section` and three passes of
 * published versions carry those words. So both spellings are ACCEPTED and one
 * is STORED - the Pass 2 treatment of `hold_until_close`/`after_close`. Storing
 * two vocabularies would mean every reader had to know both for ever.
 */

export const DEFAULT_EXAM_MODE: ResolvedExamMode = {
  navigation: 'free',
  allowBackward: true,
  allowSectionReentry: false,
  timing: 'exam',
};

/** Input spellings accepted for a timing mode, mapped to what is stored. */
const TIMING_ALIASES: Record<string, TimingMode> = {
  exam: 'exam',
  global: 'exam',
  whole_exam: 'exam',
  section: 'section',
  per_section: 'section',
  sectional: 'section',
};

/** Input spellings accepted for a navigation mode. */
const NAVIGATION_ALIASES: Record<string, NavigationMode> = {
  free: 'free',
  open: 'free',
  linear: 'linear',
  forward_only: 'linear',
  sectional: 'sectional',
  section_locked: 'sectional',
};

function canonical(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return key.length > 0 ? key : null;
}

export function normaliseTimingMode(raw: unknown): TimingMode | null {
  const key = canonical(raw);
  return key === null ? null : TIMING_ALIASES[key] ?? null;
}

export function normaliseNavigationMode(raw: unknown): NavigationMode | null {
  const key = canonical(raw);
  return key === null ? null : NAVIGATION_ALIASES[key] ?? null;
}

function readBoolean(
  source: Record<string, unknown>,
  camel: string,
  snake: string,
  fallback: boolean,
): boolean {
  if (typeof source[camel] === 'boolean') return source[camel];
  if (typeof source[snake] === 'boolean') return source[snake] as boolean;
  return fallback;
}

/**
 * The exam's mode, from whatever its settings say.
 *
 * Two fields are DERIVED rather than read, because each is the definition of its
 * mode rather than an option within it:
 *
 *   * `allowBackward` is false under `linear`, whatever the stored flag says. A
 *     linear paper that let a candidate revise an earlier answer would not be
 *     linear. Publish validation refuses the combination - but a version frozen
 *     by a hand-edited row, an import or a future bug must not be able to
 *     deliver as a contradiction.
 *   * `allowSectionReentry` is false outside `sectional`, for the same reason:
 *     there is no "leaving a section" to come back from when sections are not
 *     the unit of navigation.
 */
export function resolveExamMode(settings: unknown): ResolvedExamMode {
  if (typeof settings !== 'object' || settings === null) return { ...DEFAULT_EXAM_MODE };

  const source = settings as Record<string, unknown>;
  const navigationBlock =
    typeof source.navigation === 'object' && source.navigation !== null
      ? (source.navigation as Record<string, unknown>)
      : {};
  const timingBlock =
    typeof source.timing === 'object' && source.timing !== null
      ? (source.timing as Record<string, unknown>)
      : {};

  const navigation =
    normaliseNavigationMode(navigationBlock.mode) ?? DEFAULT_EXAM_MODE.navigation;
  const timing = normaliseTimingMode(timingBlock.mode) ?? DEFAULT_EXAM_MODE.timing;

  const storedBackward = readBoolean(
    navigationBlock,
    'allowBackward',
    'allow_backward',
    DEFAULT_EXAM_MODE.allowBackward,
  );
  const storedReentry = readBoolean(
    navigationBlock,
    'allowSectionReentry',
    'allow_section_reentry',
    DEFAULT_EXAM_MODE.allowSectionReentry,
  );

  return {
    navigation,
    allowBackward: navigation === 'linear' ? false : storedBackward,
    allowSectionReentry: navigation === 'sectional' ? storedReentry : false,
    timing,
  };
}

/** True when each section carries its own clock. */
export function isSectionTimed(mode: ResolvedExamMode): boolean {
  return mode.timing === 'section';
}

/** True when sections are the unit of navigation. */
export function isSectionNavigated(mode: ResolvedExamMode): boolean {
  return mode.navigation === 'sectional';
}

/**
 * Does this mode need per-section state at all?
 *
 * The answer decides whether the delivery path materialises `attempt_sections`
 * rows and arms per-section lock jobs. A free, exam-timed paper - which is every
 * exam published before this pass - pays for none of it.
 */
export function needsSectionState(mode: ResolvedExamMode): boolean {
  return isSectionTimed(mode) || isSectionNavigated(mode);
}

/**
 * The facts the ready screen states before the candidate signs the declaration.
 *
 * Here rather than in the component for the Pass 5 reason: a candidate agreeing
 * to a rule they have not been shown is not agreeing to anything, and "you
 * cannot go back" is a poor thing to discover on question four. The component
 * renders these sentences; it does not decide them.
 */
export function describeExamMode(mode: ResolvedExamMode, sectionCount: number): string[] {
  const lines: string[] = [];

  if (mode.navigation === 'linear') {
    lines.push(
      'This paper is answered in order. Once you have answered a question and then answered a later ' +
        'one, you cannot go back and change it. A question you SKIP stays open, so you can return ' +
        'to it.',
    );
  } else if (mode.navigation === 'sectional') {
    lines.push(
      sectionCount > 1
        ? `This paper has ${sectionCount} sections, attempted one at a time and in order.`
        : 'This paper is attempted one section at a time.',
    );
    lines.push(
      mode.allowSectionReentry
        ? 'You may return to a section you have left for as long as its time remains.'
        : 'When you leave a section it is locked and cannot be reopened. You will be asked to ' +
            'confirm before that happens.',
    );
  }

  if (mode.timing === 'section') {
    lines.push(
      'Each section has its own time limit, shown while you are in it. When a section runs out of ' +
        'time that section locks and you move on to the next one - the exam itself does not end.',
    );
  }

  return lines;
}

/**
 * Publish-time validation of the mode as a WHOLE, across settings and sections.
 *
 * The per-field checks (is the mode spelled correctly, does linear contradict
 * `allowBackward`) and the "section timing needs section durations" check live
 * in lib/engine/exam/validate.ts, where the rest of publish validation is. These
 * are the two rules that only make sense once settings and sections are both
 * known.
 */
export function validateExamModeShape(input: {
  mode: ResolvedExamMode;
  sectionCount: number;
  /** How many sections carry a positive duration of their own. */
  timedSectionCount: number;
  path?: string;
}): Result<ResolvedExamMode> {
  const path = input.path ?? 'settings';
  const issues: EngineIssue[] = [];

  if (!NAVIGATION_MODES.includes(input.mode.navigation)) {
    issues.push(
      issue(
        `${path}.navigation.mode`,
        'not_allowed',
        `navigation mode must be one of: ${NAVIGATION_MODES.join(', ')}`,
      ),
    );
  }
  if (!TIMING_MODES.includes(input.mode.timing)) {
    issues.push(
      issue(
        `${path}.timing.mode`,
        'not_allowed',
        `timing mode must be one of: ${TIMING_MODES.join(', ')}`,
      ),
    );
  }

  /**
   * Sectional navigation over ONE section is not sectional navigation - it is a
   * free paper with a confirmation dialog in front of it. Refused at publish
   * rather than quietly delivered, because the author plainly meant something.
   */
  if (input.mode.navigation === 'sectional' && input.sectionCount < 2) {
    issues.push(
      issue(
        `${path}.navigation.mode`,
        'inconsistent',
        'sectional navigation needs at least two sections; a one-section paper has nothing to lock',
      ),
    );
  }

  /**
   * Per-section timing with no section clocks would leave every section open
   * until the exam deadline: a setting that enforces nothing, which is Pass 6's
   * inert-security-option mistake in another costume.
   */
  if (input.mode.timing === 'section' && input.timedSectionCount < input.sectionCount) {
    issues.push(
      issue(
        `${path}.timing.mode`,
        'inconsistent',
        'per-section timing requires every section to carry its own duration',
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(input.mode);
}
