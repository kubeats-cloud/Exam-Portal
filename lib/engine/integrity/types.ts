/**
 * Integrity vocabulary (docs/BUILD-SPEC.md §6, §13, §14 — Pass 5, tier T1).
 *
 * Everything here is a TYPE or a CONSTANT. The decisions themselves live in
 * ./policy.ts and ./counting.ts, pure like the rest of the engine: they are
 * handed a count the SERVER produced and return what should happen, and they
 * never read a clock, a request or a row.
 */

/**
 * What the runner and the server can record against an attempt.
 *
 * Three groups, and the grouping is the important part:
 *
 *   * COUNTABLE — the candidate left the paper. These are what `max_warnings`
 *     counts. A browser cannot tell "switched to a calculator app" from
 *     "switched to a second copy of the question paper", so all three are
 *     treated alike.
 *   * OBSERVED — worth recording for an invigilator's review, never worth a
 *     warning on its own (returning to fullscreen is compliance, not a breach).
 *   * SERVER — written by the server about its own actions, so the timeline an
 *     invigilator reads is complete.
 */
export type IntegrityEventType =
  // countable
  | 'visibility_hidden'
  | 'window_blur'
  | 'fullscreen_exit'
  // observed
  | 'fullscreen_entered'
  | 'copy_blocked'
  | 'paste_blocked'
  | 'context_menu_blocked'
  // server-written
  | 'session_claimed'
  | 'session_superseded'
  | 'auto_suspended'
  | 'attempt_paused'
  | 'attempt_resumed'
  | 'attempt_extended'
  | 'attempt_reopened'
  | 'login_locked'
  | 'login_unlocked'
  // server-written, Pass 9 (BUILD-SPEC §15.1)
  | 'identity_consent'
  | 'identity_declined'
  | 'identity_captured'
  | 'identity_verified'
  | 'identity_rejected'
  | 'identity_bypassed'
  | 'proctor_snapshot'
  | 'captures_purged';

export const COUNTABLE_EVENT_TYPES: readonly IntegrityEventType[] = [
  'visibility_hidden',
  'window_blur',
  'fullscreen_exit',
];

export const OBSERVED_EVENT_TYPES: readonly IntegrityEventType[] = [
  'fullscreen_entered',
  'copy_blocked',
  'paste_blocked',
  'context_menu_blocked',
];

export const SERVER_EVENT_TYPES: readonly IntegrityEventType[] = [
  'session_claimed',
  'session_superseded',
  'auto_suspended',
  'attempt_paused',
  'attempt_resumed',
  'attempt_extended',
  'attempt_reopened',
  'login_locked',
  'login_unlocked',
  /**
   * Pass 9. All server-written, including `proctor_snapshot`.
   *
   * A still is recorded by `record_proctor_snapshot()` AFTER the bytes are
   * stored, so the timeline entry and the image cannot disagree. The browser
   * uploads; it does not get to say that it did. (Nor to say that it did not:
   * a gap in the series is visible to an invigilator precisely because the
   * server, not the client, writes the series.)
   */
  'identity_consent',
  'identity_declined',
  'identity_captured',
  'identity_verified',
  'identity_rejected',
  'identity_bypassed',
  'proctor_snapshot',
  'captures_purged',
];

/** Every type, in the order the migration's CHECK constraint lists them. */
export const INTEGRITY_EVENT_TYPES: readonly IntegrityEventType[] = [
  ...COUNTABLE_EVENT_TYPES,
  ...OBSERVED_EVENT_TYPES,
  ...SERVER_EVENT_TYPES,
];

/** Types a CLIENT is allowed to report. The server writes the rest about itself. */
export const CLIENT_REPORTABLE_EVENT_TYPES: readonly IntegrityEventType[] = [
  ...COUNTABLE_EVENT_TYPES,
  ...OBSERVED_EVENT_TYPES,
];

/** What happens when the warning allowance is used up. */
export type IntegrityOnExceed = 'suspend_and_submit' | 'warn_only';

export const INTEGRITY_ON_EXCEED: readonly IntegrityOnExceed[] = [
  'suspend_and_submit',
  'warn_only',
];

/**
 * `exam_versions.settings_jsonb.integrity`.
 *
 * Stored in snake_case, unlike the rest of `settings_jsonb`, because that is the
 * shape the Pass 5 brief specifies and a published version is frozen — the keys
 * cannot be migrated afterwards. `lib/contracts` accepts the camelCase spellings
 * on input and normalises to these.
 */
export interface IntegritySettings {
  /** Ask the browser for fullscreen before the paper is shown. */
  fullscreen_required: boolean;
  /** How many counted events a candidate may accrue before the attempt is suspended. */
  max_warnings: number;
  on_exceed: IntegrityOnExceed;
}

export const DEFAULT_INTEGRITY_SETTINGS: IntegritySettings = {
  fullscreen_required: true,
  max_warnings: 3,
  on_exceed: 'suspend_and_submit',
};

export const MAX_WARNINGS_CEILING = 50;

/**
 * The settings resolved against the exam's integrity TIER.
 *
 * `enforced` is the whole point. T0 exams still RECORD what the runner reports —
 * an invigilator reviewing a sitting afterwards wants that timeline either way —
 * but nothing is counted against the candidate and nothing is suspended. T1 is
 * where the warnings and the suspension live (§14).
 */
export interface ResolvedIntegrity {
  tier: 'T0' | 'T1';
  enforced: boolean;
  fullscreenRequired: boolean;
  maxWarnings: number;
  onExceed: IntegrityOnExceed;
}

/** What the server tells the runner about where it stands. */
export interface IntegrityStateView {
  tier: 'T0' | 'T1';
  enforced: boolean;
  fullscreenRequired: boolean;
  maxWarnings: number;
  onExceed: IntegrityOnExceed;
  /** Counted events recorded by the SERVER. Not resettable from the browser. */
  countedEvents: number;
  warningsLeft: number;
}
