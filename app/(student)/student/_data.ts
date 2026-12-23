import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/database.types';
import type { WindowState } from './open-label';

/**
 * What the candidate's own screens need about their sittings, loaded once.
 *
 * ## Why this module exists
 *
 * Six screens show the same facts about the same rows — the dashboard, My
 * examinations, Exam schedule, an examination's detail page, the readiness
 * hand-off and the header's notification bell. Six copies of the query is six
 * chances for two of them to disagree about whether a window is open, which is
 * exactly the kind of disagreement a candidate reads as a bug in the exam.
 *
 * ## It decides nothing
 *
 * RLS does the filtering: `schedules_select_assigned` returns only the windows
 * this candidate is assigned to and `attempts_select_own` only their own
 * attempt, so this is a read, not an authorisation. Whether a candidate may
 * START is answered by `start_attempt()` in Postgres; `windowState` here is for
 * drawing a badge.
 *
 * The clock is read ONCE, on the server, and passed down — the server owns exam
 * time (docs/BUILD-SPEC.md §1), and two components reading `Date.now()` a second
 * apart is how a list says "Upcoming" beside a button that says "Start".
 */

export interface ExamRow {
  scheduleId: string;
  attemptId: string | null;
  title: string;
  /** The exam's own code, where the examiner gave it one in the description. */
  code: string;
  sessionName: string;
  opensAtLabel: string;
  closesAtLabel: string;
  /** Date parts in the exam's own zone, for the card and the schedule rail. */
  opensDay: string;
  opensMonth: string;
  opensTime: string;
  opensDate: string;
  timezone: string;
  status: string | null;
  totalItems: number;
  totalMarks: number;
  /** Minutes, from the attempt's own allowance where one has been built. */
  durationMin: number;
  /**
   * Where the candidate sits it. `schedules.centre_id` is the only fact the
   * schema carries about this: a sitting bound to a centre is invigilated in a
   * lab, one without is taken remotely.
   */
  delivery: 'Campus lab' | 'Remote';
  /**
   * Whether the window is open, decided SERVER-side.
   *
   * The server owns exam time, so no screen consults the device clock to decide
   * whether a candidate may start — and the start endpoint re-checks regardless.
   */
  windowState: WindowState;
}

/** Whether a window is yet to open, open now, or already closed. */
function windowStateOf(
  opensAt: string,
  closesAt: string,
  nowMs: number,
): WindowState {
  if (nowMs < Date.parse(opensAt)) return 'before';
  if (nowMs >= Date.parse(closesAt)) return 'after';
  return 'open';
}

/** Renders a UTC instant in the exam's own zone. */
export function inZone(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

/** One part of an instant, in the exam's own zone. Falsy-safe for a bad zone. */
export function partInZone(
  iso: string,
  timeZone: string,
  options: Intl.DateTimeFormatOptions,
): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, ...options }).format(new Date(iso));
  } catch {
    return '';
  }
}

/** A finished sitting: the candidate's relationship with it is over. */
export function isFinished(row: ExamRow): boolean {
  return (
    row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED' || row.status === 'NEEDS_MANUAL'
  );
}

/**
 * The reference's status vocabulary, for a real row.
 *
 * Upcoming · Live · Completed · Closed, which is what `statusColor()` in the
 * prototype colours. "Live" is ours: the reference has no concept of a window
 * that is open right now, and it is the single most important thing this screen
 * can tell a candidate.
 */
export function statusLabelOf(row: ExamRow): {
  label: string;
  variant: 'success' | 'warning' | 'danger' | 'neutral';
} {
  if (isFinished(row)) {
    return {
      label: row.status === 'AUTO_SUBMITTED' ? 'Auto-submitted' : 'Completed',
      variant: 'success',
    };
  }
  if (row.status === 'IN_PROGRESS') return { label: 'In progress', variant: 'warning' };
  if (row.windowState === 'open') return { label: 'Live', variant: 'danger' };
  if (row.windowState === 'before') return { label: 'Upcoming', variant: 'success' };
  return { label: 'Closed', variant: 'neutral' };
}

export interface CandidateExams {
  rows: ExamRow[];
  openNow: ExamRow[];
  upcoming: ExamRow[];
  completed: ExamRow[];
  /** Whatever the candidate should look at first — open beats scheduled. */
  featured: ExamRow | null;
  cohorts: { id: string; name: string }[];
  /** Set when the sittings could not be read. The lists are then empty and mean nothing. */
  error: string | null;
  cohortsFailed: boolean;
  nowMs: number;
}

/**
 * Load every sitting this candidate can see, plus their cohorts.
 *
 * `nowMs` is passed in by the page so that one request's screens all agree
 * about the time.
 */
export async function loadCandidateExams(
  supabase: SupabaseClient<Database>,
  userId: string,
  nowMs: number,
): Promise<CandidateExams> {
  const { data: attempts, error: attemptsError } = await supabase
    .from('attempts')
    .select('id, schedule_id, status, total_items, total_marks, duration_sec, submitted_at')
    .eq('user_id', userId);

  /* A sitting that closed over a day ago is only worth listing if this candidate
     sat it. Without the second half, a paper left Completed the day after. */
  const recent = `closes_at.gte.${new Date(nowMs - 86_400_000).toISOString()}`;
  const sat = (attempts ?? [])
    .filter((attempt) => attempt.status !== 'PRECREATED')
    .map((attempt) => attempt.schedule_id);

  const { data: schedules, error: schedulesError } = await supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, late_start_limit_sec, status, centre_id,
       exam_versions!schedules_exam_version_id_fkey (
         settings_jsonb,
         exams!exam_versions_exam_id_fkey ( title, description )
       )`,
    )
    .neq('status', 'cancelled')
    .or(sat.length > 0 ? `${recent},id.in.(${sat.join(',')})` : recent)
    .order('opens_at');

  const bySchedule = new Map((attempts ?? []).map((attempt) => [attempt.schedule_id, attempt]));

  const { data: memberships, error: membershipsError } = await supabase
    .from('cohort_members')
    .select('cohort_id, cohorts(name)')
    .eq('user_id', userId);

  /* Without the attempts a finished paper would read as one still to start. */
  const failed = schedulesError !== null || attemptsError !== null;

  const rows: ExamRow[] = (failed ? [] : (schedules ?? [])).map((schedule) => {
    const attempt = bySchedule.get(schedule.id);
    const exam = schedule.exam_versions?.exams;

    /*
      The exam's code. `exams` has no code column — the reference's "CSE-305" is
      a thing the examiner writes, and the description's leading token is where
      they write it — so this reads the description's first word only when it
      looks like a code, and is otherwise empty. It never invents one.
    */
    const firstWord = (exam?.description ?? '').trim().split(/\s+/u)[0] ?? '';
    const code = /^[A-Z]{2,6}[-\s]?\d{2,4}$/u.test(firstWord) ? firstWord : '';

    /*
      The paper's length. An attempt that has been pre-created carries the
      allowance the engine computed; before that, the exam version's own frozen
      setting is the only answer, and a version without one is untimed.
    */
    const settings = schedule.exam_versions?.settings_jsonb as
      | { timing?: { totalDurationSec?: number | null } }
      | undefined;
    const durationSec = attempt?.duration_sec ?? settings?.timing?.totalDurationSec ?? 0;

    return {
      scheduleId: schedule.id,
      attemptId: attempt?.id ?? null,
      title: exam?.title ?? 'Exam',
      code,
      sessionName: schedule.name,
      opensAtLabel: inZone(schedule.opens_at, schedule.timezone),
      closesAtLabel: inZone(schedule.closes_at, schedule.timezone),
      opensDay: partInZone(schedule.opens_at, schedule.timezone, { day: '2-digit' }),
      opensMonth: partInZone(schedule.opens_at, schedule.timezone, {
        month: 'short',
      }).toUpperCase(),
      opensTime: partInZone(schedule.opens_at, schedule.timezone, {
        hour: '2-digit',
        minute: '2-digit',
      }),
      opensDate: partInZone(schedule.opens_at, schedule.timezone, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }),
      timezone: schedule.timezone,
      windowState: windowStateOf(schedule.opens_at, schedule.closes_at, nowMs),
      status: attempt?.status ?? null,
      totalItems: attempt?.total_items ?? 0,
      totalMarks: Number(attempt?.total_marks ?? 0),
      durationMin: Math.round(Number(durationSec) / 60),
      delivery: schedule.centre_id ? 'Campus lab' : 'Remote',
    };
  });

  const openNow = rows.filter((row) => row.windowState === 'open' && !isFinished(row));
  const upcoming = rows.filter((row) => row.windowState === 'before' && !isFinished(row));
  // Most recent first.
  const completed = rows.filter(isFinished).reverse();

  const cohorts = (memberships ?? []).map((membership) => {
    const cohort = membership.cohorts as unknown as { name: string } | null;
    return { id: membership.cohort_id, name: cohort?.name ?? membership.cohort_id };
  });

  return {
    rows,
    openNow,
    upcoming,
    completed,
    featured: openNow[0] ?? upcoming[0] ?? null,
    cohorts,
    error: failed ? 'Your examinations could not be loaded. Reload the page to try again.' : null,
    cohortsFailed: membershipsError !== null,
    nowMs,
  };
}

/**
 * What the header bell says for a candidate.
 *
 * Built from rows that were loaded anyway, so the bell costs no query — and it
 * says nothing when there is nothing, rather than showing a plausible notice
 * nobody generated.
 */
export function notificationsFor(
  exams: CandidateExams,
): { icon: 'calendar' | 'shield' | 'alert' | 'mail'; title: string; body: string }[] {
  const items: { icon: 'calendar' | 'shield' | 'alert' | 'mail'; title: string; body: string }[] =
    [];

  for (const row of exams.openNow.slice(0, 3)) {
    items.push({
      icon: 'alert',
      title: `${row.title} is open now`,
      body: `Your examination window closes at ${row.closesAtLabel}.`,
    });
  }

  for (const row of exams.upcoming.slice(0, 3)) {
    items.push({
      icon: 'calendar',
      title: `${row.title} examination`,
      body: `Scheduled for ${row.opensDate} at ${row.opensTime} (${row.timezone}).`,
    });
  }

  return items;
}
