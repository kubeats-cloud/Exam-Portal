/**
 * lib/engine — the pure core.
 *
 * Framework-free and I/O-free: scoring, draw/randomisation, timing maths and the
 * attempt state machine live here and nowhere else (docs/BUILD-SPEC.md §2, §13).
 * No scoring or state logic may appear in React components or route handlers.
 *
 * Pass 0 shipped the module boundary and its purity guard. Pass 1 added the four
 * MVP question-type handlers. Pass 2 adds seeded draw/shuffle and exam-version
 * validation + paper composition. Pass 3 adds the attempt state machine and the
 * exam timing maths. Pass 4 adds attempt grading, the release policy and the
 * analytics maths. Pass 5 adds the integrity signals, the warning count, the
 * login-throttle backoff and the invigilator action rules. Pass 9 adds the
 * proctoring policy: the identity gate, capture acceptance and snapshot timing.
 * Pass 10 adds the ExamMode strategies: navigation (free / linear / sectional),
 * per-section timing, and the section-lock decisions. Pass 11 adds the Safe Exam
 * Browser key verification and the SSO claim/provisioning decisions - both with
 * their cryptography INJECTED, because this folder may not import a Node builtin
 * and reimplementing a digest to satisfy a lint rule is the worst way to build a
 * security control.
 * Nothing in this folder may import from lib/db, next, react, or a Node builtin —
 * __tests__/purity.test.ts enforces that mechanically.
 */

export * from './version';
export * from './types';
export * from './result';
export * from './question-types';
export * from './draw';
export * from './exam';
export * from './exam-mode';
export * from './attempt';
export * from './grading';
export * from './results';
export * from './analytics';
export * from './integrity';
export * from './seb';
export * from './sso';
export * from './proctoring';
export * from './qti';
