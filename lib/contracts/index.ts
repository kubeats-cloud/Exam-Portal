/**
 * lib/contracts — Zod schemas shared by the UI, the API route handlers and the
 * worker. Pass 0 ships the identity/access and audit contracts; later passes add
 * question, exam, schedule, attempt, result and integrity contracts alongside
 * them.
 *
 * Rule (docs/BUILD-SPEC.md §13): every API input is validated with Zod. Route
 * handlers parse with a schema from here and never trust a raw body.
 */
export * from './primitives';
export * from './auth';
export * from './audit';
export * from './rbac';
export * from './cohorts';
export * from './candidates';
export * from './rubric';
export * from './questions';
export * from './media';
export * from './artifacts';
export * from './grading';
export * from './imports';
export * from './import-drafts';
export * from './import-sample';
export * from './exams';
export * from './attempts';
export * from './sections';
export * from './results';
export * from './integrity';
export * from './proctoring';
export * from './seb';
export * from './sso';
export * from './coding';
export * from './qti';
