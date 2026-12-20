import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  acceptResponseWrite,
  acceptSectionWrite,
  autoSubmitAtMs,
  canStart,
  computeAllowanceSec,
  isOk,
  needsSectionState,
  integrityStateView,
  resolveHandler,
  resolveIntegrity,
  type AttemptStatus,
  type ComposedPaper,
  type SectionRuntime,
} from '@/lib/engine';
import {
  SaveResponseInput,
  type ArtifactView,
  type AttemptStateView,
  type CandidateQuestion,
  type IntegrityView,
} from '@/lib/contracts';
import { loadIntegrityState } from '@/lib/services/integrity';
import { loadProctoringState } from '@/lib/services/proctoring';
import { createServiceRoleClient } from '@/lib/db/service';
import type { Database } from '@/lib/db/types';
import { enqueueAutoSubmit, enqueueGrading } from '@/lib/queue';
import { cachePaper, dropCachedPaper, readCachedPaper } from './cache';
import { buildAttempt, loadScheduleContext } from './build';
import { armSectionLocks, loadSectionState } from './sections';

export * from './build';
export * from './cache';
export * from './sections';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * The exam-day hot path (docs/BUILD-SPEC.md §6).
 *
 * Division of labour, strictly:
 *   lib/engine   decides — the deadline, whether a start is allowed, whether a
 *                response write is accepted, what the paper is
 *   this module  moves rows and calls the engine
 *   Postgres     enforces — ownership, finalisation, seq monotonicity
 *
 * Nothing here re-implements a rule the engine owns.
 */

const ms = (iso: string | null): number => (iso ? new Date(iso).getTime() : Number.NaN);

/* ---------------------------------------------------------------------------
 * The candidate's questions
 * ------------------------------------------------------------------------- */

/**
 * The paper's questions, rendered for the candidate.
 *
 * A candidate cannot read `question_versions` — that is the Pass 1 guarantee —
 * so this goes through public.get_attempt_questions(), which checks ownership and
 * selects only the safe columns. The engine then applies the per-attempt option
 * permutation and strips anything key-shaped: `toCandidatePayload` is the same
 * function the composer uses, so there is one definition of "what a candidate may
 * see" in the system.
 */
export async function loadAttemptQuestions(
  supabase: Client,
  attemptId: string,
): Promise<{ questions: CandidateQuestion[] } | Fail> {
  const { data, error } = await supabase.rpc('get_attempt_questions', {
    p_attempt_id: attemptId,
  });

  if (error) {
    if (error.code === '42501') {
      return { error: 'This attempt has not been started yet', status: 409 };
    }
    return { error: error.message, status: error.code === 'P0002' ? 404 : 400 };
  }

  const rows = (data ?? []) as Array<{
    attempt_item_id: string;
    item_position: number;
    section_id: string | null;
    question_version_id: string;
    type: string;
    stem_rich: string;
    payload_jsonb: unknown;
    option_order: number[];
    max_marks: number;
    negative_marks: number;
    /** Pass 7: text, because a 63-bit seed does not survive JSON as a number. */
    attempt_seed: string | null;
    shuffle_presentation: boolean | null;
  }>;

  const questions: CandidateQuestion[] = [];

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
        // There is no answer key on this path: the column was never selected.
        answerKey: null,
        defaultMarks: Number(row.max_marks),
        negativeMarks: Number(row.negative_marks),
      } as never,
      {
        optionOrder: row.option_order.length > 0 ? row.option_order : undefined,
        /**
         * Pass 7. matching presents two columns and ordering one, and a stored
         * permutation per list would mean widening attempt_items for every new
         * type; those handlers instead derive their own sub-streams from the
         * attempt's seed, exactly as paper composition derives `draw:`,
         * `order:` and `options:`. Either way the paper is reconstructible from
         * the seed alone.
         */
        seed: row.attempt_seed ?? undefined,
        shuffle: row.shuffle_presentation ?? false,
      },
    );

    if (!isOk(view)) {
      return {
        error: `Could not render question ${row.item_position}: ${view.errors
          .map((e) => e.message)
          .join('; ')}`,
        status: 500,
      };
    }

    questions.push({
      attemptItemId: row.attempt_item_id,
      position: row.item_position,
      sectionId: row.section_id,
      type: view.value.type,
      stemRich: view.value.stemRich,
      payload: view.value.payload,
      maxMarks: Number(row.max_marks),
      negativeMarks: Number(row.negative_marks),
    });
  }

  return { questions };
}

/* ---------------------------------------------------------------------------
 * Reading state — what the runner loads, and reloads
 * ------------------------------------------------------------------------- */

/**
 * The whole of a candidate's attempt: paper, answers, flags, timer.
 *
 * Read as the candidate, so RLS is what limits it to their own attempt. One
 * call restores everything after a refresh, which is what §6 asks for.
 */
export async function loadAttemptState(
  supabase: Client,
  attemptId: string,
  sessionId?: string | null,
): Promise<{ state: AttemptStateView } | Fail> {
  const { data: attempt, error } = await supabase
    .from('attempts')
    .select(
      `id, schedule_id, status, started_at, deadline_at, submitted_at, submit_reason,
       duration_sec, grace_sec, time_multiplier, total_items, total_marks, paper_jsonb`,
    )
    .eq('id', attemptId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  // RLS hides another candidate's attempt, so absent means forbidden too.
  if (!attempt) return { error: 'Attempt not found', status: 404 };

  const { data: schedule } = await supabase
    .from('schedules')
    .select('id, name, opens_at, closes_at, timezone, late_start_limit_sec, status')
    .eq('id', attempt.schedule_id)
    .maybeSingle();

  const { data: items } = await supabase
    .from('attempt_items')
    .select('id, position, section_id, question_version_id, option_order, max_marks')
    .eq('attempt_id', attemptId)
    .order('position');

  const { data: responses } = await supabase
    .from('responses')
    .select('attempt_item_id, value_jsonb, seq, flagged, visited, updated_at')
    .eq('attempt_id', attemptId);

  // The paper is read from Redis first; the row is the fallback and the truth.
  const cached = await readCachedPaper(attemptId);
  const paper = cached ?? ((attempt.paper_jsonb as unknown as ComposedPaper | null) ?? null);

  // Question content only once the attempt has started — no peeking beforehand.
  let questions: CandidateQuestion[] = [];
  if (attempt.status !== 'PRECREATED') {
    const loaded = await loadAttemptQuestions(supabase, attemptId);
    if ('error' in loaded) return loaded;
    questions = loaded.questions;
  }

  /**
   * Pass 5. The runner is told its standing on first paint, so a candidate who
   * reloads sees the count the SERVER holds rather than starting again at zero.
   *
   * Loaded for a PRECREATED attempt too, deliberately: the ready screen states
   * the exam's integrity conditions BEFORE the candidate signs the declaration,
   * and it cannot do that without the policy. Agreeing to a rule you have not
   * been shown is not agreeing to anything, and "Warning 1 of 3" halfway
   * through a paper is a poor time to learn that switching tabs was counted.
   *
   * It is a read of the frozen exam version and a `count(*)` on an indexed
   * partial index — cheap enough to do on every load of the runner.
   */
  let integrity = null;
  const integrityState = await loadIntegrityState(supabase, attemptId, sessionId ?? null);
  if (!('error' in integrityState)) integrity = integrityState.view;

  /**
   * Pass 9. The proctoring policy, this candidate's standing in the identity
   * check, and the gate.
   *
   * Loaded for a PRECREATED attempt for the same reason the integrity policy is:
   * the consent screen must state what will be captured BEFORE anything is, and
   * the runner decides which screen to show from `proctoring.gate`. An
   * unproctored exam answers `active: false` after one indexed read, which is
   * what a cohort sitting plain MCQ pays for this feature.
   */
  let proctoring = null;
  const proctoringState = await loadProctoringState(supabase, attemptId);
  if (!('error' in proctoringState)) proctoring = proctoringState.view;

  /**
   * Pass 10. The exam's navigation and timing MODE and this attempt's section
   * state, on the same trip as everything else.
   *
   * Loaded for a PRECREATED attempt for the Pass 5/9 reason: the ready screen
   * states "this paper is answered in order" and "each section is timed
   * separately" BEFORE the declaration is signed, and it cannot do that without
   * the mode. An exam with neither reports the default mode and an empty section
   * list after one indexed read, which is what a cohort sitting plain MCQ pays
   * for this feature.
   */
  let sections = null;
  const sectionState = await loadSectionState(supabase, attemptId, attempt.grace_sec);
  if (!('error' in sectionState)) sections = sectionState.state.view;

  /**
   * Pass 8. The files attached to any artifact-answer item on this paper.
   *
   * One query for the whole attempt rather than one per item, and only when the
   * paper actually has such a question — a cohort sitting pure MCQ pays nothing.
   * RLS is the authorisation: `answer_artifacts_select_own` admits the
   * candidate's own, not-removed rows and nothing else.
   */
  const artifacts: Record<string, ArtifactView[]> = {};
  const artifactItems = questions.filter(
    (question) => question.type === 'file_upload' || question.type === 'photo_upload',
  );

  if (artifactItems.length > 0) {
    const { data: files } = await supabase
      .from('answer_artifacts')
      .select(
        'id, attempt_item_id, kind, mime, bytes, capture_method, scan_status, scan_detail, file_name, created_at, ord',
      )
      .eq('attempt_id', attemptId)
      .is('removed_at', null)
      .order('ord');

    for (const item of artifactItems) artifacts[item.attemptItemId] = [];

    for (const file of files ?? []) {
      const bucket = artifacts[file.attempt_item_id];
      if (!bucket) continue;
      bucket.push({
        id: file.id,
        attemptItemId: file.attempt_item_id,
        kind: file.kind as ArtifactView['kind'],
        mime: file.mime,
        bytes: Number(file.bytes),
        captureMethod: file.capture_method as ArtifactView['captureMethod'],
        scanStatus: file.scan_status as ArtifactView['scanStatus'],
        scanDetail: file.scan_detail,
        fileName: file.file_name,
        createdAt: file.created_at,
      });
    }
  }

  return {
    state: {
      attemptId: attempt.id,
      status: attempt.status as AttemptStatus,
      startedAt: attempt.started_at,
      deadlineAt: attempt.deadline_at,
      submittedAt: attempt.submitted_at,
      submitReason: attempt.submit_reason,
      serverNow: new Date().toISOString(),
      durationSec: attempt.duration_sec,
      graceSec: attempt.grace_sec,
      timeMultiplier: Number(attempt.time_multiplier),
      totalItems: attempt.total_items,
      totalMarks: Number(attempt.total_marks),
      schedule: schedule
        ? {
            id: schedule.id,
            name: schedule.name,
            opensAt: schedule.opens_at,
            closesAt: schedule.closes_at,
            timezone: schedule.timezone,
            lateStartLimitSec: schedule.late_start_limit_sec,
          }
        : null,
      paper,
      questions,
      items: (items ?? []).map((item) => ({
        id: item.id,
        position: item.position,
        sectionId: item.section_id,
        questionVersionId: item.question_version_id,
        optionOrder: item.option_order,
        maxMarks: Number(item.max_marks),
      })),
      responses: (responses ?? []).map((response) => ({
        attemptItemId: response.attempt_item_id,
        value: response.value_jsonb,
        seq: response.seq,
        flagged: response.flagged,
        visited: response.visited,
      })),
      integrity,
      proctoring,
      sections,
      artifacts,
    },
  };
}

/* ---------------------------------------------------------------------------
 * Start
 * ------------------------------------------------------------------------- */

export interface StartResult {
  attemptId: string;
  status: AttemptStatus;
  startedAt: string;
  deadlineAt: string;
  serverNow: string;
  resumed: boolean;
  paper: ComposedPaper | null;
  /** The rendered questions, so the runner needs no second round trip. */
  questions: AttemptStateView['questions'];
  items: AttemptStateView['items'];
  responses: AttemptStateView['responses'];
  /** Pass 5: the integrity policy and the server's count, on the same trip. */
  integrity: AttemptStateView['integrity'];
  /** Pass 9: the proctoring policy and the identity gate, likewise. */
  proctoring: AttemptStateView['proctoring'];
  /**
   * Pass 10: the mode and the section clocks, including the FIRST section's
   * deadline — `start_attempt()` opens it from the same `now()` the attempt
   * started at, so the runner can show the section timer on its first paint
   * rather than after a round trip.
   */
  sections: AttemptStateView['sections'];
}

/**
 * POST /attempts/:id/start.
 *
 * O(1): a single attempt row carries the duration, grace and multiplier resolved
 * at pre-create, so no composition and no joins happen here. The engine computes
 * the deadline; the RPC applies it and clamps it to the window.
 */
export async function startAttempt(
  supabase: Client,
  attemptId: string,
): Promise<{ result: StartResult } | Fail> {
  const { data: attempt, error } = await supabase
    .from('attempts')
    .select('id, schedule_id, status, duration_sec, grace_sec, time_multiplier, paper_jsonb')
    .eq('id', attemptId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!attempt) return { error: 'Attempt not found', status: 404 };

  const { data: schedule } = await supabase
    .from('schedules')
    .select('opens_at, closes_at, late_start_limit_sec, status')
    .eq('id', attempt.schedule_id)
    .maybeSingle();

  if (!schedule) return { error: 'Schedule not found', status: 404 };
  if (schedule.status === 'cancelled') {
    return { error: 'This exam session has been cancelled', status: 409 };
  }

  const nowMs = Date.now();

  // Only gate a FIRST start on the window; a resume must always get back in.
  if (attempt.status === 'PRECREATED') {
    const allowed = canStart(
      {
        opensAtMs: ms(schedule.opens_at),
        closesAtMs: ms(schedule.closes_at),
        lateStartLimitSec: schedule.late_start_limit_sec,
      },
      nowMs,
    );

    if (!allowed.allowed) {
      const message =
        allowed.reason === 'not_open_yet'
          ? 'This exam has not opened yet'
          : allowed.reason === 'window_closed'
            ? 'This exam has closed'
            : 'The late-start window for this exam has passed';
      return { error: message, status: 409 };
    }
  }

  /**
   * Pass 9. The identity gate, asked BEFORE the round trip.
   *
   * `start_attempt()` enforces it and answers with one generic sentence, which
   * is right for a client that skipped the screen. A candidate who simply has
   * not finished the check deserves to be told which part is outstanding, and
   * `lib/engine`'s `identityGate()` is what knows — so it is asked here, and
   * only on a FIRST start: a resume must always get back in (and by then the
   * check has long since been satisfied or waived).
   */
  if (attempt.status === 'PRECREATED') {
    const proctoring = await loadProctoringState(supabase, attemptId);
    if (!('error' in proctoring) && !proctoring.view.gate.allowed) {
      return {
        error: proctoring.view.gate.message ?? 'This exam requires an identity check first',
        status: 409,
        details: {
          gate: proctoring.view.gate.reason,
          missing: proctoring.view.gate.missing,
          alternativeApplies: proctoring.view.gate.alternativeApplies,
        },
      };
    }
  }

  // The ENGINE decides the allowance; the DATABASE turns it into both
  // timestamps from one clock reading. Sending an absolute deadline computed
  // here would be short by the round-trip time, costing the candidate seconds of
  // exam time — more of them the busier the server is.
  const allowance = computeAllowanceSec(attempt.duration_sec, Number(attempt.time_multiplier));
  if (!allowance.ok) {
    return { error: allowance.errors.map((e) => e.message).join('; '), status: 409 };
  }

  const { data, error: rpcError } = await supabase.rpc('start_attempt', {
    p_attempt_id: attemptId,
    p_allowance_sec: allowance.value,
  });

  if (rpcError) {
    return {
      error: rpcError.message,
      status: rpcError.code === 'P0002' ? 404 : rpcError.code === '42501' ? 409 : 400,
    };
  }

  const started = (data ?? {}) as {
    status?: string;
    startedAt?: string;
    deadlineAt?: string;
    serverNow?: string;
    resumed?: boolean;
  };

  const deadlineAt = started.deadlineAt ?? new Date(nowMs + allowance.value * 1000).toISOString();

  // Delayed auto-submit. Fail-soft: the worker's sweeper is the safety net, so a
  // Redis outage cannot stop a candidate starting their exam.
  if (!started.resumed) {
    const queued = await enqueueAutoSubmit(
      attemptId,
      autoSubmitAtMs(new Date(deadlineAt).getTime(), attempt.grace_sec),
    );
    if (!queued.enqueued) {
      console.warn(`[attempt.start] auto-submit not queued for ${attemptId}: ${queued.reason}`);
    }
  }

  const state = await loadAttemptState(supabase, attemptId);
  if ('error' in state) return state;

  /**
   * Pass 10. Arm the delayed lock job for whatever section clock has just
   * started.
   *
   * `start_attempt()` opens the first section from the same `now()` the attempt
   * started at — the server, not the browser, starts that clock — so by the time
   * this runs there is a deadline to arm against. Fail-soft like every other
   * queue call: the sweeper reads `due_sections()`, and the write gate refuses on
   * TIME rather than on the lock row, so a missed job costs a record rather than
   * the guarantee.
   */
  if (!started.resumed) {
    const sectionState = await loadSectionState(supabase, attemptId, attempt.grace_sec);
    if (!('error' in sectionState)) {
      await armSectionLocks(sectionState.state, attemptId);
    }
  }

  return {
    result: {
      attemptId,
      status: (started.status ?? 'IN_PROGRESS') as AttemptStatus,
      startedAt: started.startedAt ?? new Date(nowMs).toISOString(),
      deadlineAt,
      serverNow: started.serverNow ?? new Date().toISOString(),
      resumed: started.resumed ?? false,
      paper: (state.state.paper ?? null) as ComposedPaper | null,
      questions: state.state.questions,
      items: state.state.items,
      responses: state.state.responses,
      integrity: state.state.integrity,
      proctoring: state.state.proctoring,
      sections: state.state.sections,
    },
  };
}

/**
 * Lazy build for a candidate assigned after pre-create ran.
 *
 * §6 is explicit: never fail a start because pre-create did not run. The caller
 * has already confirmed, as the candidate, that they are assigned to the
 * schedule; this then builds the attempt with the service-role client, which is
 * the sanctioned bypass (see ./build.ts for why it is required).
 */
export async function ensureAttempt(
  supabase: Client,
  params: { scheduleId: string; userId: string },
): Promise<{ attemptId: string; created: boolean } | Fail> {
  // Confirm assignment AS THE CANDIDATE first: RLS only shows a schedule they
  // are assigned to, so a hit here is the authorisation.
  const { data: visible, error } = await supabase
    .from('schedules')
    .select('id, status')
    .eq('id', params.scheduleId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!visible) return { error: 'You are not assigned to this exam', status: 404 };
  if (visible.status === 'cancelled') {
    return { error: 'This exam session has been cancelled', status: 409 };
  }

  const service = createServiceRoleClient(
    'lazy attempt build: composing a paper requires reading the exam definition and writing attempts, neither of which a candidate may do',
  );

  const context = await loadScheduleContext(service, params.scheduleId);
  if ('error' in context) return context;

  const built = await buildAttempt(service, { context: context.context, userId: params.userId });
  if ('error' in built) return built;

  if (built.paper) await cachePaper(built.attempt.attemptId, built.paper);

  return { attemptId: built.attempt.attemptId, created: built.attempt.created };
}

/* ---------------------------------------------------------------------------
 * Save a response
 * ------------------------------------------------------------------------- */

export interface SaveResult {
  accepted: boolean;
  duplicate: boolean;
  stale: boolean;
  seq: number;
  serverNow: string;
}

/**
 * PUT /attempts/:id/responses/:itemId.
 *
 * Writes as the candidate, so RLS and the finalise trigger apply. The engine
 * decides whether the write is acceptable before the round trip, so a stale or
 * post-submit write gets a clear message instead of a constraint error.
 */
export async function saveResponse(
  supabase: Client,
  params: { attemptId: string; attemptItemId: string; input: unknown },
): Promise<{ result: SaveResult } | Fail> {
  const parsed = SaveResponseInput.safeParse(params.input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  const input = parsed.data;

  const { data: attempt, error } = await supabase
    .from('attempts')
    // `grace_sec` for Pass 10's section gate: a save that left the browser just
    // before a section deadline must still land, exactly as at the exam's.
    .select('id, status, paused_at, active_session_id, grace_sec')
    .eq('id', params.attemptId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!attempt) return { error: 'Attempt not found', status: 404 };

  const { data: item } = await supabase
    .from('attempt_items')
    .select('id, position, section_id')
    .eq('id', params.attemptItemId)
    .eq('attempt_id', params.attemptId)
    .maybeSingle();

  if (!item) return { error: 'That question is not part of this attempt', status: 404 };

  const { data: existing } = await supabase
    .from('responses')
    .select('seq')
    .eq('attempt_item_id', params.attemptItemId)
    .maybeSingle();

  /**
   * Pass 5 adds two more ways a write can be refused, both decided by the
   * engine and both enforced again in the database: an invigilator has stopped
   * the clock, and this tab has been superseded by a newer exam session. Asking
   * here as well as there is the §5 "defence in depth" rule — the service
   * answers with a message the runner can show, the database makes it true.
   */
  const sessionValid =
    attempt.active_session_id === null ||
    (input.sessionId != null && input.sessionId === attempt.active_session_id);

  const verdict = acceptResponseWrite({
    status: attempt.status as AttemptStatus,
    storedSeq: existing ? existing.seq : null,
    incomingSeq: input.seq,
    paused: attempt.paused_at !== null,
    sessionValid,
  });

  if (!verdict.ok) {
    const message = verdict.errors.map((e) => e.message).join('; ');
    const isFinalised =
      attempt.status === 'SUBMITTED' ||
      attempt.status === 'AUTO_SUBMITTED' ||
      attempt.status === 'VOIDED';

    // 409 for a stale replay (the client can drop it); 423 once the attempt can
    // no longer accept this write at all — finalised, paused, or written from a
    // superseded session — so the runner can tell "already saved" from "stop".
    const locked = isFinalised || attempt.paused_at !== null || !sessionValid;
    return { error: message, status: locked ? 423 : 409 };
  }

  /**
   * Pass 10. The SECTION gate: a locked or time-expired section.
   *
   * ONE indexed read, and it returns nothing at all for a paper with no section
   * state — which is every exam published before this pass. That matters: this
   * is the hottest path in the system, and the first draft asked
   * `get_attempt_sections()` here, adding an RPC round trip to every save of
   * every exam to answer a question most exams do not have.
   *
   * The LINEAR half of the rule is enforced in `save_response()` and nowhere
   * else on this path. Deciding it needs the exam's navigation mode — a frozen
   * settings blob no candidate may read — and the set of positions currently
   * holding an answer, which is a second round trip to produce the sentence the
   * database already returns verbatim. `acceptItemWrite()` in lib/engine is
   * where the whole rule is written down, and the SQL is its mirror.
   *
   * `Date.now()` is the SERVER's clock here: this code runs on the server, and
   * the engine still takes the instant as an argument.
   */
  if (item.section_id !== null) {
    const { data: sectionRows } = await supabase
      .from('attempt_sections')
      .select('section_id, ord, title, duration_sec, started_at, deadline_at, locked_at, lock_reason')
      .eq('attempt_id', params.attemptId);

    if (sectionRows && sectionRows.length > 0) {
      const runtimes: SectionRuntime[] = sectionRows
        .filter((row): row is typeof row & { section_id: string } => row.section_id !== null)
        .map((row) => ({
          sectionId: row.section_id,
          ord: row.ord,
          title: row.title,
          durationSec: row.duration_sec,
          startedAtMs: row.started_at === null ? null : new Date(row.started_at).getTime(),
          deadlineAtMs: row.deadline_at === null ? null : new Date(row.deadline_at).getTime(),
          lockedAtMs: row.locked_at === null ? null : new Date(row.locked_at).getTime(),
          lockReason: (row.lock_reason as SectionRuntime['lockReason']) ?? null,
          // Only this item's section matters here, so the position list can be
          // the one position being written.
          positions: row.section_id === item.section_id ? [item.position] : [],
        }));

      const sectionVerdict = acceptSectionWrite({
        position: item.position,
        sections: runtimes,
        graceSec: attempt.grace_sec,
        nowMs: Date.now(),
      });

      if (!sectionVerdict.ok) {
        // 423: "this write will never be accepted as sent" is what the outbox
        // needs to know, and it is what every other hard refusal returns.
        return { error: sectionVerdict.errors.map((e) => e.message).join('; '), status: 423 };
      }
    }
  }

  // Optional RPC args are omitted rather than passed as undefined
  // (exactOptionalPropertyTypes), which also lets the SQL defaults apply.
  const { data, error: rpcError } = await supabase.rpc('save_response', {
    p_attempt_item_id: params.attemptItemId,
    p_value: (input.value ?? null) as never,
    p_seq: input.seq,
    p_idempotency_key: input.idempotencyKey,
    p_visited: input.visited,
    ...(input.clientTs ? { p_client_ts: input.clientTs } : {}),
    ...(input.flagged === null || input.flagged === undefined ? {} : { p_flagged: input.flagged }),
    ...(input.sessionId ? { p_session_id: input.sessionId } : {}),
  });

  if (rpcError) {
    /**
     * The DATABASE's own sentence, not a replacement for it.
     *
     * `save_response()` distinguishes five refusals — submitted, being marked,
     * superseded session, paused, and (Pass 8) a file answer sent as a list of
     * ids — and each is written for a candidate to read. Pass 5's rule is that
     * refusal order and wording ARE the message; collapsing them all into "this
     * attempt was already submitted" discarded that, and told a candidate
     * something false in four cases out of five. (Found when Pass 8's new
     * refusal came back as "already submitted" on a live attempt.)
     *
     * 423 for all of them: every 42501 from this function means "this write
     * will never be accepted as sent", which is what the outbox needs to know.
     */
    if (rpcError.code === '42501') {
      return { error: rpcError.message, status: 423 };
    }
    return { error: rpcError.message, status: 400 };
  }

  const result = (data ?? {}) as {
    accepted?: boolean;
    duplicate?: boolean;
    stale?: boolean;
    seq?: number;
    serverNow?: string;
  };

  return {
    result: {
      accepted: result.accepted ?? false,
      duplicate: result.duplicate ?? false,
      stale: result.stale ?? false,
      seq: result.seq ?? input.seq,
      serverNow: result.serverNow ?? new Date().toISOString(),
    },
  };
}

/* ---------------------------------------------------------------------------
 * Heartbeat
 * ------------------------------------------------------------------------- */

export interface HeartbeatResult {
  attemptId: string;
  status: AttemptStatus;
  serverNow: string;
  deadlineAt: string | null;
  /** Seconds left, computed server-side so the client can cross-check itself. */
  remainingSec: number;
  /** Pass 5: an invigilator has stopped the clock. */
  paused: boolean;
  /** Pass 5: false once a newer exam session has claimed this attempt. */
  sessionValid: boolean;
  /** Pass 5: the server's warning count and the exam's allowance. */
  integrity: IntegrityView | null;
  /**
   * Pass 10: the section clocks and which of them are locked.
   *
   * This is how a section expiry reaches a candidate who is doing nothing — the
   * same channel through which an invigilator's extension reaches their clock.
   * A candidate sitting idle on a question whose section has just run out is
   * told by the next beat rather than by their next save being refused.
   *
   * Null for an exam with neither sectional navigation nor section timing.
   */
  sections: AttemptStateView['sections'];
}

/**
 * POST /attempts/:id/heartbeat — the client's clock re-sync (§6 step 3) and,
 * from Pass 5, the channel through which it "pulls invigilator changes".
 *
 * It now goes through `attempt_heartbeat()` rather than reading the row,
 * because it has to do three things a plain select cannot:
 *
 *   * return the deadline AFTER a pause, resume or extension has moved it —
 *     that is how an extension reaches the candidate's clock without a reload;
 *   * tell a superseded tab that it is no longer the live session;
 *   * record PRESENCE, so the invigilator's board can show who has dropped off
 *     the network. That write is the one reason this is no longer a pure read:
 *     one indexed single-row UPDATE per candidate per 30s is about 20 writes a
 *     second for a 600-seat exam, which is what being able to see a candidate
 *     disappear costs.
 */
export async function heartbeat(
  supabase: Client,
  attemptId: string,
  sessionId?: string | null,
): Promise<{ result: HeartbeatResult } | Fail> {
  const { data, error } = await supabase.rpc('attempt_heartbeat', {
    p_attempt_id: attemptId,
    ...(sessionId ? { p_session_id: sessionId } : {}),
  });

  if (error) {
    if (error.code === 'P0002') return { error: 'Attempt not found', status: 404 };
    if (error.code === '42501') return { error: error.message, status: 403 };
    return { error: error.message, status: 400 };
  }

  const row = (data ?? {}) as {
    status?: string;
    deadlineAt?: string | null;
    paused?: boolean;
    sessionValid?: boolean;
    serverNow?: string;
    countedEvents?: number;
    integrityTier?: string;
    integrity?: unknown;
  };

  const nowMs = row.serverNow ? Date.parse(row.serverNow) : Date.now();
  const deadlineMs = ms(row.deadlineAt ?? null);
  const resolved = resolveIntegrity(row.integrityTier, row.integrity);

  /**
   * Pass 10. One extra indexed read per beat, and only on an exam that has
   * section state.
   *
   * `get_attempt_sections()` also LOCKS anything whose clock has run out, so a
   * heartbeat is a moment the server notices an expiry — which matters for a
   * candidate whose browser is the only thing still running and whose delayed
   * job was lost with a Redis restart. For a 600-seat sitting at one beat per
   * 30s that is ~20 reads a second, which is the price of a section locking
   * visibly rather than at the next save.
   */
  let sections: AttemptStateView['sections'] = null;
  const sectionState = await loadSectionState(supabase, attemptId);
  if (!('error' in sectionState) && needsSectionState(sectionState.state.mode)) {
    sections = sectionState.state.view;
  }

  return {
    result: {
      attemptId,
      status: (row.status ?? 'IN_PROGRESS') as AttemptStatus,
      serverNow: row.serverNow ?? new Date(nowMs).toISOString(),
      deadlineAt: row.deadlineAt ?? null,
      // A paused candidate's clock does not run down while they wait.
      remainingSec: Number.isFinite(deadlineMs)
        ? Math.max(0, Math.floor((deadlineMs - nowMs) / 1000))
        : 0,
      paused: row.paused ?? false,
      sessionValid: row.sessionValid ?? true,
      integrity: {
        ...integrityStateView(resolved, row.countedEvents ?? 0),
        sessionValid: row.sessionValid ?? true,
        paused: row.paused ?? false,
      },
      sections,
    },
  };
}

/* ---------------------------------------------------------------------------
 * Submit
 * ------------------------------------------------------------------------- */

export interface SubmitResult {
  attemptId: string;
  status: AttemptStatus;
  submittedAt: string;
  submitReason: string;
  answered: number;
  alreadyFinal: boolean;
  /** Shown on the receipt; short, readable, unambiguous. */
  reference: string;
}

/** The candidate-facing reference id on the receipt. */
export function attemptReference(attemptId: string): string {
  return attemptId.replace(/-/g, '').slice(0, 12).toUpperCase();
}

/**
 * POST /attempts/:id/submit.
 *
 * finalize_attempt() does the whole transition in one transaction and is
 * idempotent, so a double-tap, a retry, or a race with the auto-submit job all
 * end with one finalised attempt and one receipt.
 */
export async function submitAttempt(
  supabase: Client,
  attemptId: string,
): Promise<{ result: SubmitResult } | Fail> {
  const { data, error } = await supabase.rpc('finalize_attempt', {
    p_attempt_id: attemptId,
    p_reason: 'user',
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 409 : 400,
    };
  }

  const result = (data ?? {}) as {
    status?: string;
    submittedAt?: string;
    submitReason?: string;
    answered?: number;
    alreadyFinal?: boolean;
  };

  // Grading is Pass 4; submit only puts the job on the queue.
  const queued = await enqueueGrading(attemptId);
  if (!queued.enqueued) {
    console.warn(`[attempt.submit] grading not queued for ${attemptId}: ${queued.reason}`);
  }

  await dropCachedPaper(attemptId);

  return {
    result: {
      attemptId,
      status: (result.status ?? 'SUBMITTED') as AttemptStatus,
      submittedAt: result.submittedAt ?? new Date().toISOString(),
      submitReason: result.submitReason ?? 'user',
      answered: result.answered ?? 0,
      alreadyFinal: result.alreadyFinal ?? false,
      reference: attemptReference(attemptId),
    },
  };
}

/**
 * Auto-submit, called by the worker as service_role.
 *
 * Idempotent by construction: finalize_attempt() reports an already-finalised
 * attempt as a successful no-op, which is exactly what must happen when the
 * delayed job fires after the candidate has already pressed submit.
 */
export async function autoSubmitAttempt(
  service: Client,
  attemptId: string,
): Promise<{ status: AttemptStatus; alreadyFinal: boolean; deferred?: string } | Fail> {
  const { data, error } = await service.rpc('finalize_attempt', {
    p_attempt_id: attemptId,
    p_reason: 'timeout',
  });

  if (error) {
    return { error: error.message, status: error.code === 'P0002' ? 404 : 400 };
  }

  const result = (data ?? {}) as {
    status?: string;
    alreadyFinal?: boolean;
    deferred?: boolean;
    deferredBecause?: string;
  };

  /**
   * DEFERRED (Pass 5): the attempt is paused, or its deadline has moved out
   * since this job was armed.
   *
   * Nothing was finalised, so nothing is graded and the paper stays cached.
   * This is a successful no-op rather than an error on purpose — the invigilator
   * action that moved the deadline re-arms the job, and the sweeper skips paused
   * and undue attempts, so the finalisation will happen at the real time. Making
   * it an error would retry ten times, fail loudly, and say nothing true.
   */
  if (result.deferred) {
    return {
      status: (result.status ?? 'IN_PROGRESS') as AttemptStatus,
      alreadyFinal: false,
      deferred: result.deferredBecause ?? 'not_due',
    };
  }

  if (!result.alreadyFinal) {
    const queued = await enqueueGrading(attemptId);
    if (!queued.enqueued) {
      console.warn(`[attempt.autosubmit] grading not queued for ${attemptId}: ${queued.reason}`);
    }
  }

  await dropCachedPaper(attemptId);

  return {
    status: (result.status ?? 'AUTO_SUBMITTED') as AttemptStatus,
    alreadyFinal: result.alreadyFinal ?? false,
  };
}
