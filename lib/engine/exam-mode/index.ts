/**
 * lib/engine/exam-mode - the ExamMode strategies (Pass 10, BUILD-SPEC §14).
 *
 * Navigation (free / linear / sectional) and timing (one exam clock / a clock
 * per section), as pure strategies over state the SERVER holds. Nothing here
 * reads a clock, touches I/O or knows what a question says; the delivery path
 * hands it section rows and a server timestamp and it decides.
 *
 * The division of labour is the Pass 3 one, applied to sections:
 *
 *   this module   decides - may the cursor move there, may this answer be
 *                 written, what is this section's allowance, has it expired
 *   lib/services  moves rows and calls these functions
 *   Postgres      enforces - a write to a locked or expired section is refused
 *                 by `save_response()` and by a trigger, not only by the service
 */
export * from './types';
export * from './policy';
export * from './sections';
export * from './navigation';
