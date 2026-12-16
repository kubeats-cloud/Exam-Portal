import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { PoolFilterInput, type PoolFilterInput as PoolFilter } from '@/lib/contracts';
import type { PoolCandidate } from '@/lib/engine';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;

/**
 * Resolves a draw rule's `pool_filter_jsonb` into the candidate set.
 *
 * This is the ONLY thing the database does for a draw: it fetches the candidates.
 * Which of them a given candidate receives, and in what order, is decided purely
 * in lib/engine/draw from the attempt seed (docs/BUILD-SPEC.md §13).
 *
 * Reads run as the caller, so RLS decides which questions are visible — a pool
 * can never reach beyond the banks the author may read.
 */
export async function resolvePool(
  supabase: Client,
  filter: unknown,
): Promise<{ pool: PoolCandidate[] } | { error: string }> {
  const parsed = PoolFilterInput.safeParse(filter);
  if (!parsed.success) {
    return { error: `Invalid pool filter: ${parsed.error.issues.map((i) => i.message).join('; ')}` };
  }
  const f = parsed.data;

  // Only published questions are drawable: a draft is still being written.
  let builder = supabase
    .from('questions')
    .select(
      `id, current_version_id, tags, difficulty,
       question_versions!question_versions_question_id_fkey (
         id, type, payload_jsonb, default_marks
       )`,
    )
    .eq('bank_id', f.bankId)
    .eq('status', 'published')
    .not('current_version_id', 'is', null);

  if (f.tags.length > 0) {
    // `all` → contains every tag; `any` → overlaps the list.
    builder = f.tagsMode === 'all' ? builder.contains('tags', f.tags) : builder.overlaps('tags', f.tags);
  }
  if (f.difficultyMin !== null) builder = builder.gte('difficulty', f.difficultyMin);
  if (f.difficultyMax !== null) builder = builder.lte('difficulty', f.difficultyMax);

  const { data, error } = await builder;
  if (error) return { error: error.message };

  const pool: PoolCandidate[] = [];

  for (const question of data ?? []) {
    const versions = question.question_versions ?? [];
    const current = versions.find((v) => v.id === question.current_version_id);
    if (!current) continue;

    if (f.types.length > 0 && !f.types.includes(current.type as (typeof f.types)[number])) continue;

    pool.push({
      // The stable sort key for canonical ordering — see lib/engine/draw/select.
      key: current.id,
      questionVersionId: current.id,
      questionId: question.id,
      defaultMarks: Number(current.default_marks),
      optionCount: countOptions(current.payload_jsonb),
    });
  }

  return { pool };
}

/** How many options a payload offers; null for types that have none. */
export function countOptions(payload: unknown): number | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const options = (payload as { options?: unknown }).options;
  return Array.isArray(options) ? options.length : null;
}

/** Counts a pool without materialising it, for the builder's live preview. */
export async function countPool(
  supabase: Client,
  filter: PoolFilter,
): Promise<{ size: number } | { error: string }> {
  const resolved = await resolvePool(supabase, filter);
  if ('error' in resolved) return resolved;
  return { size: resolved.pool.length };
}
