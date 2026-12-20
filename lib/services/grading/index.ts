import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ENGINE_VERSION,
  effectiveNegativeMarks,
  type CriterionAward,
  gradeAttempt,
  isOk,
  releaseDecision,
  releasePolicyOf,
  type AttemptGrade,
  type GradableItem,
  type GradableSection,
  type QuestionTypeKey,
  type ReleasePolicy,
  type ReleaseTrigger,
  type SectionScoringPolicy,
} from '@/lib/engine';
import type { Database } from '@/lib/db/types';
import { doubleMarkingOf } from './manual';
import { runGradingExecutions, withTestResults } from '../coding';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Auto-grading (docs/BUILD-SPEC.md §6 step 5, §11).
 *
 * Division of labour, unchanged from Pass 3:
 *   lib/engine   decides every mark, and whether the result may be released
 *   this module  fetches rows and hands them over
 *   Postgres     enforces who may read a key and who may write a mark
 *
 * ## Why this runs as service_role
 *
 * Grading reads ANSWER KEYS. No signed-in user may do that for a delivered
 * paper, and the candidate certainly may not. `get_attempt_grading_inputs()` is
 * granted to service_role alone and refuses an attempt that is not finalised, so
 * the bypass is as narrow as the task: one submitted attempt, its own items,
 * nothing else.
 *
 * ## Idempotence
 *
 * Grading is a pure function of (paper, responses, keys), and responses are
 * frozen the moment the attempt is finalised. Re-running the job therefore
 * recomputes identical marks and overwrites them with themselves.
 * `apply_attempt_grade()` upserts by primary key and stores a total rather than
 * accumulating one, so nothing can be double-counted — which is what makes it
 * safe for the queue to retry and for the sweeper to race it.
 */

/** Rows returned by public.get_attempt_grading_inputs(). */
interface GradingInputRow {
  attempt_item_id: string;
  item_position: number;
  section_id: string | null;
  section_ord: number | null;
  section_title: string | null;
  section_scoring_jsonb: unknown;
  question_version_id: string;
  type: string;
  payload_jsonb: unknown;
  /** The key. Named by the RPC, never by a column select. */
  answer_key: unknown;
  max_marks: number | string;
  negative_marks: number | string;
  response_value: unknown;
  /** Pass 8: the reconciled human mark, or null while the item is in the queue. */
  manual_score: number | string | null;
  manual_criteria: unknown;
  manual_feedback: string | null;
}

export interface AttemptGradingContext {
  attemptId: string;
  scheduleId: string;
  examVersionId: string;
  orgId: string;
  userId: string;
  status: string;
  policy: ReleasePolicy;
  closesAtMs: number;
  alreadyReleased: boolean;
  /**
   * Pass 8: independent marks each manual item needs, from the exam's own
   * `settings_jsonb.grading`. 1 under single marking, which is the default.
   */
  requiredMarks: number;
}

const num = (value: number | string): number => (typeof value === 'number' ? value : Number(value));

/** Reads a section's scoring policy out of JSONB, with the engine's defaults. */
function scoringPolicyOf(raw: unknown): SectionScoringPolicy {
  const policy = (raw ?? {}) as Partial<SectionScoringPolicy>;
  return {
    partialCredit: policy.partialCredit ?? 'none',
    negativeMarking: policy.negativeMarking ?? { enabled: true, override: null },
    marksOverride: policy.marksOverride ?? null,
  };
}

/**
 * Everything about an attempt that grading needs but its items do not carry:
 * which exam it belongs to, when its window closes, and whether its result has
 * already been released.
 */
export async function loadGradingContext(
  service: Client,
  attemptId: string,
): Promise<{ context: AttemptGradingContext } | Fail> {
  const { data: attempt, error } = await service
    .from('attempts')
    .select('id, schedule_id, exam_version_id, org_id, user_id, status')
    .eq('id', attemptId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!attempt) return { error: 'Attempt not found', status: 404 };

  // Pass 8: NEEDS_MANUAL is a submitted attempt being marked, and re-grading it
  // is exactly what happens when its last manual mark lands.
  if (
    attempt.status !== 'SUBMITTED' &&
    attempt.status !== 'AUTO_SUBMITTED' &&
    attempt.status !== 'NEEDS_MANUAL'
  ) {
    return {
      error: `This attempt has not been submitted, so it cannot be graded (status ${attempt.status})`,
      status: 409,
    };
  }

  const [{ data: version }, { data: schedule }, { data: existing }] = await Promise.all([
    service
      .from('exam_versions')
      .select('id, settings_jsonb')
      .eq('id', attempt.exam_version_id)
      .maybeSingle(),
    service.from('schedules').select('id, closes_at').eq('id', attempt.schedule_id).maybeSingle(),
    service.from('results').select('attempt_id, released_at').eq('attempt_id', attemptId).maybeSingle(),
  ]);

  if (!schedule) return { error: 'Schedule not found', status: 404 };

  return {
    context: {
      attemptId: attempt.id,
      scheduleId: attempt.schedule_id,
      examVersionId: attempt.exam_version_id,
      orgId: attempt.org_id,
      userId: attempt.user_id,
      status: attempt.status,
      // An unrecognised stored policy falls back to holding, never to releasing.
      policy: releasePolicyOf(version?.settings_jsonb as never),
      closesAtMs: new Date(schedule.closes_at).getTime(),
      alreadyReleased: Boolean(existing?.released_at),
      requiredMarks: doubleMarkingOf(version?.settings_jsonb).enabled
        ? doubleMarkingOf(version?.settings_jsonb).requiredMarks
        : 1,
    },
  };
}

/**
 * Maps the attempt's rows into the engine's `GradableItem`s.
 *
 * The only place marks policy is resolved: `attempt_items.max_marks` already
 * carries the effective positive marks (rule override → section override →
 * default, applied at composition), and the negative magnitude is resolved here
 * by the engine's own `effectiveNegativeMarks`. Nothing re-derives either.
 */
export async function loadGradingInputs(
  service: Client,
  attemptId: string,
): Promise<{ items: GradableItem[]; sections: GradableSection[] } | Fail> {
  const { data, error } = await service.rpc('get_attempt_grading_inputs', {
    p_attempt_id: attemptId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 409 : 400,
    };
  }

  const rows = (data ?? []) as unknown as GradingInputRow[];
  const items: GradableItem[] = [];
  const sections = new Map<string, GradableSection>();

  for (const row of rows) {
    const policy = scoringPolicyOf(row.section_scoring_jsonb);

    if (row.section_id && !sections.has(row.section_id)) {
      sections.set(row.section_id, {
        sectionId: row.section_id,
        ord: row.section_ord ?? Number.MAX_SAFE_INTEGER,
        title: row.section_title ?? 'Section',
      });
    }

    items.push({
      attemptItemId: row.attempt_item_id,
      position: row.item_position,
      sectionId: row.section_id,
      questionVersionId: row.question_version_id,
      type: row.type as QuestionTypeKey,
      payload: row.payload_jsonb,
      answerKey: row.answer_key,
      maxMarks: num(row.max_marks),
      negativeMarks: effectiveNegativeMarks(num(row.negative_marks), policy),
      partialCredit: policy.partialCredit,
      response: row.response_value ?? null,
      /**
       * Pass 8. The engine cannot compute this — a human decided it — so it is
       * supplied alongside the response and the key. Once present, the item
       * grades exactly like an auto item: same aggregation, same section
       * breakdown, same total. That is what makes "auto + manual" ONE result
       * rather than two added together afterwards.
       */
      manualScore: row.manual_score === null ? null : num(row.manual_score),
      manualCriteria: (row.manual_criteria ?? null) as CriterionAward[] | null,
      manualFeedback: row.manual_feedback,
    });
  }

  return { items, sections: [...sections.values()] };
}

export interface GradeOutcome {
  attemptId: string;
  total: number;
  maxTotal: number;
  items: number;
  released: boolean;
  releaseTrigger: ReleaseTrigger | null;
  regraded: boolean;
  /** Pass 8: items still with a human. While > 0 there is no result row. */
  pendingManual: number;
  /** Pass 8: false while anything is pending. `total` is then partial. */
  complete: boolean;
  /** The attempt's status after this pass — NEEDS_MANUAL, or back where it was. */
  status: string;
  grade: AttemptGrade;
}

/**
 * Grades one submitted attempt end to end.
 *
 * Release is decided here rather than in the database, because it is policy:
 * `releaseDecision()` is pure and unit-tested, and this asks it twice —
 * once as a grading-time trigger (which only an `immediate` exam answers), and
 * then, if the policy holds until close and the window has ALREADY closed, once
 * more as a close trigger. Without the second question, the last candidate to
 * submit — whose attempt is often auto-submitted at the close itself — would
 * sit held until the next sweep for no reason a candidate could understand.
 */
export async function gradeAttemptById(
  service: Client,
  attemptId: string,
  nowMs = Date.now(),
): Promise<{ outcome: GradeOutcome } | Fail> {
  const loaded = await loadGradingContext(service, attemptId);
  if ('error' in loaded) return loaded;
  const context = loaded.context;

  const inputs = await loadGradingInputs(service, attemptId);
  if ('error' in inputs) return inputs;

  /**
   * Pass 12. Coding items are EXECUTED before anything is scored.
   *
   * A coding item is auto-graded — the marks come from a machine, just not from
   * this one — so by the time the engine sees it, its response must carry the
   * per-test verdicts an isolated Judge0 produced. This is the one place in the
   * grading path that does I/O, and it is the worker's own process, which is
   * where I/O belongs.
   *
   * ## A failed execution REFUSES to mark
   *
   * If the execution service is unreachable, or a batch does not settle, this
   * returns an error and the grading job fails. The attempt stays ungraded, the
   * job retries, and the backlog sweeper keeps it in view. Scoring the coding
   * items zero instead would publish a wrong mark that looks exactly like a right
   * one — and Pass 8 established that the absence of a result row is how this
   * system says "we do not know the score yet".
   */
  const codingItems = inputs.items.filter((item) => item.type === 'coding');

  if (codingItems.length > 0) {
    const executed = await runGradingExecutions(
      service,
      codingItems.map((item) => ({
        attemptItemId: item.attemptItemId,
        type: item.type,
        payload: item.payload,
        answerKey: item.answerKey,
        response: item.response,
      })),
    );

    if (!executed.ok) {
      return {
        error: `Could not run this attempt's code: ${executed.error}`,
        status: 503,
      };
    }

    const byItem = new Map(
      executed.executions.map((execution) => [execution.attemptItemId, execution.results]),
    );

    for (const item of inputs.items) {
      if (item.type !== 'coding') continue;
      item.response = withTestResults(item.response, byItem.get(item.attemptItemId) ?? []);
    }
  }

  const graded = gradeAttempt({ items: inputs.items, sections: inputs.sections });
  if (!isOk(graded)) {
    return {
      error: `Could not grade this attempt: ${graded.errors.map((e) => e.message).join('; ')}`,
      status: 422,
      details: graded.errors,
    };
  }
  const grade = graded.value;

  let decision = releaseDecision({
    policy: context.policy,
    trigger: 'grading',
    closesAtMs: context.closesAtMs,
    nowMs,
    alreadyReleased: context.alreadyReleased,
  });

  if (!decision.release && decision.reason === 'policy_holds_until_close') {
    decision = releaseDecision({
      policy: context.policy,
      trigger: 'window_close',
      closesAtMs: context.closesAtMs,
      nowMs,
      alreadyReleased: context.alreadyReleased,
    });
  }

  /**
   * Pass 8. The items split three ways, and what goes where is the engine's
   * verdict:
   *
   *   * AUTO items become `grades` rows written here;
   *   * PENDING items become `grading_tasks` rows, and the attempt moves to
   *     NEEDS_MANUAL with no `results` row at all;
   *   * MARKED MANUAL items are left alone. Their `grades` row was written by
   *     `record_grader_mark()`, which names the grader — and `grades` has a
   *     CHECK that a non-auto row must. This function has no grader to name, so
   *     rewriting one would violate it. Their score still reaches the total,
   *     through `p_result`.
   *
   * A pending item is deliberately absent from `p_items` too: its score is a
   * placeholder of 0, and writing that as a grade would make a half-marked paper
   * indistinguishable from a badly answered one.
   */
  const marks = grade.items.filter((item) => !item.pending && !item.manual);
  const pending = grade.items.filter((item) => item.pending);

  const { data, error } = await service.rpc('apply_attempt_grade', {
    p_attempt_id: attemptId,
    p_items: marks.map((item) => ({
      attemptItemId: item.attemptItemId,
      score: item.score,
      maxMarks: item.maxMarks,
      rubric: item.rubric,
    })) as never,
    p_result: {
      total: grade.total,
      maxTotal: grade.maxTotal,
      sections: grade.sections,
      itemCount: grade.itemCount,
      answered: grade.answered,
      correct: grade.correct,
      unanswered: grade.unanswered,
      engineVersion: ENGINE_VERSION,
    } as never,
    p_release_policy: context.policy,
    // A paper still being marked is never released, whatever the policy says.
    p_release: decision.release && grade.complete,
    p_pending: pending.map((item) => ({
      attemptItemId: item.attemptItemId,
      questionVersionId: item.questionVersionId,
      position: item.position,
      maxMarks: item.maxMarks,
    })) as never,
    p_required_marks: context.requiredMarks,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 409 : 400,
    };
  }

  const applied = (data ?? {}) as {
    items?: number;
    released?: boolean;
    regraded?: boolean;
    pending?: number;
    status?: string;
    complete?: boolean;
  };

  return {
    outcome: {
      attemptId,
      total: grade.total,
      maxTotal: grade.maxTotal,
      items: applied.items ?? marks.length,
      released: applied.released ?? false,
      releaseTrigger: decision.release && grade.complete ? decision.trigger : null,
      regraded: applied.regraded ?? false,
      pendingManual: applied.pending ?? grade.pendingManual,
      complete: applied.complete ?? grade.complete,
      status: applied.status ?? context.status,
      grade,
    },
  };
}

/**
 * Grades every ungraded finalised attempt on a schedule.
 *
 * The safety net beside the per-attempt job, for the same reason auto-submit has
 * a sweeper: an exam must not depend on a queue surviving. Bounded, and partial
 * failure is reported rather than fatal — one unreadable attempt must not stop
 * a cohort being marked.
 */
export async function gradeScheduleBacklog(
  service: Client,
  scheduleId: string,
  limit = 200,
): Promise<{ checked: number; graded: number; failed: number; errors: string[] }> {
  const summary = { checked: 0, graded: 0, failed: 0, errors: [] as string[] };

  const { data: attempts, error } = await service
    .from('attempts')
    .select('id')
    .eq('schedule_id', scheduleId)
    .in('status', ['SUBMITTED', 'AUTO_SUBMITTED'])
    .order('submitted_at')
    .limit(Math.max(1, Math.min(limit, 2000)));

  if (error) {
    summary.errors.push(error.message);
    return summary;
  }

  const ids = (attempts ?? []).map((attempt) => attempt.id);
  if (ids.length === 0) return summary;

  const { data: existing } = await service
    .from('results')
    .select('attempt_id')
    .in('attempt_id', ids);

  const graded = new Set((existing ?? []).map((row) => row.attempt_id));
  const pending = ids.filter((id) => !graded.has(id));
  summary.checked = pending.length;

  for (const id of pending) {
    const outcome = await gradeAttemptById(service, id);
    if ('error' in outcome) {
      summary.failed += 1;
      summary.errors.push(`${id}: ${outcome.error}`);
      continue;
    }
    summary.graded += 1;
  }

  return summary;
}
export * from './manual';
