import { fail, issue, ok, type Result } from '../result';
import { createRng, type Rng } from './rng';

/**
 * Deterministic selection and shuffling.
 *
 * Two properties matter more than anything else here:
 *
 *   1. **Reproducible.** Same seed + same candidate set → byte-identical result,
 *      forever. This is what lets a disputed paper be rebuilt from the attempt's
 *      stored seed.
 *   2. **Order-independent.** The candidate set is CANONICALISED (sorted by its
 *      stable key) before anything random happens, so the result does not depend
 *      on the order Postgres happened to return the pool in. Without this, a
 *      plan change or an added index could silently change which questions a
 *      given seed draws — reproducibility that only holds by luck is not
 *      reproducibility.
 */

/** Anything drawable needs a stable identity to sort by. */
export interface Keyed {
  readonly key: string;
}

/** Sorts a candidate set into canonical order. Stable, locale-independent. */
export function canonicalise<T extends Keyed>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Fisher–Yates, consuming the given stream. Returns a new array; the input is
 * never mutated (the engine is side-effect free).
 */
export function shuffle<T>(items: readonly T[], rng: Rng): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = rng.nextInt(i + 1);
    const a = out[i] as T;
    const b = out[j] as T;
    out[i] = b;
    out[j] = a;
  }
  return out;
}

/**
 * Draws `count` items from a pool, without replacement.
 *
 * Implemented as "canonicalise, shuffle, take" rather than "pick count times":
 * it consumes a predictable amount of the stream and makes
 * `drawCount === poolSize` trivially a pure shuffle.
 */
export function drawFromPool<T extends Keyed>(
  pool: readonly T[],
  count: number,
  seed: number | bigint | string,
): Result<T[]> {
  if (!Number.isInteger(count) || count <= 0) {
    return fail(issue('drawCount', 'out_of_range', 'drawCount must be a positive whole number'));
  }

  const unique = new Set(pool.map((item) => item.key));
  if (unique.size !== pool.length) {
    return fail(issue('pool', 'duplicate', 'the candidate pool contains duplicate keys'));
  }

  if (count > pool.length) {
    return fail(
      issue(
        'drawCount',
        'out_of_range',
        `cannot draw ${count} questions from a pool of ${pool.length}`,
      ),
    );
  }

  const rng = createRng(seed);
  return ok(shuffle(canonicalise(pool), rng).slice(0, count));
}

/**
 * A permutation of [0, length) — the per-attempt option order stored on an
 * attempt item. Returns identity when shuffling is off, so the stored value is
 * always explicit rather than sometimes-null.
 */
export function optionOrderFor(
  length: number,
  seed: number | bigint | string,
  enabled = true,
): Result<number[]> {
  if (!Number.isInteger(length) || length < 0) {
    return fail(issue('optionCount', 'out_of_range', 'option count must be 0 or a whole number'));
  }

  const identity = Array.from({ length }, (_, index) => index);
  if (!enabled || length < 2) return ok(identity);

  return ok(shuffle(identity, createRng(seed)));
}
