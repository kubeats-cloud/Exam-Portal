import { z } from 'zod';

/**
 * Rubric shapes, in a module of their own (Pass 8).
 *
 * They live here rather than beside the question types or beside the grading
 * contracts because BOTH need them: a question definition carries the rubric an
 * examiner authored, and the marking screen carries the awards a grader made
 * against it. Putting them in either neighbour creates a cycle —
 * `questions.ts` → `grading.ts` → `questions.ts` — which TypeScript accepts and
 * the module graph does not: Zod schemas are evaluated at import time, so a
 * cycle is a `ReferenceError: Cannot access 'X' before initialization` at the
 * first route that touches either file.
 *
 * (Found exactly that way, by `next build` failing to collect configuration for
 * every route in the application at once.)
 */

export const RubricCriterion = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'criterion id may contain letters, digits, _ and - only'),
  label: z.string().trim().min(1).max(200),
  maxPoints: z.number().finite().gt(0).max(1000),
  guidance: z.string().trim().max(2000).optional(),
});
export type RubricCriterion = z.infer<typeof RubricCriterion>;

export const Rubric = z.object({
  criteria: z.array(RubricCriterion).min(1).max(20),
  notes: z.string().trim().max(4000).optional(),
});
export type Rubric = z.infer<typeof Rubric>;

export const CriterionAward = z.object({
  criterionId: z.string().trim().min(1).max(64),
  points: z.number().finite().min(0).max(1000),
  comment: z.string().trim().max(2000).optional(),
});
export type CriterionAward = z.infer<typeof CriterionAward>;
