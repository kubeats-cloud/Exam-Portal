import { fail, issue, ok, type Result } from '../result';
import { RELEASE_POLICIES, type ExamSettings, type ReleasePolicy } from '../exam/types';

/**
 * Release policy — when a graded result becomes visible to the candidate
 * (docs/BUILD-SPEC.md §11).
 *
 * The default is to HOLD. A result exists the moment grading finishes, but a
 * candidate sees nothing but their receipt until it is released, because in a
 * lab sitting there is always someone still working.
 *
 * Three policies, all stored in `exam_versions.settings_jsonb.feedback`:
 *
 *   after_close  (default)  released automatically at `schedules.closes_at`
 *   immediate               released as soon as grading finishes
 *   manual                  released only by a staff action
 *
 * `hold_until_close` and `instant` are accepted as input spellings of the first
 * two; the canonical stored values are unchanged, so a version published in
 * Pass 2 still reads correctly.
 */

/** Input aliases, so both vocabularies work on the wire. */
export const RELEASE_POLICY_ALIASES: Readonly<Record<string, ReleasePolicy>> = Object.freeze({
  hold_until_close: 'after_close',
  instant: 'immediate',
  on_close: 'after_close',
});

export const DEFAULT_RELEASE_POLICY: ReleasePolicy = 'after_close';

/** Maps any accepted spelling to its canonical policy, or null if unknown. */
export function normaliseReleasePolicy(value: unknown): ReleasePolicy | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  if ((RELEASE_POLICIES as readonly string[]).includes(key)) return key as ReleasePolicy;
  return RELEASE_POLICY_ALIASES[key] ?? null;
}

/** The policy in force for an exam version, falling back to the default. */
export function releasePolicyOf(
  settings: Pick<ExamSettings, 'feedback'> | null | undefined,
): ReleasePolicy {
  return normaliseReleasePolicy(settings?.feedback?.releasePolicy) ?? DEFAULT_RELEASE_POLICY;
}

export type ReleaseTrigger = 'grading' | 'window_close' | 'manual';

export type ReleaseRefusal =
  | 'already_released'
  | 'policy_holds_until_close'
  | 'policy_requires_manual_release'
  | 'window_not_closed_yet';

export interface ReleaseDecisionInput {
  policy: ReleasePolicy;
  trigger: ReleaseTrigger;
  /** When the schedule closes, epoch ms. */
  closesAtMs: number;
  nowMs: number;
  alreadyReleased: boolean;
}

export type ReleaseDecision =
  | { release: true; trigger: ReleaseTrigger }
  | { release: false; reason: ReleaseRefusal };

/**
 * Whether a result should be released right now.
 *
 * A manual staff release always wins — that is the override an exam controller
 * needs when a policy turns out to be wrong — and it is the one trigger that
 * does not consult the clock. The automatic triggers are deliberately narrow:
 * each policy has exactly one moment at which it releases on its own.
 */
export function releaseDecision(input: ReleaseDecisionInput): ReleaseDecision {
  if (input.alreadyReleased) return { release: false, reason: 'already_released' };

  if (input.trigger === 'manual') return { release: true, trigger: 'manual' };

  if (input.trigger === 'grading') {
    if (input.policy === 'immediate') return { release: true, trigger: 'grading' };
    return {
      release: false,
      reason:
        input.policy === 'manual'
          ? 'policy_requires_manual_release'
          : 'policy_holds_until_close',
    };
  }

  // trigger === 'window_close'
  if (input.policy === 'manual') {
    return { release: false, reason: 'policy_requires_manual_release' };
  }

  if (!Number.isFinite(input.closesAtMs) || input.nowMs < input.closesAtMs) {
    return { release: false, reason: 'window_not_closed_yet' };
  }

  /**
   * `immediate` releases at grading, so a result reaching this point under that
   * policy means the grading-time release never happened — a queue outage, a
   * worker restart, a grading job that failed after writing the result. Release
   * it rather than refusing: the close-time pass is the self-healing path, and a
   * candidate whose policy promised an instant result must not end up with the
   * only permanently hidden one in the cohort.
   */
  return { release: true, trigger: 'window_close' };
}

/**
 * When the automatic release job should fire, or null if the policy never
 * releases on its own.
 *
 * `immediate` returns null deliberately: it is released by the grading job, not
 * by a timer, so scheduling one would be a second code path to the same state.
 */
export function releaseAtMs(policy: ReleasePolicy, closesAtMs: number): number | null {
  if (policy !== 'after_close') return null;
  if (!Number.isFinite(closesAtMs)) return null;
  return closesAtMs;
}

/* ---------------------------------------------------------------------------
 * What a candidate may see
 * ------------------------------------------------------------------------- */

export interface VisibilityInput {
  /** Null while the result is held. */
  releasedAtMs: number | null;
  nowMs: number;
  feedback: Pick<
    ExamSettings['feedback'],
    'showScore' | 'showCorrectAnswers' | 'showSectionBreakdown'
  >;
  /** True once `schedules.closes_at` has passed. */
  windowClosed: boolean;
  /** Attempts on the same schedule that are still PRECREATED or IN_PROGRESS. */
  liveAttempts: number;
}

export interface ResultVisibility {
  released: boolean;
  showScore: boolean;
  showSectionBreakdown: boolean;
  /** Whether the candidate may see the correct answers for their own paper. */
  showCorrectAnswers: boolean;
}

/**
 * What this candidate may be shown, right now.
 *
 * Everything is gated on release. The answer review is gated twice over:
 *
 *   1. the exam must opt in (`feedback.showCorrectAnswers`), and
 *   2. no sitting may still be open — the window has closed, or every attempt on
 *      the schedule is already finalised.
 *
 * (2) is the part that matters. Under an `immediate` policy a candidate who
 * finishes in ten minutes would otherwise be handed the answer key while the rest
 * of the lab is still working, which is a key leak dressed up as a feature.
 * Releasing the SCORE early is fine; releasing the KEY early is not.
 */
export function resultVisibility(input: VisibilityInput): ResultVisibility {
  const released = input.releasedAtMs !== null && input.nowMs >= input.releasedAtMs;

  if (!released) {
    return {
      released: false,
      showScore: false,
      showSectionBreakdown: false,
      showCorrectAnswers: false,
    };
  }

  const sittingsFinished = input.windowClosed || input.liveAttempts === 0;

  return {
    released: true,
    showScore: input.feedback.showScore !== false,
    showSectionBreakdown: input.feedback.showSectionBreakdown !== false,
    showCorrectAnswers: input.feedback.showCorrectAnswers === true && sittingsFinished,
  };
}

/** Validates a release policy arriving from outside, with a readable error. */
export function parseReleasePolicy(value: unknown): Result<ReleasePolicy> {
  const policy = normaliseReleasePolicy(value);
  if (policy === null) {
    return fail(
      issue(
        'releasePolicy',
        'not_allowed',
        `unknown release policy "${String(value)}"; expected one of: ` +
          `${RELEASE_POLICIES.join(', ')} (aliases: ${Object.keys(RELEASE_POLICY_ALIASES).join(', ')})`,
      ),
    );
  }
  return ok(policy);
}
