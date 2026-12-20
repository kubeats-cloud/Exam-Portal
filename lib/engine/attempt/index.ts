/**
 * lib/engine/attempt — the attempt state machine and exam timing maths.
 *
 * Pure, like everything under lib/engine. Time is always an argument, never read
 * from a clock: that is what makes the countdown testable and what keeps the
 * device clock out of exam timing (docs/BUILD-SPEC.md §6).
 */
export * from './answered';
export * from './state-machine';
export * from './timing';
