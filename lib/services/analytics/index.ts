import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  flagItems,
  itemDifficulty,
  scoreDistribution,
  type ItemDifficulty,
  type ItemTally,
  type ScoreDistribution,
} from '@/lib/engine';
import { AnalyticsQuery } from '@/lib/contracts';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Staff analytics (docs/BUILD-SPEC.md §11: "generated async, cached,
 * paginated").
 *
 * All three words are load-bearing:
 *
 *   **async** — nothing here is called from a request handler. The worker
 *     computes; the API reads the cache and, if it is cold, asks for a
 *     computation and answers "pending". A 600-candidate, 200-question paper is
 *     120,000 grade rows, and an examiner refreshing a dashboard must never be
 *     able to start that work inside an HTTP request.
 *   **cached** — results go into `schedule_analytics`, keyed by schedule and
 *     kind.
 *   **paginated** — item difficulty is returned a page at a time. The cached
 *     payload holds the whole report; the API slices it.
 *
 * The maths itself is in lib/engine, pure and unit-tested. This module reads
 * rows and stores payloads.
 */

/** PostgREST silently caps a response at `api.max_rows`; everything pages. */
const PAGE_SIZE = 1000;

export interface ScheduleAnalyticsPayload {
  scoreDistribution: ScoreDistribution;
  itemDifficulty: ItemDifficulty[];
  flags: Array<{ questionVersionId: string; reason: string }>;
  computedAt: string;
  sampleSize: number;
}

/**
 * Computes both reports for one schedule.
 *
 * Reads with the service client, deliberately: analytics span every candidate's
 * result and every item's grade, which no single signed-in user may read. The
 * bypass is confined to counting — nothing is written to a candidate-visible
 * table, and the only output is an aggregate.
 */
export async function computeScheduleAnalytics(
  service: Client,
  scheduleId: string,
): Promise<{ payload: ScheduleAnalyticsPayload } | Fail> {
  const { data: schedule, error: scheduleError } = await service
    .from('schedules')
    .select('id, org_id, exam_version_id')
    .eq('id', scheduleId)
    .maybeSingle();

  if (scheduleError) return { error: scheduleError.message, status: 400 };
  if (!schedule) return { error: 'Schedule not found', status: 404 };

  /* --- totals ------------------------------------------------------------ */
  const totals: number[] = [];
  let maxTotal = 0;

  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await service
      .from('results')
      .select('attempt_id, total, max_total')
      .eq('schedule_id', scheduleId)
      .order('attempt_id')
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) return { error: error.message, status: 400 };

    for (const row of data ?? []) {
      totals.push(Number(row.total));
      // Papers are drawn per candidate, so "out of" can differ by a mark or two.
      // The highest is the honest denominator for a distribution axis.
      maxTotal = Math.max(maxTotal, Number(row.max_total));
    }

    if (!data || data.length < PAGE_SIZE) break;
  }

  /* --- per-item tallies --------------------------------------------------- */
  const attemptIds: string[] = [];
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await service
      .from('results')
      .select('attempt_id')
      .eq('schedule_id', scheduleId)
      .order('attempt_id')
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) return { error: error.message, status: 400 };
    for (const row of data ?? []) attemptIds.push(row.attempt_id);
    if (!data || data.length < PAGE_SIZE) break;
  }

  const tallies = new Map<string, ItemTally>();

  // Chunked by attempt so the `in` list stays a sane size on a 600-seat batch.
  const CHUNK = 100;
  for (let index = 0; index < attemptIds.length; index += CHUNK) {
    const chunk = attemptIds.slice(index, index + CHUNK);

    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await service
        .from('grades')
        .select(
          `attempt_item_id, score, max_marks, rubric_jsonb,
           attempt_items!grades_attempt_item_id_fkey (
             position, section_id, question_version_id
           )`,
        )
        .in('attempt_id', chunk)
        .order('attempt_item_id')
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) return { error: error.message, status: 400 };

      for (const row of data ?? []) {
        const item = row.attempt_items as unknown as {
          position: number;
          section_id: string | null;
          question_version_id: string;
        } | null;
        if (!item) continue;

        const rubric = (row.rubric_jsonb ?? {}) as {
          answered?: boolean;
          correct?: boolean;
          type?: string;
        };

        const existing = tallies.get(item.question_version_id) ?? {
          questionVersionId: item.question_version_id,
          position: item.position,
          sectionId: item.section_id,
          sectionTitle: null,
          type: rubric.type ?? 'unknown',
          seen: 0,
          correct: 0,
          answered: 0,
          scoreSum: 0,
          maxMarks: Number(row.max_marks),
        };

        existing.seen += 1;
        if (rubric.correct) existing.correct += 1;
        if (rubric.answered) existing.answered += 1;
        existing.scoreSum += Number(row.score);
        // Earliest position wins, so a shuffled paper still reports a stable one.
        existing.position = Math.min(existing.position, item.position);

        tallies.set(item.question_version_id, existing);
      }

      if (!data || data.length < PAGE_SIZE) break;
    }
  }

  /* --- section titles, for a readable report ------------------------------ */
  const { data: sections } = await service
    .from('sections')
    .select('id, title')
    .eq('exam_version_id', schedule.exam_version_id);

  const titles = new Map((sections ?? []).map((section) => [section.id, section.title]));
  for (const tally of tallies.values()) {
    tally.sectionTitle = tally.sectionId ? (titles.get(tally.sectionId) ?? null) : null;
  }

  const difficulty = itemDifficulty([...tallies.values()]);

  return {
    payload: {
      scoreDistribution: scoreDistribution(totals, maxTotal),
      itemDifficulty: difficulty,
      flags: flagItems(difficulty),
      computedAt: new Date().toISOString(),
      sampleSize: totals.length,
    },
  };
}

/** Computes and caches both reports. Called by the worker, never by a request. */
export async function refreshScheduleAnalytics(
  service: Client,
  scheduleId: string,
): Promise<{ sampleSize: number; items: number } | Fail> {
  const computed = await computeScheduleAnalytics(service, scheduleId);

  if ('error' in computed) {
    for (const kind of ['score_distribution', 'item_difficulty'] as const) {
      await service.rpc('upsert_schedule_analytics', {
        p_schedule_id: scheduleId,
        p_kind: kind,
        p_status: 'failed',
        p_error: computed.error.slice(0, 500),
      });
    }
    return computed;
  }

  const payload = computed.payload;

  const writes = await Promise.all([
    service.rpc('upsert_schedule_analytics', {
      p_schedule_id: scheduleId,
      p_kind: 'score_distribution',
      p_status: 'ready',
      p_payload: {
        distribution: payload.scoreDistribution,
        computedAt: payload.computedAt,
      } as never,
      p_sample_size: payload.sampleSize,
    }),
    service.rpc('upsert_schedule_analytics', {
      p_schedule_id: scheduleId,
      p_kind: 'item_difficulty',
      p_status: 'ready',
      p_payload: {
        items: payload.itemDifficulty,
        flags: payload.flags,
        computedAt: payload.computedAt,
      } as never,
      p_sample_size: payload.sampleSize,
    }),
  ]);

  const failed = writes.find((write) => write.error);
  if (failed?.error) return { error: failed.error.message, status: 400 };

  return { sampleSize: payload.sampleSize, items: payload.itemDifficulty.length };
}

/* ---------------------------------------------------------------------------
 * The read side — cache only, never a computation
 * ------------------------------------------------------------------------- */

export interface AnalyticsResponse {
  scheduleId: string;
  status: 'ready' | 'pending' | 'failed' | 'none';
  computedAt: string | null;
  sampleSize: number;
  distribution: ScoreDistribution | null;
  items: ItemDifficulty[];
  flags: Array<{ questionVersionId: string; reason: string }>;
  page: { limit: number; offset: number; total: number };
  error: string | null;
}

/**
 * Reads the cached reports for a schedule.
 *
 * If nothing is cached, this asks for a computation and returns `pending`. It
 * never computes: an examiner holding down F5 must not be able to put a
 * 120,000-row aggregation on the request path.
 */
export async function readScheduleAnalytics(
  supabase: Client,
  scheduleId: string,
  query: unknown,
): Promise<{ response: AnalyticsResponse; requested: boolean } | Fail> {
  const parsed = AnalyticsQuery.safeParse(query ?? {});
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  const { kind, limit, offset } = parsed.data;

  // Read as the signed-in user: `schedule_analytics_select_staff` is the gate.
  const { data: rows, error } = await supabase
    .from('schedule_analytics')
    .select('kind, status, payload_jsonb, sample_size, error, computed_at')
    .eq('schedule_id', scheduleId);

  if (error) return { error: error.message, status: 400 };

  const byKind = new Map((rows ?? []).map((row) => [row.kind, row]));
  const distributionRow = byKind.get('score_distribution');
  const difficultyRow = byKind.get('item_difficulty');

  const statuses = [distributionRow?.status, difficultyRow?.status].filter(Boolean);
  const status: AnalyticsResponse['status'] =
    statuses.length === 0
      ? 'none'
      : statuses.every((s) => s === 'ready')
        ? 'ready'
        : statuses.some((s) => s === 'failed')
          ? 'failed'
          : 'pending';

  const distributionPayload = (distributionRow?.payload_jsonb ?? null) as {
    distribution?: ScoreDistribution;
  } | null;
  const difficultyPayload = (difficultyRow?.payload_jsonb ?? null) as {
    items?: ItemDifficulty[];
    flags?: Array<{ questionVersionId: string; reason: string }>;
  } | null;

  const allItems = difficultyPayload?.items ?? [];

  // A cold or failed cache is a reason to ASK for a computation, not to do one.
  let requested = false;
  if (status === 'none' || status === 'failed') {
    const { error: requestError } = await supabase.rpc('request_schedule_analytics', {
      p_schedule_id: scheduleId,
    });
    if (requestError) {
      if (requestError.code === '42501') {
        return { error: 'Your roles do not permit analytics for this exam', status: 403 };
      }
      if (requestError.code === 'P0002') return { error: 'Schedule not found', status: 404 };
    } else {
      requested = true;
    }
  }

  return {
    requested,
    response: {
      scheduleId,
      status: requested && status === 'none' ? 'pending' : status,
      computedAt: distributionRow?.computed_at ?? difficultyRow?.computed_at ?? null,
      sampleSize: distributionRow?.sample_size ?? difficultyRow?.sample_size ?? 0,
      distribution:
        kind === 'item_difficulty' ? null : (distributionPayload?.distribution ?? null),
      items: kind === 'score_distribution' ? [] : allItems.slice(offset, offset + limit),
      flags: kind === 'score_distribution' ? [] : (difficultyPayload?.flags ?? []),
      page: { limit, offset, total: allItems.length },
      error: distributionRow?.error ?? difficultyRow?.error ?? null,
    },
  };
}
