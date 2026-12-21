import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { RoleKey, SessionProfile } from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import { hasAnyRole } from '@/lib/auth/roles';
import { resolveAssignedCandidates } from '../exams/scheduling';
import { recordAuditEvent } from '../audit';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number };

/**
 * Per-sitting exports (parity backlog §E #10).
 *
 * The four exports that existed before this were console-WIDE — the whole
 * roster, every exam, the audit trail, every sitting. What a chief invigilator
 * or a Controller of Examinations actually asks for is one sitting: who turned
 * up, what they scored, and what went wrong.
 *
 * ## Three reports, one rule each
 *
 *   * **attendance** — every ASSIGNED candidate against their attempt status,
 *     so somebody who never opened the paper appears as absent. An attendance
 *     sheet built from `attempts` alone cannot show an absence, which is the
 *     one thing an attendance sheet is for.
 *   * **marksheet** — RELEASED results only, and refused outright when nothing
 *     on the sitting is released. That is §E #10's open question answered: "a
 *     decision on what a marksheet may contain before release". The answer is
 *     nothing. A held result has `released_at is null` because a human has not
 *     yet decided the cohort may know, and a CSV is the easiest thing in this
 *     portal to forward to a candidate by accident.
 *   * **incidents** — `integrity_events` for the sitting, counted and
 *     uncounted, with the warning number the SERVER assigned.
 *
 * ## Every read is the caller's own
 *
 * No service-role client appears in this file. `attempts_select_staff`,
 * `results_select_staff` and `integrity_events_select_staff` decide the rows, so
 * a file cannot contain a row the console could not show. `no-store` on the way
 * out: an export of candidate marks is exactly the kind of thing no cache may
 * keep a copy of.
 *
 * ## The one thing RLS does not answer, and why it is checked here
 *
 * `schedules_select_assigned` lets an ASSIGNED CANDIDATE read their own
 * sitting — the student portal depends on it. So RLS alone does not refuse a
 * candidate who calls these routes: they would get a one-row "attendance sheet"
 * of themselves, and after release a one-row "marksheet" of their own marks.
 * Neither is a disclosure — every row is already theirs — but a report headed
 * "who sat this paper" that answers with its reader is a misleading artefact,
 * and candidate `schedule.export` rows would be noise in the trail these
 * exports exist to make readable.
 *
 * `STAFF_ROLES` therefore mirrors `app.is_results_staff()` (migration 0007),
 * exactly, and is used for ONE thing: whether a staff report is a report at all
 * for this caller. It widens nothing — every row inside is still decided by the
 * policies — and it is deliberately the BROADER of the two staff predicates,
 * because a grader and an analyst may legitimately read a sitting's outcome.
 * Found by the integration suite asking what a candidate got, not by review.
 *
 * ## Names appear only where the caller may read them
 *
 * `profiles_select_org_admin` is the only policy returning somebody else's
 * profile. So an administrator's attendance sheet is named and an examiner's
 * carries candidate IDs with an empty name column — not the id under a heading
 * that says "name". Stated in the UI beside the buttons rather than discovered
 * in a spreadsheet.
 */

export type ScheduleReport = 'attendance' | 'marksheet' | 'incidents';

export interface ScheduleExport {
  filename: string;
  rows: unknown[][];
  /** Data rows, header excluded — what the audit row records. */
  rowCount: number;
}

/** A page size large enough for a hall and small enough for one round trip. */
const PAGE = 1000;

/** Exactly the roles `app.is_results_staff()` names. Mirrored, never widened. */
const STAFF_ROLES: readonly RoleKey[] = [
  'super_admin',
  'org_admin',
  'examiner',
  'reviewer',
  'invigilator',
  'grader',
  'analyst',
];

/** The caller, as every export function needs to see them. */
export type ExportActor = Pick<SessionProfile, 'roles'>;

/**
 * Resolves the sitting and confirms the caller can see it.
 *
 * RLS hides a schedule outside the caller's org, so "not found" is also "not
 * yours" — the convention every service in this repository follows.
 */
async function loadSchedule(
  supabase: Client,
  actor: ExportActor,
  scheduleId: string,
): Promise<{ name: string; title: string; closesAt: string } | Fail> {
  /*
    404 rather than 403 for a candidate, and deliberately the same answer the
    next line gives for a sitting in another organisation: a staff report does
    not exist for somebody who is not staff, and saying "forbidden" would
    confirm the sitting by id to anyone who asks.
  */
  if (!hasAnyRole(actor, STAFF_ROLES)) return { error: 'Sitting not found', status: 404 };

  const { data, error } = await supabase
    .from('schedules')
    .select(
      `id, name, closes_at,
       exam_versions!schedules_exam_version_id_fkey (
         version, exams!exam_versions_exam_id_fkey ( title )
       )`,
    )
    .eq('id', scheduleId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!data) return { error: 'Sitting not found', status: 404 };

  const version = data.exam_versions as unknown as {
    version: number;
    exams: { title: string } | null;
  } | null;

  return {
    name: data.name ?? '',
    title: version?.exams?.title ?? 'Exam',
    closesAt: data.closes_at,
  };
}

/** `BTech CSE Mid-Term` → `btech-cse-mid-term`, for a filename somebody can read. */
function slug(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 48);
  return cleaned === '' ? 'sitting' : cleaned;
}

/** The candidate names the caller is allowed to see, by id. Empty for most roles. */
async function namesFor(supabase: Client, ids: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (let offset = 0; offset < ids.length; offset += PAGE) {
    const { data } = await supabase
      .from('profiles')
      .select('id, full_name')
      .in('id', ids.slice(offset, offset + PAGE));
    for (const row of data ?? []) names.set(row.id, row.full_name);
  }
  return names;
}

/**
 * Attendance: every assigned candidate, and what their attempt did.
 *
 * `ASSIGNED_NO_ATTEMPT` rather than `ABSENT`, because the two are not the same
 * claim. A candidate with no attempt row did not open the paper in this portal;
 * whether they were in the hall is an invigilator's observation and this file
 * has no way to know it. Pass 6's "flag, never guess", applied to a register.
 */
export async function attendanceExport(
  supabase: Client,
  actor: ExportActor,
  scheduleId: string,
): Promise<{ export: ScheduleExport } | Fail> {
  const schedule = await loadSchedule(supabase, actor, scheduleId);
  if ('error' in schedule) return schedule;

  const assigned = await resolveAssignedCandidates(supabase, scheduleId);
  if ('error' in assigned) return assigned;

  const attempts: Array<{
    user_id: string;
    status: string;
    started_at: string | null;
    submitted_at: string | null;
    submit_reason: string | null;
    reopened_count: number;
  }> = [];

  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase
      .from('attempts')
      .select('user_id, status, started_at, submitted_at, submit_reason, reopened_count')
      .eq('schedule_id', scheduleId)
      .order('user_id')
      .range(offset, offset + PAGE - 1);

    if (error) return { error: error.message, status: 400 };
    attempts.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }

  const byUser = new Map(attempts.map((row) => [row.user_id, row]));
  /* Union, not either side alone: a candidate assigned individually after
     pre-create has an attempt, and a cohort member who never started has none. */
  const userIds = [...new Set([...assigned.userIds, ...byUser.keys()])].sort();
  const names = await namesFor(supabase, userIds);

  const rows: unknown[][] = [
    [
      'Candidate id',
      'Candidate name',
      'Attempt status',
      'Started (UTC)',
      'Submitted (UTC)',
      'Submit reason',
      'Reopened',
    ],
    ...userIds.map((userId) => {
      const attempt = byUser.get(userId);
      return [
        userId,
        names.get(userId) ?? '',
        attempt?.status ?? 'ASSIGNED_NO_ATTEMPT',
        attempt?.started_at ?? '',
        attempt?.submitted_at ?? '',
        attempt?.submit_reason ?? '',
        attempt?.reopened_count ?? 0,
      ];
    }),
  ];

  return {
    export: {
      filename: `attendance-${slug(schedule.title)}-${slug(schedule.name)}.csv`,
      rows,
      rowCount: userIds.length,
    },
  };
}

/**
 * The marksheet — RELEASED results only.
 *
 * ## The release guard, and why it is a refusal rather than an empty file
 *
 * `results_select_own` has required `released_at is not null` since Pass 4, so a
 * candidate cannot read a held result. Staff CAN (`results_select_staff`), which
 * is right — somebody has to look at the marks before deciding to publish them —
 * and that is exactly why a staff-side CSV needs its own rule. A file is a copy
 * that leaves the building.
 *
 * An empty marksheet with a header row would be a worse answer than a refusal:
 * a staff member opening it reads "nobody scored anything", which is a claim.
 * The refusal names the condition and the screen says what to do about it. Pass
 * 8's rule, on the other side of the same coin: the absence of a result row is
 * how this system says "we do not know yet", so an export must not render that
 * absence as a number.
 */
export async function marksheetExport(
  supabase: Client,
  actor: ExportActor,
  scheduleId: string,
): Promise<{ export: ScheduleExport } | Fail> {
  const schedule = await loadSchedule(supabase, actor, scheduleId);
  if ('error' in schedule) return schedule;

  const results: Array<{
    user_id: string;
    attempt_id: string;
    total: number;
    max_total: number;
    correct: number;
    answered: number;
    unanswered: number;
    item_count: number;
    graded_at: string;
    released_at: string | null;
  }> = [];

  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase
      .from('results')
      .select(
        'user_id, attempt_id, total, max_total, correct, answered, unanswered, item_count, graded_at, released_at',
      )
      .eq('schedule_id', scheduleId)
      /* The filter is in SQL as well as in the loop below. One of them is
         enough; having both means a refactor of either cannot quietly widen
         what a marksheet contains. */
      .not('released_at', 'is', null)
      .order('user_id')
      .range(offset, offset + PAGE - 1);

    if (error) return { error: error.message, status: 400 };
    results.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }

  const released = results.filter((row) => row.released_at !== null);

  if (released.length === 0) {
    return {
      error:
        'Results have not been released for this sitting. A marksheet contains released marks ' +
        'only — release the results first, then export.',
      status: 409,
    };
  }

  const names = await namesFor(
    supabase,
    released.map((row) => row.user_id),
  );

  const rows: unknown[][] = [
    [
      'Candidate id',
      'Candidate name',
      'Attempt id',
      'Marks',
      'Out of',
      'Percent',
      'Correct',
      'Answered',
      'Unanswered',
      'Questions',
      'Graded (UTC)',
      'Released (UTC)',
    ],
    ...released.map((row) => [
      row.user_id,
      names.get(row.user_id) ?? '',
      row.attempt_id,
      row.total,
      row.max_total,
      row.max_total > 0 ? Math.round((row.total / row.max_total) * 1000) / 10 : '',
      row.correct,
      row.answered,
      row.unanswered,
      row.item_count,
      row.graded_at,
      row.released_at,
    ]),
  ];

  return {
    export: {
      filename: `marksheet-${slug(schedule.title)}-${slug(schedule.name)}.csv`,
      rows,
      rowCount: released.length,
    },
  };
}

/**
 * Incidents: the integrity events the server recorded for this sitting.
 *
 * `counted` and `warning_number` are both columns because they are the server's
 * own decision (Pass 5: the browser reports what it saw, the count is
 * `count(*)` taken in the inserting transaction). An export that showed only
 * the countable ones would hide the coalescing — one alt-tab fires two events —
 * and make the warning numbers look wrong.
 */
export async function incidentsExport(
  supabase: Client,
  actor: ExportActor,
  scheduleId: string,
): Promise<{ export: ScheduleExport } | Fail> {
  const schedule = await loadSchedule(supabase, actor, scheduleId);
  if ('error' in schedule) return schedule;

  const events: Array<{
    id: number;
    attempt_id: string;
    user_id: string;
    type: string;
    counted: boolean;
    warning_number: number | null;
    server_ts: string;
    client_ts: string | null;
  }> = [];

  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase
      .from('integrity_events')
      .select('id, attempt_id, user_id, type, counted, warning_number, server_ts, client_ts')
      .eq('schedule_id', scheduleId)
      .order('server_ts')
      .range(offset, offset + PAGE - 1);

    if (error) return { error: error.message, status: 400 };
    events.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }

  const names = await namesFor(
    supabase,
    events.map((row) => row.user_id),
  );

  const rows: unknown[][] = [
    [
      'Event id',
      'Recorded (UTC)',
      'Reported by client (UTC)',
      'Candidate id',
      'Candidate name',
      'Attempt id',
      'Type',
      'Counted',
      'Warning number',
    ],
    ...events.map((row) => [
      row.id,
      row.server_ts,
      row.client_ts ?? '',
      row.user_id,
      names.get(row.user_id) ?? '',
      row.attempt_id,
      row.type,
      row.counted ? 'yes' : 'no',
      row.warning_number ?? '',
    ]),
  ];

  return {
    export: {
      filename: `incidents-${slug(schedule.title)}-${slug(schedule.name)}.csv`,
      rows,
      /* Zero events is an ANSWER here, unlike zero released results: "nothing
         was flagged in this sitting" is the outcome everybody hopes for, and a
         file saying so is exactly what a chief invigilator files. */
      rowCount: events.length,
    },
  };
}

const BUILDERS: Record<
  ScheduleReport,
  (
    supabase: Client,
    actor: ExportActor,
    scheduleId: string,
  ) => Promise<{ export: ScheduleExport } | Fail>
> = {
  attendance: attendanceExport,
  marksheet: marksheetExport,
  incidents: incidentsExport,
};

/**
 * Build one report and audit that it left the building.
 *
 * The audit write is AFTER the rows are assembled and its failure is logged and
 * ignored — an audit row must not become a way to deny somebody their own
 * report, and a refused marksheet leaves no row because nothing was disclosed.
 */
export async function buildScheduleExport(
  supabase: Client,
  actor: ExportActor,
  scheduleId: string,
  report: ScheduleReport,
): Promise<{ export: ScheduleExport } | Fail> {
  const outcome = await BUILDERS[report](supabase, actor, scheduleId);
  if ('error' in outcome) return outcome;

  const audit = await recordAuditEvent(supabase, {
    action: 'schedule.export',
    entity: 'schedule',
    entityId: scheduleId,
    after: { report, rows: outcome.export.rowCount, filename: outcome.export.filename },
  });
  if ('error' in audit) console.error('[audit] schedule.export failed', audit.error);

  return outcome;
}
