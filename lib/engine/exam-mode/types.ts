import type { NavigationMode, TimingMode } from '../exam/types';

/**
 * ExamMode — the navigation and timing strategies (docs/BUILD-SPEC.md §1:
 * "exams are config + strategy, never hard-coded screens"; §14 Pass 10).
 *
 * Pass 2 stored `settings_jsonb.navigation` and `settings_jsonb.timing` and
 * validated them at publish; nothing enforced them at delivery, so every exam
 * ran as free navigation on one clock whatever its author chose. This module is
 * the enforcement, and like everything in lib/engine it is pure: it is handed
 * the section state the SERVER holds and a server timestamp, and it decides.
 *
 * The three navigation modes:
 *
 *   free        the Pass 3 behaviour, and still the default. Any question, any
 *               order, any number of times.
 *   linear      a question that has been ANSWERED cannot be returned to once a
 *               later question has been answered. Skipped questions stay open —
 *               the rule is about revising an answer, not about the cursor.
 *   sectional   sections are attempted in order and a section that has been
 *               left or finished cannot be reopened (unless the author set
 *               `allowSectionReentry`).
 *
 * The two timing modes:
 *
 *   exam        one clock for the whole paper (`'global'` on input).
 *   section     a clock per section, from `sections.duration_sec`
 *               (`'per_section'` on input). When a section's clock expires the
 *               section LOCKS and the candidate moves on; the paper does not
 *               end.
 *
 * Nothing here reads a clock, and nothing here knows what a question says.
 */

export type { NavigationMode, TimingMode };

export type SectionLockReason =
  /** The section's own clock ran out. Applied by the server, never the client. */
  | 'expired'
  /** The candidate finished the section deliberately (sectional mode). */
  | 'submitted'
  /** The candidate moved to a later section, which closes the earlier one. */
  | 'advanced';

export const SECTION_LOCK_REASONS: readonly SectionLockReason[] = [
  'expired',
  'submitted',
  'advanced',
];

/**
 * The exam's navigation and timing configuration, resolved.
 *
 * Produced by `resolveExamMode()` from a FROZEN `settings_jsonb`, which is why
 * every field is total: a version published in Pass 2 carries no Pass 10 keys
 * and must still deliver, as free navigation on one clock.
 */
export interface ResolvedExamMode {
  navigation: NavigationMode;
  /** May a candidate return to an earlier question? Always false under linear. */
  allowBackward: boolean;
  /** May a candidate return to a section they have left? Sectional only. */
  allowSectionReentry: boolean;
  timing: TimingMode;
}

/**
 * The server's record of one section within one attempt — `attempt_sections`.
 *
 * All instants are epoch milliseconds, as everywhere in lib/engine. The service
 * converts to and from ISO; the engine never parses a date.
 */
export interface SectionRuntime {
  sectionId: string;
  ord: number;
  title: string;
  /** This section's own clock. Null means it has none (exam-timed paper). */
  durationSec: number | null;
  /** When the candidate first entered it. Null until they do. */
  startedAtMs: number | null;
  /** Server-computed, clamped to the attempt's own deadline. */
  deadlineAtMs: number | null;
  lockedAtMs: number | null;
  lockReason: SectionLockReason | null;
  /** 1-based positions of this section's items, ascending. */
  positions: number[];
}

/**
 * What a section is, right now.
 *
 *   not_started  never entered; its clock has not begun
 *   active       entered, open, writable
 *   expired      its clock has run out but no lock has been recorded yet —
 *                the delayed job has not fired, or there is no queue. Writes are
 *                refused exactly as for `locked`: the TIME is what closes a
 *                section, and the lock row is the record of it.
 *   locked       closed, and the server has said so
 */
export type SectionStatus = 'not_started' | 'active' | 'expired' | 'locked';

export type NavigationRefusal =
  | 'out_of_range'
  /** linear: that question is answered and you have answered a later one. */
  | 'backward_closed'
  /** sectional/section timing: the target section is finished. */
  | 'section_locked'
  /** sectional: sections are attempted in order. */
  | 'section_not_reachable';

export type NavigationDecision =
  | { allowed: true }
  | { allowed: false; reason: NavigationRefusal; message: string };

/** One item's state as the runner knows it, keyed by paper position. */
export interface PositionProgress {
  position: number;
  answered: boolean;
  visited: boolean;
}

/** What the runner renders for one section. */
export interface SectionView {
  sectionId: string;
  ord: number;
  title: string;
  durationSec: number | null;
  startedAt: string | null;
  deadlineAt: string | null;
  lockedAt: string | null;
  lockReason: SectionLockReason | null;
  status: SectionStatus;
  /** Milliseconds left on this section's own clock; 0 when it has none. */
  remainingMs: number;
  positions: number[];
  /** May the candidate open this section right now? */
  reachable: boolean;
}

/** `GET /attempts/:id/sections` — the mode, the sections, and the server clock. */
export interface ExamModeStateView {
  attemptId: string;
  mode: ResolvedExamMode;
  serverNow: string;
  /** Null when no section is open — every one is locked, or none is entered. */
  currentSectionId: string | null;
  sections: SectionView[];
}
