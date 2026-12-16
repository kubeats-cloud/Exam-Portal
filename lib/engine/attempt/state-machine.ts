import { fail, issue, ok, type Result } from '../result';
import { statusForSubmitReason, type AttemptStatus, type SubmitReason } from '../types';

/**
 * The attempt state machine — pure, and the single definition of which
 * transitions exist (docs/BUILD-SPEC.md §6).
 *
 *   PRECREATED ──start──▶ IN_PROGRESS ──submit────▶ SUBMITTED ──┐
 *        │                     │      ──timeout───▶ AUTO_SUBMITTED
 *        │                     └──────void────────▶ VOIDED      │
 *        └──────void──────────────────────────────▶ VOIDED      │
 *                                                              │
 *            NEEDS_MANUAL ◀──queue_manual───────────────────────┘
 *                 └────────manual_complete──▶ SUBMITTED / AUTO_SUBMITTED
 *
 * SUBMITTED, AUTO_SUBMITTED, NEEDS_MANUAL and VOIDED are terminal for WRITES: an
 * attempt in any of them accepts no further responses. The database enforces the
 * same thing with a trigger, because a candidate's submitted answers are
 * evidence.
 *
 * Pass 8 adds the NEEDS_MANUAL pair. Both edges are the GRADING system's, not a
 * person's: `queue_manual` is drawn by the grading job when it finds an item no
 * machine may mark, and `manual_complete` when the last of those items has been
 * marked. `manual_complete` returns the attempt to the status its submission
 * implies — `statusForSubmitReason()`, the exact inverse of the mapping
 * `finalize_attempt()` applies — so a timed-out paper that needed marking is
 * still a timed-out paper afterwards.
 */

export const ATTEMPT_STATUSES: readonly AttemptStatus[] = [
  'PRECREATED',
  'IN_PROGRESS',
  'SUBMITTED',
  'AUTO_SUBMITTED',
  'NEEDS_MANUAL',
  'VOIDED',
];

export const TERMINAL_STATUSES: readonly AttemptStatus[] = [
  'SUBMITTED',
  'AUTO_SUBMITTED',
  'NEEDS_MANUAL',
  'VOIDED',
];

/**
 * Statuses that mean "the sitting is over and the answers are final".
 *
 * Distinct from TERMINAL_STATUSES by one row: a VOIDED attempt is also finished,
 * but it was annulled rather than sat, so it is never graded and never produces
 * a result. Every status gate about GRADING asks this question, which is why it
 * has a name instead of being spelled out at each call site.
 */
export const FINALISED_STATUSES: readonly AttemptStatus[] = [
  'SUBMITTED',
  'AUTO_SUBMITTED',
  'NEEDS_MANUAL',
];

export function isFinalised(status: AttemptStatus): boolean {
  return FINALISED_STATUSES.includes(status);
}

/** Pass 8: submitted, and at least one item is still with a human marker. */
export function isAwaitingManualMarking(status: AttemptStatus): boolean {
  return status === 'NEEDS_MANUAL';
}

export type AttemptAction =
  | 'start'
  | 'submit'
  | 'timeout'
  | 'invigilator_submit'
  /** Pass 5: the server ended the sitting over the exam's warning allowance. */
  | 'integrity_suspend'
  /** Pass 5: an invigilator put a finalised or suspended attempt back in progress. */
  | 'reopen'
  /** Pass 8: the grading job found an item only a human may mark. */
  | 'queue_manual'
  /** Pass 8: every manual item on this attempt has now been marked. */
  | 'manual_complete'
  | 'void';

const TRANSITIONS: Record<AttemptAction, { from: readonly AttemptStatus[]; to: AttemptStatus }> = {
  start: { from: ['PRECREATED'], to: 'IN_PROGRESS' },
  submit: { from: ['IN_PROGRESS'], to: 'SUBMITTED' },
  timeout: { from: ['IN_PROGRESS'], to: 'AUTO_SUBMITTED' },
  invigilator_submit: { from: ['IN_PROGRESS'], to: 'SUBMITTED' },
  integrity_suspend: { from: ['IN_PROGRESS'], to: 'AUTO_SUBMITTED' },
  /**
   * The only edge that leaves a terminal state, and the only one an invigilator
   * can draw. It exists because a mis-suspended candidate, a browser that died
   * mid-paper or a lab that lost power are real events with a right answer, and
   * "the attempt is terminal" must not be the system's last word on them. Pass 4
   * draws the limit: `canReopen()` refuses once the result has been RELEASED.
   */
  reopen: { from: ['SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL'], to: 'IN_PROGRESS' },
  /**
   * Pass 8. Drawn by the grading job, never by a person — which is why there is
   * no invigilator or examiner action that reaches it.
   */
  queue_manual: { from: ['SUBMITTED', 'AUTO_SUBMITTED'], to: 'NEEDS_MANUAL' },
  /**
   * Pass 8. The target here is a LIE that `applyManualCompletion()` corrects:
   * this table maps an action to one status, and this edge's real target depends
   * on the attempt's submit reason. Every caller goes through that function.
   */
  manual_complete: { from: ['NEEDS_MANUAL'], to: 'SUBMITTED' },
  void: { from: ['PRECREATED', 'IN_PROGRESS'], to: 'VOIDED' },
};

export const REASON_FOR_ACTION: Record<
  Exclude<AttemptAction, 'start' | 'void' | 'reopen' | 'queue_manual' | 'manual_complete'>,
  SubmitReason
> = {
  submit: 'user',
  timeout: 'timeout',
  invigilator_submit: 'invigilator',
  integrity_suspend: 'integrity_suspended',
};

/** Actions that END a sitting, and therefore carry a submit reason. */
function isFinalisation(
  action: AttemptAction,
): action is Exclude<
  AttemptAction,
  'start' | 'void' | 'reopen' | 'queue_manual' | 'manual_complete'
> {
  return (
    action !== 'start' &&
    action !== 'void' &&
    action !== 'reopen' &&
    // Pass 8: the marking edges do not end a sitting — it ended already.
    action !== 'queue_manual' &&
    action !== 'manual_complete'
  );
}

/**
 * Where an attempt goes when its last manual item is marked (Pass 8).
 *
 * `manual_complete` is the one transition whose target is not a constant, so it
 * gets its own function rather than a wrong row in the table. The target is the
 * status the attempt's own submission implies, which keeps "how did this sitting
 * end" answerable after marking exactly as it was before.
 */
export function applyManualCompletion(
  from: AttemptStatus,
  reason: SubmitReason | null,
): Result<{ status: AttemptStatus; alreadyFinal: boolean }> {
  if (from !== 'NEEDS_MANUAL') {
    // Idempotent: the grading job and the queue's sweeper can both notice the
    // last mark, and the second one to arrive must be a no-op rather than an
    // error, exactly as a doubled auto-submit is.
    if (isFinalised(from)) return ok({ status: from, alreadyFinal: true });
    return fail(
      issue(
        'status',
        'not_allowed',
        `cannot complete manual marking for an attempt that is ${from}`,
      ),
    );
  }

  return ok({ status: statusForSubmitReason(reason), alreadyFinal: false });
}

export function isTerminal(status: AttemptStatus): boolean {
  return TERMINAL_STATUSES.includes(status);
}

/** Whether responses may still be written. The one question the save path asks. */
export function acceptsWrites(status: AttemptStatus): boolean {
  return status === 'IN_PROGRESS';
}

export function canTransition(from: AttemptStatus, action: AttemptAction): boolean {
  return TRANSITIONS[action].from.includes(from);
}

export function nextStatus(action: AttemptAction): AttemptStatus {
  return TRANSITIONS[action].to;
}

/**
 * Applies a transition, or explains why it is impossible.
 *
 * `alreadyThere` distinguishes a genuine conflict from an idempotent repeat: the
 * delayed auto-submit job firing after a candidate has already submitted is not
 * an error, it is a no-op. That distinction is what makes the job safe to retry.
 */
export function applyTransition(
  from: AttemptStatus,
  action: AttemptAction,
): Result<{ status: AttemptStatus; reason: SubmitReason | null; alreadyFinal: boolean }> {
  const target = TRANSITIONS[action].to;

  if (from === target) {
    return ok({
      status: from,
      reason: isFinalisation(action) ? REASON_FOR_ACTION[action] : null,
      alreadyFinal: isTerminal(from),
    });
  }

  // Any finalisation applied to an already-finalised attempt is a no-op, not a
  // failure — the auto-submit job and an explicit submit can race. REOPEN is the
  // exception: acting on a terminal attempt is the entire point of it. So are
  // Pass 8's marking edges, which act on finalised attempts by definition.
  if (
    isTerminal(from) &&
    action !== 'start' &&
    action !== 'reopen' &&
    action !== 'queue_manual' &&
    action !== 'manual_complete'
  ) {
    return ok({ status: from, reason: null, alreadyFinal: true });
  }

  if (!canTransition(from, action)) {
    return fail(
      issue(
        'status',
        'not_allowed',
        `cannot ${action} an attempt that is ${from}`,
      ),
    );
  }

  return ok({
    status: target,
    reason: isFinalisation(action) ? REASON_FOR_ACTION[action] : null,
    alreadyFinal: false,
  });
}

/**
 * Whether a response write should be accepted, given the attempt's state and the
 * incoming seq. Mirrors the rules the database enforces, so the service can
 * refuse early with a clear message rather than relying on a constraint error.
 */
export function acceptResponseWrite(params: {
  status: AttemptStatus;
  storedSeq: number | null;
  incomingSeq: number;
  /** Pass 5: an invigilator has stopped the clock. */
  paused?: boolean;
  /**
   * Pass 5: false when this write comes from an exam session that a newer one
   * has superseded. One candidate, one live session — the superseded tab must
   * not keep answering alongside the one that replaced it.
   */
  sessionValid?: boolean;
}): Result<{ accept: true }> {
  /**
   * ORDER MATTERS, and this is the order a candidate needs.
   *
   * STATUS first: once an attempt is finalised, whose session the write came
   * from and whether an invigilator had paused it are both moot, and "this
   * attempt was already submitted" is the only answer that tells the candidate
   * anything. (Checking the session first made a late write after a timeout
   * report "this exam is open in another window", which is true and useless.)
   *
   * Then the SESSION, because "go back to the other window" is actionable.
   * Then the PAUSE, which resolves itself.
   */
  if (!acceptsWrites(params.status)) {
    return fail(
      issue(
        'status',
        'not_allowed',
        params.status === 'PRECREATED'
          ? 'this attempt has not been started yet'
          : params.status === 'NEEDS_MANUAL'
            ? 'this attempt has been submitted and is being marked; no further changes can be saved'
            : 'this attempt was already submitted; no further changes can be saved',
      ),
    );
  }

  if (params.sessionValid === false) {
    return fail(
      issue(
        'sessionId',
        'not_allowed',
        'this exam has been opened in another window or on another device; this session is no longer active',
      ),
    );
  }

  if (params.paused === true) {
    return fail(
      issue(
        'status',
        'not_allowed',
        'an invigilator has paused this exam; answers cannot be saved until it is resumed',
      ),
    );
  }

  if (!Number.isInteger(params.incomingSeq) || params.incomingSeq < 0) {
    return fail(issue('seq', 'invalid_type', 'seq must be a whole number of 0 or more'));
  }

  if (params.storedSeq !== null && params.incomingSeq <= params.storedSeq) {
    return fail(
      issue(
        'seq',
        'inconsistent',
        `a newer answer is already saved (stored seq ${params.storedSeq}, received ${params.incomingSeq})`,
      ),
    );
  }

  return ok({ accept: true });
}

/* ---------------------------------------------------------------------------
 * Palette — the five states the runner shows, by colour AND shape.
 * Derived here rather than in the component so the counts are testable.
 * ------------------------------------------------------------------------- */

export type PaletteState =
  | 'not_visited'
  | 'not_answered'
  | 'answered'
  | 'marked'
  | 'answered_marked';

export const PALETTE_STATES: readonly PaletteState[] = [
  'not_visited',
  'not_answered',
  'answered',
  'marked',
  'answered_marked',
];

export interface ItemProgress {
  visited: boolean;
  answered: boolean;
  flagged: boolean;
}

export function paletteState(progress: ItemProgress): PaletteState {
  if (progress.flagged) return progress.answered ? 'answered_marked' : 'marked';
  if (progress.answered) return 'answered';
  return progress.visited ? 'not_answered' : 'not_visited';
}

export type PaletteCounts = Record<PaletteState, number>;

export function paletteCounts(items: readonly ItemProgress[]): PaletteCounts {
  const counts: PaletteCounts = {
    not_visited: 0,
    not_answered: 0,
    answered: 0,
    marked: 0,
    answered_marked: 0,
  };
  for (const item of items) counts[paletteState(item)] += 1;
  return counts;
}

/** What the submit summary shows: answered, marked and untouched totals. */
export function submissionSummary(items: readonly ItemProgress[]): {
  total: number;
  answered: number;
  unanswered: number;
  marked: number;
} {
  const counts = paletteCounts(items);
  const answered = counts.answered + counts.answered_marked;
  return {
    total: items.length,
    answered,
    unanswered: items.length - answered,
    marked: counts.marked + counts.answered_marked,
  };
}
