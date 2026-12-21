import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AddCohortMembersInput,
  CreateCohortInput,
  UpdateCohortInput,
  type CohortMemberRow,
  type CohortStatus,
  type CohortSummary,
} from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import { recordAuditEvent } from '../audit';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Cohort management (parity backlog §E #2).
 *
 * ## What this service does NOT contain
 *
 * An authorisation decision. `cohorts` and `cohort_members` have carried four
 * policies each since migration 0001 — `cohorts_insert_staff`,
 * `cohorts_update_staff`, `cohort_members_insert_staff`,
 * `cohort_members_delete_staff`, all of them
 * `app.has_role(['super_admin','org_admin','examiner'], 'org', …)` — and every
 * function here writes through the CALLER's own client, so Postgres refuses a
 * reviewer, a grader, an analyst, an invigilator and a student without this
 * module needing to know their names. There is no service-role client anywhere
 * in this file.
 *
 * The screen hides the controls from a role that cannot use them, which is a
 * courtesy; the refusal is the database's.
 *
 * ## Why `42501` is translated and `23505` is not merged with it
 *
 * Pass 8's rule: don't flatten distinct refusals into one message. "Your roles
 * do not permit this" and "a cohort of that name already exists" are both true
 * things a staff member can act on, and acting on them differs.
 */

/** PostgREST error codes this module recognises. */
const UNIQUE_VIOLATION = '23505';
const NOT_AUTHORISED = '42501';
const FOREIGN_KEY = '23503';

/**
 * Every cohort the caller can see, with the two counts that make the list
 * usable: how many candidates are in it, and how many sittings it is assigned
 * to.
 *
 * `cohorts_select_own_org` is org-wide READ, so a reviewer and an analyst see
 * the list too. The counts come from rows RLS already returned rather than from
 * an aggregate, for the reason the integration pass recorded: a query whose
 * shape and whose reader disagree is silent, and `?? 0` is what silences it. A
 * `head: true` COUNT read as `data.length` is precisely the defect that made
 * the Faculty overview report 0 questions on a bank of 6 917.
 */
export async function listCohorts(
  supabase: Client,
): Promise<{ cohorts: CohortSummary[] } | Fail> {
  const [cohorts, members, assignments] = await Promise.all([
    supabase.from('cohorts').select('id, name, status, created_at').order('name'),
    supabase.from('cohort_members').select('cohort_id'),
    supabase.from('assignments').select('cohort_id').not('cohort_id', 'is', null),
  ]);

  if (cohorts.error) return { error: cohorts.error.message, status: 400 };
  /*
    The two count queries are allowed to come back empty for an honest reason —
    `cohort_members_select_staff` excludes a role that can still read `cohorts`,
    and `assignments` has its own policy — but they must not come back with an
    ERROR that a zero then hides. A failure here is reported, not defaulted.
  */
  if (members.error) return { error: members.error.message, status: 400 };
  if (assignments.error) return { error: assignments.error.message, status: 400 };

  const memberCounts = new Map<string, number>();
  for (const row of members.data ?? []) {
    memberCounts.set(row.cohort_id, (memberCounts.get(row.cohort_id) ?? 0) + 1);
  }

  const assignmentCounts = new Map<string, number>();
  for (const row of assignments.data ?? []) {
    if (row.cohort_id === null) continue;
    assignmentCounts.set(row.cohort_id, (assignmentCounts.get(row.cohort_id) ?? 0) + 1);
  }

  return {
    cohorts: (cohorts.data ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      status: readStatus(row.status),
      created_at: row.created_at,
      memberCount: memberCounts.get(row.id) ?? 0,
      assignmentCount: assignmentCounts.get(row.id) ?? 0,
    })),
  };
}

/**
 * Read a stored status; never CAST it.
 *
 * Pass 10's rule, applied to any column whose vocabulary can widen or narrow
 * under a running application. `status` is a `text` with a CHECK, so a value the
 * application does not know is possible after a migration — and reporting a
 * cohort as active is a safer failure than taking the screen down.
 */
function readStatus(value: string): CohortStatus {
  return value === 'archived' ? 'archived' : 'active';
}

/** The members of one cohort, named where the caller may read the directory. */
export async function listCohortMembers(
  supabase: Client,
  cohortId: string,
): Promise<{ members: CohortMemberRow[] } | Fail> {
  const { data, error } = await supabase
    .from('cohort_members')
    .select('user_id, created_at')
    .eq('cohort_id', cohortId)
    .order('created_at');

  if (error) return { error: error.message, status: 400 };

  const ids = (data ?? []).map((row) => row.user_id);
  const names = new Map<string, string>();

  if (ids.length > 0) {
    /*
      `profiles_select_org_admin` is the only policy that returns somebody
      else's profile, so for an examiner this read is legitimately empty and
      every name below is null. That is the answer the screen renders — not the
      id with a label saying "name".
    */
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, full_name')
      .in('id', ids);
    for (const row of profiles ?? []) names.set(row.id, row.full_name);
  }

  return {
    members: (data ?? []).map((row) => ({
      userId: row.user_id,
      fullName: names.get(row.user_id) ?? null,
      addedAt: row.created_at,
    })),
  };
}

export async function createCohort(
  supabase: Client,
  orgId: string,
  actorId: string,
  input: unknown,
): Promise<{ cohortId: string } | Fail> {
  const parsed = CreateCohortInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }

  const { data, error } = await supabase
    .from('cohorts')
    .insert({
      org_id: orgId,
      name: parsed.data.name,
      status: parsed.data.status,
      created_by: actorId,
    })
    .select('id')
    .single();

  if (error) return writeFailure(error);

  const audit = await recordAuditEvent(supabase, {
    action: 'cohort.create',
    entity: 'cohort',
    entityId: data.id,
    after: { name: parsed.data.name, status: parsed.data.status },
  });
  if ('error' in audit) console.error('[audit] cohort.create failed', audit.error);

  return { cohortId: data.id };
}

/**
 * Rename, archive or restore.
 *
 * The BEFORE state is read first and written into the audit row, because
 * "Section A was archived" is only a useful sentence beside what it was called
 * when it happened — a later rename would otherwise make the trail describe a
 * cohort that no longer exists under that name.
 */
export async function updateCohort(
  supabase: Client,
  cohortId: string,
  input: unknown,
): Promise<{ cohort: { id: string; name: string; status: CohortStatus } } | Fail> {
  const parsed = UpdateCohortInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }

  const { data: before, error: readError } = await supabase
    .from('cohorts')
    .select('id, name, status')
    .eq('id', cohortId)
    .maybeSingle();

  if (readError) return { error: readError.message, status: 400 };
  // RLS hides a cohort outside the caller's org, so "not found" is also "not yours".
  if (!before) return { error: 'Cohort not found', status: 404 };

  /*
    `exactOptionalPropertyTypes`: an absent key must be absent from the patch,
    not present as undefined — PostgREST would send `"name": null` and the NOT
    NULL constraint would refuse a status-only change.
  */
  const patch: { name?: string; status?: CohortStatus } = {
    ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    ...(parsed.data.status !== undefined ? { status: parsed.data.status } : {}),
  };

  const { data, error } = await supabase
    .from('cohorts')
    .update(patch)
    .eq('id', cohortId)
    .select('id, name, status')
    .maybeSingle();

  if (error) return writeFailure(error);
  /*
    A caller who may SELECT a cohort but not UPDATE it matches the SELECT policy
    and not the UPDATE one, so the statement succeeds and changes zero rows.
    `cohorts_select_own_org` is org-wide while `cohorts_update_staff` is not, so
    this is the ORDINARY refusal for a reviewer or an analyst — not an edge case.
  */
  if (!data) {
    return {
      error: 'Your roles do not permit changing this cohort',
      status: 403,
    };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'cohort.update',
    entity: 'cohort',
    entityId: cohortId,
    before: { name: before.name, status: before.status },
    after: { name: data.name, status: data.status },
  });
  if ('error' in audit) console.error('[audit] cohort.update failed', audit.error);

  return { cohort: { id: data.id, name: data.name, status: readStatus(data.status) } };
}

/**
 * Enrol one or more candidates.
 *
 * ## Why this is an upsert that ignores duplicates
 *
 * The primary key is `(cohort_id, user_id)`, so re-adding somebody already in
 * the cohort is a `23505` — which, on a batch of forty, would refuse the other
 * thirty-nine for a non-problem. `ignoreDuplicates` makes PostgREST emit
 * `ON CONFLICT DO NOTHING`, which needs only the INSERT privilege:
 * `authenticated` deliberately holds NO UPDATE on `cohort_members` (0019 — a
 * membership is added or removed, never edited), so a real upsert would be
 * refused. Verified live rather than inferred from the driver's name.
 *
 * `added` is counted from the rows that came back, so the audit row says how
 * many people actually joined and not how many were submitted.
 */
export async function addCohortMembers(
  supabase: Client,
  cohortId: string,
  actorId: string,
  input: unknown,
): Promise<{ added: number; alreadyMembers: number } | Fail> {
  const parsed = AddCohortMembersInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }

  const userIds = [...new Set(parsed.data.userIds)];

  const { data, error } = await supabase
    .from('cohort_members')
    .upsert(
      userIds.map((userId) => ({ cohort_id: cohortId, user_id: userId, added_by: actorId })),
      { onConflict: 'cohort_id,user_id', ignoreDuplicates: true },
    )
    .select('user_id');

  if (error) return writeFailure(error);

  const added = (data ?? []).length;
  /*
    Zero inserted rows is ambiguous on its own: everybody was already a member,
    or the caller matched no INSERT policy. The SELECT policy answers it —
    `cohort_members_select_staff` admits the same three roles plus invigilator,
    so a caller who can see the existing rows and inserted none of them really
    did submit only existing members.
  */
  if (added === 0) {
    const { count } = await supabase
      .from('cohort_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('cohort_id', cohortId)
      .in('user_id', userIds);

    if ((count ?? 0) < userIds.length) {
      return { error: 'Your roles do not permit adding candidates to this cohort', status: 403 };
    }
    return { added: 0, alreadyMembers: userIds.length };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'cohort.member_add',
    entity: 'cohort_member',
    entityId: cohortId,
    after: { cohortId, added, userIds: (data ?? []).map((row) => row.user_id) },
  });
  if ('error' in audit) console.error('[audit] cohort.member_add failed', audit.error);

  return { added, alreadyMembers: userIds.length - added };
}

/**
 * Remove one candidate from one cohort.
 *
 * `count: 'exact'` is what distinguishes "they were not in it" from "you may not
 * do that": a DELETE the policy does not match removes zero rows and reports no
 * error, exactly as the UPDATE above does.
 */
export async function removeCohortMember(
  supabase: Client,
  cohortId: string,
  userId: string,
): Promise<{ removed: true } | Fail> {
  const { error, count } = await supabase
    .from('cohort_members')
    .delete({ count: 'exact' })
    .eq('cohort_id', cohortId)
    .eq('user_id', userId);

  if (error) {
    if (error.code === NOT_AUTHORISED) {
      return { error: 'Your roles do not permit changing this cohort', status: 403 };
    }
    return { error: error.message, status: 400 };
  }

  if ((count ?? 0) === 0) {
    /*
      Was the row there at all? If the caller can still SELECT it, the DELETE
      policy is what refused and 403 is the honest status. If they cannot see it
      either, it is gone or was never theirs — 404.
    */
    const { count: visible } = await supabase
      .from('cohort_members')
      .select('user_id', { count: 'exact', head: true })
      .eq('cohort_id', cohortId)
      .eq('user_id', userId);

    return (visible ?? 0) > 0
      ? { error: 'Your roles do not permit changing this cohort', status: 403 }
      : { error: 'That candidate is not in this cohort', status: 404 };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'cohort.member_remove',
    entity: 'cohort_member',
    entityId: cohortId,
    before: { cohortId, userId },
  });
  if ('error' in audit) console.error('[audit] cohort.member_remove failed', audit.error);

  return { removed: true };
}

/**
 * One PostgREST error, translated — and only the three codes that mean
 * something specific here.
 *
 * Anything else keeps the database's own message rather than becoming "the
 * change was refused": Pass 8 found `saveResponse` reporting five distinct SQL
 * refusals as one sentence, and a catch-all that discards the message discards
 * the order with it.
 */
function writeFailure(error: { code?: string; message: string }): Fail {
  switch (error.code) {
    case UNIQUE_VIOLATION:
      return {
        error: 'A cohort with that name already exists in this organisation',
        status: 409,
      };
    case NOT_AUTHORISED:
      return { error: 'Your roles do not permit managing cohorts', status: 403 };
    case FOREIGN_KEY:
      return {
        error: 'That cohort or candidate does not exist, or you cannot reach it',
        status: 400,
      };
    default:
      return { error: error.message, status: 400 };
  }
}

const fieldIssues = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
  error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
