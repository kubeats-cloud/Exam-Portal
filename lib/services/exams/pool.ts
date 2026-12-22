import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import { PoolFilterInput, type PoolFilterInput as PoolFilter } from '@/lib/contracts';
import type { PoolCandidate } from '@/lib/engine';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;

const PAGE_SIZE = 1000;

/**
 * Resolves a draw rule's `pool_filter_jsonb` into the candidate set.
 *
 * This is the ONLY thing the database does for a draw: it fetches the candidates.
 * Which of them a given candidate receives, and in what order, is decided purely
 * in lib/engine/draw from the attempt seed (docs/BUILD-SPEC.md §13).
 *
 * Reads run as the caller, so RLS decides which questions are visible — a pool
 * can never reach beyond the banks the author may read.
 *
 * The WHOLE matching set, however large. PostgREST silently cuts any response at
 * its `max_rows` (1,000), so one read of a 6,900-question bank left 5,900 that no
 * candidate could ever draw. A pool that fits one response costs one request; a
 * larger one is read as sixteen id ranges in parallel. Ranges, not one long run
 * of pages, because RLS is checked per row and every page of a run re-checks all
 * the rows after it: 6,900 questions took an author 6 seconds that way.
 *
 * Any failed request fails the whole read: a partial pool must never look like a
 * complete one.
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

  const first = await readPage(supabase, f, EVERYTHING);
  if (first.error) return { error: first.error.message };
  if (first.count !== null && first.data.length >= first.count) {
    return { pool: first.data.map(toCandidate) };
  }

  const ranges = await Promise.all(ID_RANGES.map((range) => readRange(supabase, f, range)));
  const pool: PoolCandidate[] = [];
  for (const range of ranges) {
    if ('error' in range) return range;
    pool.push(...range.pool);
  }
  return { pool };
}

/** Ids from `from` (after it, once `exclusive`) up to but not including `to`. */
interface IdRange {
  from: string | null;
  to: string | null;
  exclusive?: boolean;
}

const EVERYTHING: IdRange = { from: null, to: null };

/** The uuid space cut by its first hex digit. Together they cover every id once. */
const ID_RANGES: IdRange[] = [...'0123456789abcdef'].map((digit, index, digits) => {
  const start = (hex: string) => `${hex}0000000-0000-0000-0000-000000000000`;
  const next = digits[index + 1];
  return { from: start(digit), to: next === undefined ? null : start(next) };
});

/** Every match in one range, paging inside it if it does not fit one response. */
async function readRange(
  supabase: Client,
  f: PoolFilter,
  range: IdRange,
): Promise<{ pool: PoolCandidate[] } | { error: string }> {
  const pool: PoolCandidate[] = [];
  let rest = range;

  for (;;) {
    const { data, error, count } = await readPage(supabase, f, rest);
    if (error) return { error: error.message };
    if (count === null) return { error: 'The matching questions could not be counted' };

    pool.push(...data.map(toCandidate));

    // `count` is what is left of the range, this page included. Comparing with it,
    // not with PAGE_SIZE, is right even where `max_rows` is below PAGE_SIZE.
    const last = data.at(-1);
    if (last === undefined || data.length >= count) return { pool };
    rest = { from: last.id, to: range.to, exclusive: true };
  }
}

/** One page of a range in id order, with the count of everything in the range. */
function readPage(supabase: Client, f: PoolFilter, range: IdRange) {
  // Only published questions are drawable: a draft is still being written.
  // The embed follows `current_version_id`, so older versions are never read.
  let builder = supabase
    .from('questions')
    .select(
      `id,
       current:question_versions!questions_current_version_fk!inner (
         id, options:payload_jsonb->options, default_marks
       )`,
      { count: 'exact' },
    )
    .eq('bank_id', f.bankId)
    .eq('status', 'published');

  if (f.tags.length > 0) {
    // `all` → contains every tag; `any` → overlaps the list.
    builder = f.tagsMode === 'all' ? builder.contains('tags', f.tags) : builder.overlaps('tags', f.tags);
  }
  if (f.difficultyMin !== null) builder = builder.gte('difficulty', f.difficultyMin);
  if (f.difficultyMax !== null) builder = builder.lte('difficulty', f.difficultyMax);
  if (f.types.length > 0) builder = builder.in('current.type', f.types);

  if (range.from !== null) {
    builder = range.exclusive ? builder.gt('id', range.from) : builder.gte('id', range.from);
  }
  if (range.to !== null) builder = builder.lt('id', range.to);

  return builder.order('id').limit(PAGE_SIZE);
}

type PoolRow = NonNullable<Awaited<ReturnType<typeof readPage>>['data']>[number];

function toCandidate({ id, current }: PoolRow): PoolCandidate {
  return {
    // The stable sort key for canonical ordering — see lib/engine/draw/select.
    key: current.id,
    questionVersionId: current.id,
    questionId: id,
    defaultMarks: Number(current.default_marks),
    optionCount: countOptions({ options: current.options }),
  };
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
