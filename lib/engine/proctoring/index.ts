/**
 * lib/engine/proctoring — identity capture and live snapshot policy
 * (docs/BUILD-SPEC.md §15.1 — Pass 9).
 *
 * Pure like the rest of the engine, and three rules live here and nowhere else:
 *
 *   * **whether the timer may start** — `identityGate()`. The runner renders it
 *     and `start_attempt()` re-states it in SQL; neither decides it.
 *   * **whether a capture is accepted at all** — `captureAccepted()`, whose
 *     first condition is consent, for every kind. "Never silently capture on
 *     decline" is a precondition in this module, not a property of a screen.
 *   * **when a still is due and how many there may ever be** —
 *     `snapshotPlan()` / `snapshotCapFor()`. The engine owns the interval; the
 *     database applies it against the last stored row.
 *
 * Nothing here looks at image CONTENT. There is no face geometry, no template,
 * no comparison and no score anywhere in this pass — a human reads the
 * photographs (§15.1).
 */
export * from './types';
export * from './policy';
export * from './identity';
export * from './snapshots';
