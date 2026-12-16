import {
  CLIENT_REPORTABLE_EVENT_TYPES,
  COUNTABLE_EVENT_TYPES,
  INTEGRITY_EVENT_TYPES,
  type IntegrityEventType,
  type IntegrityStateView,
  type ResolvedIntegrity,
} from './types';

/**
 * Counting, and the decision that follows from it.
 *
 * ## Where the count comes from
 *
 * NOT from here, and never from the browser. The count is `count(*)` over
 * `integrity_events` rows the server wrote, produced inside the same transaction
 * as the insert. This module is handed that number and says what should happen
 * next — the same division of labour as the deadline in Pass 3, where the engine
 * owns the allowance and Postgres owns the clock.
 *
 * That split is what makes the count unforgeable AND the rule testable: a
 * candidate can clear every byte of client state, reload, open a new tab or edit
 * a request body and the number they come back to is still the number of rows in
 * the table.
 */

export function isIntegrityEventType(value: unknown): value is IntegrityEventType {
  return typeof value === 'string' && (INTEGRITY_EVENT_TYPES as readonly string[]).includes(value);
}

/** May a browser report this type at all? The server writes the rest about itself. */
export function isClientReportable(type: IntegrityEventType): boolean {
  return (CLIENT_REPORTABLE_EVENT_TYPES as readonly string[]).includes(type);
}

/**
 * Does this type count toward the warning allowance?
 *
 * Depends on the TYPE only — never on the tier. A T0 exam still stores
 * `counted = true` rows so an invigilator reviewing the sitting sees the same
 * timeline; `ResolvedIntegrity.enforced` is what decides whether anything is
 * done about them. Keeping the two separate means switching an exam from T0 to
 * T1 changes the policy, not the history.
 */
export function isCountableEvent(type: IntegrityEventType): boolean {
  return (COUNTABLE_EVENT_TYPES as readonly string[]).includes(type);
}

/**
 * COALESCING WINDOW.
 *
 * One act of leaving the paper fires several DOM events: switching tabs raises
 * `visibilitychange` AND `blur`, and leaving fullscreen with Escape raises
 * `fullscreenchange` AND usually `blur` too. Counting each of them would burn a
 * three-warning allowance on the first tab switch, which is not what "Warning 1
 * of 3" means to a candidate.
 *
 * So countable events inside this window of the previous counted one are
 * recorded (the timeline keeps them) but not counted. The window is a policy
 * NUMBER decided here and handed to the database, which applies it atomically
 * against the last counted row — the same shape as handing `start_attempt` an
 * allowance rather than a deadline. Doing the lookup in SQL is what makes two
 * events arriving together impossible to double-count; deciding how long the
 * window is stays here, where it is tested.
 */
export const COUNT_COALESCE_WINDOW_SEC = 2;

export type IntegrityAction = 'none' | 'warn' | 'suspend';

export interface IntegrityDecision {
  action: IntegrityAction;
  /** 1-based, for "Warning 2 of 3". Zero when nothing is being warned about. */
  warningNumber: number;
  maxWarnings: number;
  /** Warnings still available after this event. Never negative. */
  warningsLeft: number;
  /** The authoritative server count this decision was made from. */
  countedEvents: number;
  /** Set when the action is `suspend`, so the caller does not re-derive it. */
  submitReason: 'integrity_suspended' | null;
}

/**
 * What to do, having just recorded a counted event.
 *
 * `countedEvents` INCLUDES the event that triggered this call, because the
 * server counts after inserting. With `max_warnings: 3` a candidate therefore
 * sees "Warning 1 of 3", "2 of 3", "3 of 3" — and the FOURTH event exceeds the
 * allowance and suspends the attempt. "Exceeds" is the brief's word and it is
 * the kind one: the last warning is a warning, not a trap.
 */
export function integrityDecision(params: {
  integrity: ResolvedIntegrity;
  /** The server's count of counted events, including the one just recorded. */
  countedEvents: number;
  /** False when the event was recorded but not counted (coalesced, or observed-only). */
  counted: boolean;
}): IntegrityDecision {
  const { integrity, countedEvents } = params;
  const maxWarnings = Math.max(0, Math.trunc(integrity.maxWarnings));
  const total = Math.max(0, Math.trunc(countedEvents));
  const warningsLeft = Math.max(0, maxWarnings - total);

  const base: IntegrityDecision = {
    action: 'none',
    warningNumber: 0,
    maxWarnings,
    warningsLeft,
    countedEvents: total,
    submitReason: null,
  };

  // A T0 exam records and says nothing. An event that was not counted — a
  // coalesced duplicate, or an observed-only type like a blocked copy — does not
  // move the candidate's standing and so raises no overlay.
  if (!integrity.enforced || !params.counted) return base;

  if (total > maxWarnings) {
    return integrity.onExceed === 'suspend_and_submit'
      ? {
          ...base,
          action: 'suspend',
          warningNumber: total,
          warningsLeft: 0,
          submitReason: 'integrity_suspended',
        }
      : // `warn_only`: keep telling them, never end the exam. The count still
        // rises, so the invigilator's view shows how far past the line they are.
        { ...base, action: 'warn', warningNumber: total, warningsLeft: 0 };
  }

  return { ...base, action: 'warn', warningNumber: total, warningsLeft };
}

/** The shape the runner renders from, on first load and after every report. */
export function integrityStateView(
  integrity: ResolvedIntegrity,
  countedEvents: number,
): IntegrityStateView {
  const total = Math.max(0, Math.trunc(countedEvents));
  return {
    tier: integrity.tier,
    enforced: integrity.enforced,
    fullscreenRequired: integrity.fullscreenRequired,
    maxWarnings: integrity.maxWarnings,
    onExceed: integrity.onExceed,
    countedEvents: total,
    warningsLeft: Math.max(0, integrity.maxWarnings - total),
  };
}
