import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { isOk, releasePolicyOf, resolveHandler } from '@/lib/engine';
import {
  ReleaseResultsInput,
  type AttemptReviewItem,
  type AttemptResultView,
  type MyResultRow,
  type ScheduleResultsSummary,
  type SectionScoreView,
} from '@/lib/contracts';
import { attemptReference } from '@/lib/services/attempts';
import { recordAuditEvent } from '@/lib/services/audit';
import { enqueueResultEmail } from '@/lib/queue';
import type { Database } from '@/lib/db/types';

export * from './delivery';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Results delivery (docs/BUILD-SPEC.md §11) — the three ways a candidate meets
 * their score: the on-screen receipt, the portal, and the email.
 *
 * Every read here runs as the SIGNED-IN USER. Nothing in this module uses the
 * service-role client, and that is deliberate: if a release gate is ever wrong,
 * it must fail closed in Postgres rather than depend on a check in TypeScript.
 * The gate itself lives in two places that agree — the `results_select_own`
 * policy, and the explicit `released_at is not null` inside the definer
 * functions the portal calls.
 */

const num = (value: unknown): number => (typeof value === 'number' ? value : Number(value ?? 0));

export function percentOf(total: number | null, maxTotal: number): number | null {
  if (total === null || !Number.isFinite(maxTotal) || maxTotal <= 0) return null;
  return Math.round((total / maxTotal) * 1000) / 10;
}

/** Normalises the engine's section breakdown as stored in JSONB. */
export function toSectionViews(raw: unknown): SectionScoreView[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    const section = (entry ?? {}) as Record<string, unknown>;
    return {
      sectionId: typeof section.sectionId === 'string' ? section.sectionId : null,
      title: typeof section.title === 'string' ? section.title : 'Section',
      score: num(section.score),
      maxMarks: num(section.maxMarks),
      items: num(section.items),
      answered: num(section.answered),
      correct: num(section.correct),
      unanswered: num(section.unanswered),
    };
  });
}

/* ---------------------------------------------------------------------------
 * The portal — "My Results"
 * ------------------------------------------------------------------------- */

/**
 * Every released result for the signed-in candidate.
 *
 * Goes through public.get_my_results() rather than a table read, for a reason
 * that is not about convenience: a candidate cannot read `exams` or
 * `exam_versions` at all (Pass 2 restricts both to staff), so RLS alone cannot
 * produce a list that says which exam a score belongs to. The function is the
 * narrow window — own rows, released only, plus the exam title.
 */
export async function listMyResults(
  supabase: Client,
): Promise<{ results: MyResultRow[] } | Fail> {
  const { data, error } = await supabase.rpc('get_my_results');
  if (error) return { error: error.message, status: error.code === '42501' ? 401 : 400 };

  const rows = (data ?? []) as unknown as Array<{
    attempt_id: string;
    schedule_id: string;
    exam_title: string;
    session_name: string;
    timezone: string;
    submitted_at: string | null;
    total: number | string;
    max_total: number | string;
    section_scores_jsonb: unknown;
    item_count: number;
    answered: number;
    correct: number;
    unanswered: number;
    released_at: string;
    show_score: boolean;
    show_breakdown: boolean;
    show_correct_answers: boolean;
  }>;

  return {
    results: rows.map((row) => {
      // An exam may release a result without a mark; honour that here rather
      // than relying on a component to leave it off the screen.
      const total = row.show_score ? num(row.total) : null;
      return {
        attemptId: row.attempt_id,
        scheduleId: row.schedule_id,
        examTitle: row.exam_title,
        sessionName: row.session_name,
        timezone: row.timezone,
        submittedAt: row.submitted_at,
        releasedAt: row.released_at,
        total,
        maxTotal: num(row.max_total),
        percent: percentOf(total, num(row.max_total)),
        itemCount: row.item_count,
        answered: row.answered,
        correct: row.correct,
        unanswered: row.unanswered,
        sections: row.show_breakdown && row.show_score ? toSectionViews(row.section_scores_jsonb) : [],
        canReviewAnswers: row.show_correct_answers,
      };
    }),
  };
}

/* ---------------------------------------------------------------------------
 * The receipt — "is my result out yet?"
 * ------------------------------------------------------------------------- */

/**
 * One attempt's result, for the receipt and the portal's detail page.
 *
 * `released: false` is a successful answer, not an error. The held shape carries
 * no score field at all — the RPC does not return one — so a client bug cannot
 * reveal a mark that has not been released.
 */
export async function loadAttemptResult(
  supabase: Client,
  attemptId: string,
): Promise<{ view: AttemptResultView } | Fail> {
  const { data, error } = await supabase.rpc('get_attempt_result_summary', {
    p_attempt_id: attemptId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    };
  }

  const summary = (data ?? {}) as Record<string, unknown>;
  const reference = attemptReference(attemptId);

  if (summary.released !== true) {
    const expectedAt = typeof summary.expectedAt === 'string' ? summary.expectedAt : null;
    return {
      view: {
        released: false,
        attemptId,
        reference,
        submittedAt: typeof summary.submittedAt === 'string' ? summary.submittedAt : null,
        expectedAt,
        message:
          summary.releasePolicy === 'manual'
            ? 'Your result will be published by the examination office.'
            : expectedAt
              ? 'Your result will be published after this exam window closes.'
              : 'Your result is being prepared.',
      },
    };
  }

  const showScore = summary.showScore !== false;
  const total = showScore ? num(summary.total) : null;
  const maxTotal = num(summary.maxTotal);

  return {
    view: {
      released: true,
      attemptId,
      reference,
      scheduleId: typeof summary.scheduleId === 'string' ? summary.scheduleId : '',
      examTitle: typeof summary.examTitle === 'string' ? summary.examTitle : 'Exam',
      sessionName: typeof summary.sessionName === 'string' ? summary.sessionName : '',
      timezone: typeof summary.timezone === 'string' ? summary.timezone : 'UTC',
      submittedAt: typeof summary.submittedAt === 'string' ? summary.submittedAt : null,
      releasedAt: typeof summary.releasedAt === 'string' ? summary.releasedAt : '',
      total,
      maxTotal,
      percent: percentOf(total, maxTotal),
      itemCount: num(summary.itemCount),
      answered: num(summary.answered),
      correct: num(summary.correct),
      unanswered: num(summary.unanswered),
      sections:
        showScore && summary.showSectionBreakdown !== false
          ? toSectionViews(summary.sections)
          : [],
      canReviewAnswers: summary.canReviewAnswers === true,
    },
  };
}

/* ---------------------------------------------------------------------------
 * The answer review
 * ------------------------------------------------------------------------- */

/**
 * The candidate's own paper with the correct answers beside their own.
 *
 * All four gates — ownership, release, the exam's opt-in, and "no sitting still
 * open" — are inside public.get_attempt_review(). This function does no
 * checking of its own and must not start: a second, softer copy of the rule in
 * TypeScript is how the two drift apart.
 *
 * Options are re-ordered into THIS candidate's own permutation through the same
 * engine function the runner used, so the review shows the paper they actually
 * sat rather than the authored order.
 */
export async function loadAttemptReview(
  supabase: Client,
  attemptId: string,
): Promise<{ items: AttemptReviewItem[] } | Fail> {
  const { data, error } = await supabase.rpc('get_attempt_review', { p_attempt_id: attemptId });

  if (error) {
    if (error.code === '42501') {
      return {
        error: /not been released/i.test(error.message)
          ? 'This result has not been released yet'
          : 'Answer review is not available for this exam',
        status: 403,
      };
    }
    return { error: error.message, status: error.code === 'P0002' ? 404 : 400 };
  }

  const rows = (data ?? []) as unknown as Array<{
    attempt_item_id: string;
    item_position: number;
    section_id: string | null;
    section_title: string | null;
    question_version_id: string;
    type: string;
    stem_rich: string;
    payload_jsonb: unknown;
    option_order: number[];
    max_marks: number | string;
    score: number | string | null;
    response_value: unknown;
    answer_key: unknown;
    rubric_jsonb: unknown;
    attempt_seed: string | null;
    shuffle_presentation: boolean | null;
  }>;

  const items: AttemptReviewItem[] = [];

  for (const row of rows) {
    const handler = resolveHandler(row.type);
    if (!isOk(handler)) {
      return { error: `Unknown question type "${row.type}" on this paper`, status: 500 };
    }

    const view = handler.value.toCandidatePayload(
      {
        id: row.question_version_id,
        type: row.type,
        stemRich: row.stem_rich,
        payload: row.payload_jsonb,
        // The key is rendered separately; the candidate view never carries one.
        answerKey: null,
        defaultMarks: num(row.max_marks),
        negativeMarks: 0,
      } as never,
      {
        optionOrder: row.option_order.length > 0 ? row.option_order : undefined,
        // Pass 7: the same seed the runner used, so a matching item's columns
        // and an ordering item's sequence are the ones the candidate actually
        // saw rather than the authored order.
        seed: row.attempt_seed ?? undefined,
        shuffle: row.shuffle_presentation ?? false,
      },
    );

    if (!isOk(view)) {
      return { error: `Could not render question ${row.item_position}`, status: 500 };
    }

    const rubric = (row.rubric_jsonb ?? {}) as { answered?: boolean; correct?: boolean };

    items.push({
      attemptItemId: row.attempt_item_id,
      position: row.item_position,
      sectionId: row.section_id,
      sectionTitle: row.section_title,
      type: view.value.type,
      stemRich: view.value.stemRich,
      payload: view.value.payload,
      maxMarks: num(row.max_marks),
      score: row.score === null ? null : num(row.score),
      response: row.response_value ?? null,
      correctAnswer: row.answer_key ?? null,
      answered: rubric.answered === true,
      correct: rubric.correct === true,
    });
  }

  return { items };
}

/* ---------------------------------------------------------------------------
 * The staff release action
 * ------------------------------------------------------------------------- */

export interface ReleaseOutcome {
  scheduleId: string;
  released: number;
  resultsOnSchedule: number;
  releasedAt: string;
  emailsQueued: number;
}

/**
 * POST /schedules/:id/release-results — the manual override (§12).
 *
 * Runs as the signed-in staff member. `release_schedule_results()` checks the
 * authorisation itself (the exam's owner or an org admin — a reviewer may watch
 * a sitting but must not decide when a cohort learns its marks) and writes the
 * audit row inside the same transaction as the release, so the two cannot
 * diverge.
 *
 * Emails are queued afterwards and fail-soft: a Redis outage must not make a
 * release fail, because the release has already happened and the portal already
 * shows the marks. The email sweeper picks up anything the queue missed.
 */
export async function releaseScheduleResults(
  supabase: Client,
  scheduleId: string,
  input: unknown,
): Promise<{ outcome: ReleaseOutcome } | Fail> {
  const parsed = ReleaseResultsInput.safeParse(input ?? {});
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const { data, error } = await supabase.rpc('release_schedule_results', {
    p_schedule_id: scheduleId,
    p_trigger: 'manual',
  });

  if (error) {
    return {
      error:
        error.code === '42501'
          ? 'Your roles do not permit releasing results for this exam'
          : error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    };
  }

  const result = (data ?? {}) as {
    released?: number;
    resultsOnSchedule?: number;
    releasedAt?: string;
  };

  // The RPC's own audit row records the release. This second one records the
  // human context — who asked for it and why — which the RPC cannot know.
  if (parsed.data.note) {
    const audit = await recordAuditEvent(supabase, {
      action: 'result.release',
      entity: 'schedule',
      entityId: scheduleId,
      after: { note: parsed.data.note, released: result.released ?? 0, trigger: 'manual' },
    });
    if ('error' in audit) console.error('[audit] result.release note failed', audit.error);
  }

  let emailsQueued = 0;
  if (parsed.data.sendEmail && (result.released ?? 0) > 0) {
    const queued = await enqueueResultEmail({ scheduleId });
    if (queued.enqueued) emailsQueued = result.released ?? 0;
    else console.warn(`[results.release] emails not queued for ${scheduleId}: ${queued.reason}`);
  }

  return {
    outcome: {
      scheduleId,
      released: result.released ?? 0,
      resultsOnSchedule: result.resultsOnSchedule ?? 0,
      releasedAt: result.releasedAt ?? new Date().toISOString(),
      emailsQueued,
    },
  };
}

/* ---------------------------------------------------------------------------
 * The staff overview
 * ------------------------------------------------------------------------- */

/**
 * What a schedule's results look like to staff: how many attempts exist, how
 * many are graded, how many are released, how the emails went.
 *
 * Reads as the signed-in user, so the `results_select_staff` policy is what
 * limits it to their own org.
 */
export async function scheduleResultsSummary(
  supabase: Client,
  scheduleId: string,
): Promise<{ summary: ScheduleResultsSummary } | Fail> {
  const { data: schedule, error } = await supabase
    .from('schedules')
    .select('id, closes_at, exam_version_id')
    .eq('id', scheduleId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!schedule) return { error: 'Schedule not found', status: 404 };

  // Counted by the database: a read of the rows stops at 1,000.
  const [attempts, graded, released, stamped, version, { data: delivery }] = await Promise.all([
    supabase
      .from('attempts')
      .select('id', { count: 'exact', head: true })
      .eq('schedule_id', scheduleId),
    supabase
      .from('results')
      .select('attempt_id', { count: 'exact', head: true })
      .eq('schedule_id', scheduleId),
    supabase
      .from('results')
      .select('attempt_id', { count: 'exact', head: true })
      .eq('schedule_id', scheduleId)
      .not('released_at', 'is', null),
    supabase
      .from('results')
      .select('release_policy')
      .eq('schedule_id', scheduleId)
      .limit(1)
      .maybeSingle(),
    supabase
      .from('exam_versions')
      .select('settings_jsonb')
      .eq('id', schedule.exam_version_id)
      .maybeSingle(),
    // The delivery ledger names every candidate on the schedule, so it has no
    // row-level policy at all. Staff see the aggregate, through this RPC.
    supabase.rpc('schedule_delivery_stats', { p_schedule_id: scheduleId }),
  ]);

  const failed = attempts.error ?? graded.error ?? released.error;
  if (failed) return { error: 'The results could not be counted. Reload the page.', status: 500 };

  const gradedCount = graded.count ?? 0;
  const releasedCount = released.count ?? 0;
  const stats = (delivery ?? {}) as { sent?: number; failed?: number };

  return {
    summary: {
      scheduleId,
      attempts: attempts.count ?? 0,
      graded: gradedCount,
      released: releasedCount,
      held: gradedCount - releasedCount,
      emailsSent: num(stats.sent),
      emailsFailed: num(stats.failed),
      // Before anything is marked, the exam's own setting. Some roles cannot read it.
      releasePolicy:
        stamped.data?.release_policy ??
        (version.data ? releasePolicyOf(version.data.settings_jsonb as never) : 'unknown'),
      closesAt: schedule.closes_at,
      windowClosed: Date.now() >= new Date(schedule.closes_at).getTime(),
    },
  };
}
