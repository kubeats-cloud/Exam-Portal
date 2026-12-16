/**
 * The engine's own version, in its own module.
 *
 * Grading stamps this into every `grades.rubric_jsonb`, so a re-mark dispute can
 * establish which scoring code produced a mark. It lives here rather than in
 * index.ts because the grading module needs it and importing the barrel from
 * inside the barrel's own tree would be circular.
 *
 * Bump it whenever scoring behaviour changes — not for a refactor that cannot
 * change a mark.
 */
export const ENGINE_VERSION = '0.5.0' as const;
