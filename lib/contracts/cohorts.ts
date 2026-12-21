import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Cohort management (parity backlog §E #2).
 *
 * `cohorts` and `cohort_members` have carried full grants and four policies
 * each since migration 0001. What they never had was a contract, an endpoint or
 * a screen — so until now a cohort could only be created by someone with a psql
 * prompt, which meant no sitting could be assigned without a developer.
 *
 * Nothing here widens any authority. Every schema below describes a write that
 * `cohorts_insert_staff` / `cohorts_update_staff` /
 * `cohort_members_insert_staff` / `cohort_members_delete_staff` already allow
 * for `super_admin`, `org_admin` and `examiner`, and refuse for everyone else.
 */

/**
 * active | archived — the one column migration 0020 adds.
 *
 * Archiving retires a cohort from the pickers and keeps the record of who sat
 * which paper. There is no `deleted`: `assignments.cohort_id` cascades, so
 * deleting a cohort would silently un-assign every sitting it is on.
 */
export const CohortStatus = z.enum(['active', 'archived']);
export type CohortStatus = z.infer<typeof CohortStatus>;

/**
 * The name is bounded at 120 characters because `cohorts.name` is unique per
 * organisation and is read in a `<select>`: a name nobody can see the end of is
 * a name nobody can pick between.
 */
export const CohortName = z
  .string()
  .trim()
  .min(1, 'A cohort needs a name')
  .max(120, 'A cohort name must be at most 120 characters');

/** Body of POST /api/v1/cohorts. */
export const CreateCohortInput = z.object({
  name: CohortName,
  status: CohortStatus.default('active'),
});
export type CreateCohortInput = z.infer<typeof CreateCohortInput>;

/**
 * Body of PATCH /api/v1/cohorts/:id — rename, archive, or restore.
 *
 * Both fields are optional and at least one is required, so a PATCH that
 * changes nothing is a 400 rather than an audit row saying nothing happened.
 */
export const UpdateCohortInput = z
  .object({
    name: CohortName.optional(),
    status: CohortStatus.optional(),
  })
  .refine(
    (value) => value.name !== undefined || value.status !== undefined,
    'Send a name, a status, or both',
  );
export type UpdateCohortInput = z.infer<typeof UpdateCohortInput>;

/**
 * Body of POST /api/v1/cohorts/:id/members.
 *
 * A LIST, because enrolling a section is one act a registrar performs once, not
 * forty requests — and because the insert is one statement, so a duplicate in
 * the middle of it cannot leave half a cohort enrolled.
 *
 * 500 is the ceiling: `profiles` is read 500 at a time by the directory screen
 * that feeds this picker, so a larger body could only come from somewhere that
 * is not the console.
 */
export const AddCohortMembersInput = z.object({
  userIds: z
    .array(Uuid)
    .min(1, 'Choose at least one candidate')
    .max(500, 'Add at most 500 candidates at a time'),
});
export type AddCohortMembersInput = z.infer<typeof AddCohortMembersInput>;

/** One cohort as the management screen renders it. */
export const CohortSummary = z.object({
  id: Uuid,
  name: z.string(),
  status: CohortStatus,
  created_at: z.string(),
  /** Rows in `cohort_members`, counted from the rows RLS returned. */
  memberCount: z.number().int().nonnegative(),
  /** Rows in `assignments` naming this cohort — why archiving is not deleting. */
  assignmentCount: z.number().int().nonnegative(),
});
export type CohortSummary = z.infer<typeof CohortSummary>;

/**
 * One member of a cohort.
 *
 * `fullName` is null when the caller cannot read that profile. Only
 * `profiles_select_org_admin` returns somebody else's profile, so an examiner
 * managing their own cohort sees ids and an administrator sees names. A null is
 * the honest answer — never the id dressed up as a name.
 */
export const CohortMemberRow = z.object({
  userId: Uuid,
  fullName: z.string().nullable(),
  addedAt: z.string(),
});
export type CohortMemberRow = z.infer<typeof CohortMemberRow>;
