/**
 * lib/engine/seb - Safe Exam Browser lockdown (Pass 11, BUILD-SPEC §14).
 *
 * Pure: the decision about whether a request carries a valid SEB key, which
 * headers carry one, how the URL is canonicalised and what a refusal says. The
 * SHA-256 itself is injected by the caller, because `lib/engine` may not import a
 * Node builtin and reimplementing a digest to satisfy a lint rule is the worst
 * possible way to build a security control - see verify.ts.
 *
 * The keys are never seen by this module's callers in the browser: they live in
 * `exam_seb_configs`, a table with no `authenticated` grant, and are read only by
 * the server-side gate.
 */
export * from './types';
export * from './policy';
export * from './verify';
export * from './config';
