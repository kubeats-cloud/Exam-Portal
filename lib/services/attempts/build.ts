import 'server-only';

import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  composePaper,
  needsSectionState,
  resolveExamMode,
  type ComposedPaper,
} from '@/lib/engine';
import type { Database } from '@/lib/db/types';
import { loadBlueprint } from '@/lib/services/exams';

type Client = SupabaseClient<Database>;

/**
 * Attempt construction — the T−30min pre-create path and the lazy fallback at
 * start share this code exactly (docs/BUILD-SPEC.md §6 step 1).
 *
 * ## Why this runs with the service-role client
 *
 * Building a paper means reading `exam_versions`, `sections`, `section_rules` and
 * the question bank — none of which a candidate may read, by design — and then
 * writing `attempts` and `attempt_items`, which no candidate may write at all.
 * This is the system acting on behalf of the exam, not on behalf of a user, so it
 * is one of the deliberate RLS bypasses the spec sanctions (§5).
 *
 * The bypass is kept narrow: the caller must already have established that the
 * candidate is assigned to the schedule, and nothing here reads or writes
 * anything outside the attempt being built.
 */

/** A 63-bit positive seed, stored on the attempt and fed to the pure draw. */
export function newSeed(): bigint {
  const bytes = randomBytes(8);
  // Clear the top bit so the value always fits a signed bigint column.
  bytes[0] = (bytes[0] ?? 0) & 0x7f;
  return bytes.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
}

export interface ScheduleContext {
  scheduleId: string;
  examVersionId: string;
  examId: string;
  orgId: string;
  opensAt: string;
  closesAt: string;
  lateStartLimitSec: number;
  durationSec: number;
  graceSec: number;
  status: string;
}

/**
 * Everything the delivery path needs about a schedule, resolved once.
 *
 * `durationSec` is flattened here: for section-timed exams it is the sum of the
 * section clocks, so the attempt row carries a single number and the start
 * endpoint stays a one-row read.
 */
export async function loadScheduleContext(
  service: Client,
  scheduleId: string,
): Promise<{ context: ScheduleContext } | { error: string; status: number }> {
  const { data: schedule, error } = await service
    .from('schedules')
    .select('id, exam_version_id, org_id, opens_at, closes_at, late_start_limit_sec, status')
    .eq('id', scheduleId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!schedule) return { error: 'Schedule not found', status: 404 };

  const { data: version, error: versionError } = await service
    .from('exam_versions')
    .select('id, exam_id, settings_jsonb, published_at')
    .eq('id', schedule.exam_version_id)
    .maybeSingle();

  if (versionError) return { error: versionError.message, status: 400 };
  if (!version) return { error: 'Exam version not found', status: 404 };
  if (!version.published_at) {
    return { error: 'That exam version is not published', status: 409 };
  }

  const settings = version.settings_jsonb as
    | { timing?: { totalDurationSec?: number | null; mode?: string; graceSec?: number } }
    | null;

  let durationSec = settings?.timing?.totalDurationSec ?? null;

  if (settings?.timing?.mode === 'section' || durationSec === null) {
    const { data: sections } = await service
      .from('sections')
      .select('duration_sec')
      .eq('exam_version_id', schedule.exam_version_id);

    const summed = (sections ?? []).reduce((sum, s) => sum + (s.duration_sec ?? 0), 0);
    if (summed > 0) durationSec = summed;
  }

  if (durationSec === null || durationSec <= 0) {
    return {
      error: 'This exam has no duration configured, so an attempt cannot be timed',
      status: 409,
    };
  }

  return {
    context: {
      scheduleId: schedule.id,
      examVersionId: schedule.exam_version_id,
      examId: version.exam_id,
      orgId: schedule.org_id,
      opensAt: schedule.opens_at,
      closesAt: schedule.closes_at,
      lateStartLimitSec: schedule.late_start_limit_sec,
      durationSec,
      graceSec: settings?.timing?.graceSec ?? 60,
      status: schedule.status,
    },
  };
}

/** The candidate's accommodation multiplier for this exam, defaulting to 1.00. */
export async function resolveMultiplier(
  service: Client,
  examId: string,
  userId: string,
): Promise<number> {
  const { data } = await service
    .from('accommodations')
    .select('time_multiplier')
    .eq('exam_id', examId)
    .eq('user_id', userId)
    .maybeSingle();

  const multiplier = data ? Number(data.time_multiplier) : 1;
  return Number.isFinite(multiplier) && multiplier >= 1 ? multiplier : 1;
}

export interface BuiltAttempt {
  attemptId: string;
  status: string;
  created: boolean;
  totalItems: number;
  totalMarks: number;
}

/**
 * Creates one attempt with its paper, or returns the existing one.
 *
 * Idempotent on `(schedule_id, user_id)`: the unique constraint is the authority,
 * so a pre-create racing a lazy build cannot produce two attempts. The paper
 * itself is composed by lib/engine from the attempt's seed — the only randomness
 * in the system — and answer keys are structurally absent from the result.
 */
export async function buildAttempt(
  service: Client,
  params: {
    context: ScheduleContext;
    userId: string;
    /** Supplied by the caller so a whole batch shares one blueprint read. */
    blueprint?: Awaited<ReturnType<typeof loadBlueprint>>;
  },
): Promise<{ attempt: BuiltAttempt; paper: ComposedPaper | null } | { error: string; status: number }> {
  const { context, userId } = params;

  const existing = await service
    .from('attempts')
    .select('id, status, total_items, total_marks, paper_jsonb')
    .eq('schedule_id', context.scheduleId)
    .eq('user_id', userId)
    .maybeSingle();

  if (existing.error) return { error: existing.error.message, status: 400 };

  if (existing.data) {
    return {
      attempt: {
        attemptId: existing.data.id,
        status: existing.data.status,
        created: false,
        totalItems: existing.data.total_items,
        totalMarks: Number(existing.data.total_marks),
      },
      paper: (existing.data.paper_jsonb as unknown as ComposedPaper | null) ?? null,
    };
  }

  const loaded = params.blueprint ?? (await loadBlueprint(service, context.examVersionId));
  if ('error' in loaded) return loaded;

  const seed = newSeed();
  const composed = composePaper(loaded.blueprint, seed);
  if (!composed.ok) {
    return {
      error: `Could not compose a paper: ${composed.errors.map((e) => e.message).join('; ')}`,
      status: 422,
    };
  }
  const paper = composed.value;

  const multiplier = await resolveMultiplier(service, context.examId, userId);

  const { data: attempt, error: insertError } = await service
    .from('attempts')
    .insert({
      schedule_id: context.scheduleId,
      user_id: userId,
      exam_version_id: context.examVersionId,
      org_id: context.orgId,
      status: 'PRECREATED',
      // bigint column: sent as a string so no precision is lost crossing JSON.
      seed: seed.toString() as never,
      paper_jsonb: paper as never,
      duration_sec: context.durationSec,
      grace_sec: context.graceSec,
      time_multiplier: multiplier,
      total_items: paper.totalItems,
      total_marks: paper.totalMarks,
    })
    .select('id, status, total_items, total_marks')
    .single();

  if (insertError) {
    // 23505 = the unique (schedule_id, user_id) constraint: another worker or a
    // concurrent lazy build got there first. Return theirs; do not create a second.
    if (insertError.code === '23505') {
      const { data: raced } = await service
        .from('attempts')
        .select('id, status, total_items, total_marks, paper_jsonb')
        .eq('schedule_id', context.scheduleId)
        .eq('user_id', userId)
        .maybeSingle();

      if (raced) {
        return {
          attempt: {
            attemptId: raced.id,
            status: raced.status,
            created: false,
            totalItems: raced.total_items,
            totalMarks: Number(raced.total_marks),
          },
          paper: (raced.paper_jsonb as unknown as ComposedPaper | null) ?? null,
        };
      }
    }
    return { error: insertError.message, status: 400 };
  }

  const items = paper.sections.flatMap((section) =>
    section.items.map((item) => ({
      attempt_id: attempt.id,
      position: item.position,
      section_id: section.sectionId,
      question_version_id: item.questionVersionId,
      option_order: item.optionOrder,
      max_marks: item.maxMarks,
      rule_id: item.ruleId,
    })),
  );

  if (items.length > 0) {
    const { error: itemsError } = await service.from('attempt_items').insert(items);
    if (itemsError) {
      return { error: `Attempt created but its items failed: ${itemsError.message}`, status: 400 };
    }
  }

  /**
   * Pass 10. The section rows, for a mode that has section state.
   *
   * Written at PRE-CREATE so the start path stays a read: `start_attempt()`
   * opens the first section and must not also be discovering what the sections
   * are. `app.ensure_attempt_sections()` rebuilds them if this never ran — the
   * §6 rule that nothing fails a start because pre-create did not happen — so
   * this is the fast path rather than the only one.
   *
   * The title and duration are SNAPSHOTTED. A candidate cannot read `sections`,
   * and a sitting's record of how it ran must survive the exam version being
   * deleted years later.
   */
  const mode = paper.mode ?? resolveExamMode(loaded.blueprint.settings);

  if (needsSectionState(mode)) {
    const sectionRows = paper.sections.map((section) => ({
      attempt_id: attempt.id,
      section_id: section.sectionId,
      ord: section.ord,
      title: section.title,
      duration_sec: mode.timing === 'section' ? section.durationSec : null,
    }));

    if (sectionRows.length > 0) {
      const { error: sectionsError } = await service
        .from('attempt_sections')
        .insert(sectionRows);

      /**
       * A failure here is logged, not returned.
       *
       * The attempt and its items are already committed and the candidate can
       * sit the paper; `ensure_attempt_sections()` will materialise these on the
       * first start, enter or read. Failing the build would turn a recoverable
       * gap into no paper at all.
       */
      if (sectionsError) {
        console.warn(
          `[attempt.build] section state not written for ${attempt.id}: ${sectionsError.message}`,
        );
      }
    }
  }

  return {
    attempt: {
      attemptId: attempt.id,
      status: attempt.status,
      created: true,
      totalItems: attempt.total_items,
      totalMarks: Number(attempt.total_marks),
    },
    paper,
  };
}
