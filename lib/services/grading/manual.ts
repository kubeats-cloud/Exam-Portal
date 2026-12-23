import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  countWords,
  isOk,
  reconcileMarks,
  resolveDoubleMarking,
  scoreFromRubric,
  validateDirectMark,
  validateRubric,
  type DoubleMarkingPolicy,
  type RecordedMark,
} from '@/lib/engine';
import {
  GradingSettings,
  type CriterionAward,
  type GradingArtifact,
  type GradingItemView,
  type GradingProgress,
  type GradingQueueRow,
  type GradingTaskStatus,
  type RecordMarkInput,
  type RecordMarkResult,
  type Rubric,
} from '@/lib/contracts';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * The grader's workflow (Pass 8 — docs/BUILD-SPEC.md §14 Pass 8).
 *
 * Division of labour, as everywhere:
 *   lib/engine   decides — what a rubric's awards are worth, whether two marks
 *                agree, how a disagreement resolves
 *   this module  moves rows and calls the engine
 *   Postgres     enforces — who may mark, who may reconcile, and that a mark is
 *                within the item's range
 *
 * Nothing here re-implements a rule the engine owns, and nothing here decides a
 * reach question the database has already answered.
 */

/** The grading settings in force for an exam version, with the defaults. */
export function gradingSettingsOf(raw: unknown): GradingSettings {
  const parsed = GradingSettings.safeParse(
    (raw as { grading?: unknown } | null | undefined)?.grading ?? {},
  );
  return parsed.success ? parsed.data : GradingSettings.parse({});
}

export function doubleMarkingOf(raw: unknown): DoubleMarkingPolicy {
  return resolveDoubleMarking(gradingSettingsOf(raw).doubleMarking);
}

/* ---------------------------------------------------------------------------
 * The queue
 * ------------------------------------------------------------------------- */

/**
 * The marking queue a grader may see.
 *
 * Read with the CALLER's client, so `grading_tasks_select` (which is
 * `app.can_grade_schedule()`) decides reach. The row shape carries no candidate
 * identity because the table has none — blind marking is not a filter applied
 * here, it is the absence of a column.
 */
export async function listGradingQueue(
  supabase: Client,
  params: {
    scheduleId?: string | undefined;
    status?: GradingTaskStatus | undefined;
    mine?: boolean | undefined;
    limit: number;
    graderId: string;
  },
): Promise<{ rows: GradingQueueRow[] } | Fail> {
  let builder = supabase
    .from('grading_tasks')
    .select(
      `attempt_item_id, schedule_id, position, max_marks, status, required_marks,
       marks_recorded, claimed_by, claimed_at, question_version_id,
       schedules!grading_tasks_schedule_id_fkey ( name ),
       exam_versions!grading_tasks_exam_version_id_fkey (
         exams!exam_versions_exam_id_fkey ( title )
       ),
       question_versions!grading_tasks_question_version_id_fkey ( type ),
       attempts!grading_tasks_attempt_id_fkey ( submitted_at )`,
    )
    // Unmarked work first. `resolved_at` is null until an item is graded.
    .order('resolved_at', { ascending: false, nullsFirst: true })
    .order('position')
    .limit(params.limit);

  if (params.scheduleId) builder = builder.eq('schedule_id', params.scheduleId);
  if (params.status) builder = builder.eq('status', params.status);

  const { data, error } = await builder;
  if (error) return { error: error.message, status: 400 };

  const rows = (data ?? []) as unknown as Array<{
    attempt_item_id: string;
    schedule_id: string;
    position: number;
    max_marks: number | string;
    status: GradingTaskStatus;
    required_marks: number;
    marks_recorded: number;
    claimed_by: string | null;
    claimed_at: string | null;
    schedules: { name: string } | null;
    exam_versions: { exams: { title: string } | null } | null;
    question_versions: { type: string } | null;
    attempts: { submitted_at: string | null } | null;
  }>;

  /**
   * "Have I marked this?" is a question about `grader_marks`, which RLS limits
   * to the caller's own rows — so one query over their own marks answers it for
   * the whole page without ever reading a peer's.
   */
  const itemIds = rows.map((row) => row.attempt_item_id);
  const mine = new Set<string>();

  if (itemIds.length > 0) {
    const { data: marks } = await supabase
      .from('grader_marks')
      .select('attempt_item_id')
      .in('attempt_item_id', itemIds);
    for (const mark of marks ?? []) mine.add(mark.attempt_item_id);
  }

  const mapped: GradingQueueRow[] = rows.map((row) => ({
    attemptItemId: row.attempt_item_id,
    scheduleId: row.schedule_id,
    scheduleName: row.schedules?.name ?? '',
    // Empty for a grader, who has no read on `exams`.
    examTitle: row.exam_versions?.exams?.title ?? '',
    questionType: (row.question_versions?.type ?? 'essay') as GradingQueueRow['questionType'],
    position: row.position,
    maxMarks: Number(row.max_marks),
    status: row.status,
    requiredMarks: row.required_marks,
    marksRecorded: row.marks_recorded,
    markedByMe: mine.has(row.attempt_item_id),
    claimedByMe: row.claimed_by === params.graderId,
    claimedAt: row.claimed_at,
    submittedAt: row.attempts?.submitted_at ?? null,
  }));

  // "Only what I have not marked" is the working view a second marker needs.
  return { rows: params.mine ? mapped.filter((row) => !row.markedByMe) : mapped };
}

/** One item, as a marker sees it. Everything confidential is decided in SQL. */
export async function loadGradingItem(
  supabase: Client,
  attemptItemId: string,
): Promise<{ item: GradingItemView } | Fail> {
  const { data, error } = await supabase.rpc('get_grading_item', {
    p_attempt_item_id: attemptItemId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }
  if (!data) return { error: 'That item is not in the grading queue', status: 404 };

  const raw = data as unknown as {
    attemptItemId: string;
    scheduleId: string;
    scheduleName: string;
    examTitle: string;
    questionType: string;
    position: number;
    maxMarks: number | string;
    status: GradingTaskStatus;
    requiredMarks: number;
    stemRich: string;
    payload: unknown;
    rubric: unknown;
    responseValue: unknown;
    candidateName: string | null;
    doubleMarking: unknown;
    artifacts: GradingArtifact[];
    marks: Array<{
      byMe: boolean;
      score: number | string | null;
      criteria: CriterionAward[] | null;
      feedback: string | null;
      isReconciliation: boolean;
      createdAt: string;
    }>;
  };

  /**
   * The rubric is validated on the way OUT, not trusted.
   *
   * It was authored by a person and stored as JSONB; a malformed one must give
   * the marker a plain scoring box rather than a broken form. The engine's
   * validator is the same one the authoring path ran.
   */
  let rubric: Rubric | null = null;
  if (raw.rubric !== null && raw.rubric !== undefined) {
    const checked = validateRubric(raw.rubric);
    if (isOk(checked)) rubric = checked.value as Rubric;
  }

  const response = raw.responseValue as { text?: string } | null;
  const text = typeof response?.text === 'string' ? response.text : null;

  return {
    item: {
      attemptItemId: raw.attemptItemId,
      scheduleId: raw.scheduleId,
      scheduleName: raw.scheduleName,
      examTitle: raw.examTitle,
      questionType: raw.questionType,
      position: raw.position,
      maxMarks: Number(raw.maxMarks),
      status: raw.status,
      stemRich: raw.stemRich,
      payload: raw.payload,
      rubric,
      responseText: text,
      // Counted by the ENGINE, so the marker's count, the candidate's count and
      // the stored trace are one implementation rather than three.
      wordCount: text === null ? null : countWords(text),
      artifacts: raw.artifacts ?? [],
      marks: (raw.marks ?? []).map((mark) => ({
        byMe: mark.byMe,
        score: mark.score === null ? 0 : Number(mark.score),
        criteria: mark.criteria,
        feedback: mark.feedback,
        isReconciliation: mark.isReconciliation,
        createdAt: mark.createdAt,
      })),
      requiredMarks: raw.requiredMarks,
      candidateName: raw.candidateName,
      doubleMarking: resolveDoubleMarking(
        (raw.doubleMarking ?? {}) as Record<string, unknown>,
      ) as GradingItemView['doubleMarking'],
    },
  };
}

/**
 * Advisory claim, so two markers do not duplicate work. Never a lock.
 *
 * Only `pending` becomes `in_review`, and only `in_review` goes back. A claim
 * must not move a `disputed` item: `record_grader_mark()` refuses to settle one
 * that no longer says so. Giving an item back touches the caller's own claim only.
 */
export async function claimGradingItem(
  supabase: Client,
  attemptItemId: string,
  graderId: string,
  release: boolean,
): Promise<{ claimed: boolean } | Fail> {
  if (release) {
    // The status first: once the claim is cleared, the filter no longer matches.
    const { error: statusError } = await supabase
      .from('grading_tasks')
      .update({ status: 'pending' })
      .eq('attempt_item_id', attemptItemId)
      .eq('claimed_by', graderId)
      .eq('status', 'in_review');
    if (statusError) return claimFailed(statusError);

    const { error: releaseError } = await supabase
      .from('grading_tasks')
      .update({ claimed_by: null, claimed_at: null })
      .eq('attempt_item_id', attemptItemId)
      .eq('claimed_by', graderId);
    if (releaseError) return claimFailed(releaseError);

    return { claimed: false };
  }

  const { data, error } = await supabase
    .from('grading_tasks')
    .update({ claimed_by: graderId, claimed_at: new Date().toISOString() })
    .eq('attempt_item_id', attemptItemId)
    .select('attempt_item_id');
  if (error) return claimFailed(error);
  // RLS filters out a schedule the caller may not mark, so no row means refused.
  if ((data ?? []).length === 0) {
    return { error: 'Your roles do not permit marking this exam', status: 403 };
  }

  const { error: statusError } = await supabase
    .from('grading_tasks')
    .update({ status: 'in_review' })
    .eq('attempt_item_id', attemptItemId)
    .eq('status', 'pending');
  if (statusError) return claimFailed(statusError);

  return { claimed: true };
}

function claimFailed(error: { code: string; message: string }): Fail {
  return { error: error.message, status: error.code === '42501' ? 403 : 400 };
}

/* ---------------------------------------------------------------------------
 * Recording a mark
 * ------------------------------------------------------------------------- */

/**
 * Records one grader's mark, and resolves the item if it now can be.
 *
 * The sequence is: turn the grader's input into a number (`lib/engine`), ask the
 * engine what the set of marks now means, write the mark and the outcome in one
 * RPC, and — if that completed the attempt — recompute the result.
 *
 * The recompute is the step that turns "auto + manual" into one result. It runs
 * the SAME `gradeAttemptById()` the submit path ran: the engine re-grades every
 * item from the stored responses and keys, now with the human marks supplied
 * alongside, and `apply_attempt_grade()` writes the result because nothing is
 * pending any more. There is no separate "combine" code path to disagree with
 * the first one.
 */
export async function recordMark(
  supabase: Client,
  params: {
    attemptItemId: string;
    graderId: string;
    input: RecordMarkInput;
    /** Recomputes the attempt's result when this mark completes it. */
    onAttemptComplete?: ((attemptId: string) => Promise<void>) | undefined;
  },
): Promise<{ result: RecordMarkResult } | Fail> {
  const loaded = await loadGradingItem(supabase, params.attemptItemId);
  if ('error' in loaded) return loaded;
  const item = loaded.item;

  if (item.status === 'graded' && !params.input.isReconciliation) {
    return { error: 'This item has already been marked and resolved', status: 409 };
  }

  // --- the grader's own mark, decided by the engine --------------------------
  let awarded: { score: number; criteria?: CriterionAward[] };

  if (params.input.criteria) {
    if (!item.rubric) {
      return {
        error: 'This question has no rubric, so a per-criterion mark cannot be recorded',
        status: 400,
      };
    }
    const scored = scoreFromRubric(item.rubric, params.input.criteria, item.maxMarks);
    if (!isOk(scored)) {
      return {
        error: 'This mark is not complete yet',
        status: 400,
        details: scored.errors.map((e) => ({ path: e.path, message: e.message })),
      };
    }
    awarded = scored.value;
  } else {
    const direct = validateDirectMark(params.input.score, item.maxMarks);
    if (!isOk(direct)) {
      return {
        error: direct.errors.map((e) => e.message).join('; '),
        status: 400,
        details: direct.errors,
      };
    }
    awarded = direct.value;
  }

  // --- what the set of marks now means --------------------------------------
  const existing: RecordedMark[] = item.marks
    .filter((mark) => !mark.byMe)
    .map((mark, index) => ({
      // A peer's identity is withheld from this caller, and reconciliation only
      // needs marks to be DISTINCT. A synthetic id per peer row is exactly that.
      graderId: `peer-${index}`,
      score: mark.score,
      isReconciliation: mark.isReconciliation,
    }));

  const marks: RecordedMark[] = [
    ...existing,
    {
      graderId: params.graderId,
      score: awarded.score,
      isReconciliation: params.input.isReconciliation,
    },
  ];

  const outcome = reconcileMarks({
    marks,
    policy: resolveDoubleMarking(item.doubleMarking),
    maxMarks: item.maxMarks,
  });

  const status: GradingTaskStatus =
    outcome.state === 'awaiting_marks'
      ? 'pending'
      : outcome.state === 'disagreement'
        ? 'disputed'
        : 'graded';

  const { data, error } = await supabase.rpc('record_grader_mark', {
    p_attempt_item_id: params.attemptItemId,
    p_score: awarded.score,
    ...(awarded.criteria ? { p_criteria: awarded.criteria as never } : {}),
    ...(params.input.feedback ? { p_feedback: params.input.feedback } : {}),
    p_is_reconciliation: params.input.isReconciliation,
    ...(outcome.score === null ? {} : { p_resolved_score: outcome.score }),
    p_task_status: status,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }

  const applied = (data ?? {}) as {
    attemptId?: string;
    marksRecorded?: number;
    itemsOutstanding?: number;
  };

  /**
   * The last mark on an attempt triggers the result.
   *
   * Enqueued or run by the caller rather than here, because recomputing a result
   * needs the SERVICE role (it reads answer keys) and this function runs as the
   * grader. The worker's `attempts_ready_for_result()` sweeper is the safety net
   * if that call never happens — an exam must not depend on a request
   * completing, which is the Pass 3 rule.
   */
  const complete = (applied.itemsOutstanding ?? 1) === 0;
  if (complete && params.onAttemptComplete && applied.attemptId) {
    await params.onAttemptComplete(applied.attemptId);
  }

  return {
    result: {
      attemptItemId: params.attemptItemId,
      status,
      score: outcome.score,
      marksRecorded: applied.marksRecorded ?? marks.length,
      outstanding: outcome.outstanding,
      spread: outcome.spread,
      attemptComplete: complete,
    },
  };
}

/** How much marking a schedule still has outstanding. */
export async function loadGradingProgress(
  supabase: Client,
  scheduleId: string,
): Promise<{ progress: GradingProgress } | Fail> {
  const { data, error } = await supabase.rpc('schedule_grading_progress', {
    p_schedule_id: scheduleId,
  });

  if (error) {
    return { error: error.message, status: error.code === '42501' ? 403 : 400 };
  }

  const raw = (data ?? {}) as Partial<GradingProgress>;
  return {
    progress: {
      scheduleId,
      pending: Number(raw.pending ?? 0),
      inReview: Number(raw.inReview ?? 0),
      disputed: Number(raw.disputed ?? 0),
      graded: Number(raw.graded ?? 0),
      attemptsAwaitingMarking: Number(raw.attemptsAwaitingMarking ?? 0),
    },
  };
}
