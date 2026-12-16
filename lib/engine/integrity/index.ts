/**
 * lib/engine/integrity — integrity signals, warning counting, login throttling
 * and the invigilator's action rules (docs/BUILD-SPEC.md §6, §13, §14 — Pass 5).
 *
 * Pure like the rest of the engine. The two rules that matter here:
 *
 *   * the WARNING COUNT is produced by the server and handed in; nothing in this
 *     folder counts anything a browser said;
 *   * the SUSPEND DECISION is made by `integrityDecision()` and nowhere else —
 *     not in a component, not in a route handler, not in SQL.
 */
export * from './types';
export * from './policy';
export * from './counting';
export * from './throttle';
export * from './invigilation';
