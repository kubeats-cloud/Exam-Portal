/**
 * Deterministic pseudo-random number generation.
 *
 * Every random decision in an exam — which questions are drawn from a pool, what
 * order they appear in, what order the options appear in — must be reproducible
 * from the attempt's stored `seed` alone. If a dispute arises six months later,
 * the exact paper a candidate saw has to be rebuildable from
 * (seed, blueprint) with no other state.
 *
 * `Math.random()` is therefore banned from the engine (the purity guard enforces
 * it) and everything here is an explicit, seeded stream.
 *
 * Algorithm: SplitMix32 for seed mixing, Mulberry32 for the stream. Both are
 * small, fast, well-distributed 32-bit generators. Cryptographic strength is not
 * the goal and would be the wrong tool — reproducibility is.
 */

export interface Rng {
  /** Next 32-bit unsigned integer. */
  nextUint32(): number;
  /** Next float in [0, 1). */
  nextFloat(): number;
  /** Next integer in [0, maxExclusive). Unbiased by rejection sampling. */
  nextInt(maxExclusive: number): number;
}

const UINT32 = 0x1_0000_0000;

/** Folds any seed — including a 64-bit bigint from the database — into uint32. */
export function normaliseSeed(seed: number | bigint | string): number {
  if (typeof seed === 'string') return hashString(seed);

  if (typeof seed === 'bigint') {
    // Fold the high and low halves together so both contribute.
    const low = Number(seed & 0xffff_ffffn) >>> 0;
    const high = Number((seed >> 32n) & 0xffff_ffffn) >>> 0;
    return mix32(low ^ high);
  }

  if (!Number.isFinite(seed)) return mix32(0);
  // Non-integer or out-of-range seeds are folded rather than rejected: a caller
  // should never be able to produce an unseeded stream by accident.
  return mix32(Math.abs(Math.trunc(seed)) % UINT32);
}

/** SplitMix32 finaliser — scrambles a counter into a well-distributed uint32. */
function mix32(input: number): number {
  let z = (input + 0x9e37_79b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x21f0_aaad) >>> 0;
  z = Math.imul(z ^ (z >>> 15), 0x735a_2d97) >>> 0;
  return (z ^ (z >>> 15)) >>> 0;
}

/**
 * xmur3-style string hash. Used to derive a stable sub-seed from an identifier,
 * so that the option order of one question does not change when a different
 * question is added to the paper.
 */
export function hashString(value: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < value.length; i += 1) {
    h = Math.imul(h ^ value.charCodeAt(i), 16777619) >>> 0;
  }
  return mix32(h);
}

/**
 * Derives an independent stream from a parent seed and a label.
 *
 * This is what keeps a paper stable under editing: item 7's option order depends
 * on (seed, "options:<questionVersionId>") and nothing else, so inserting item 3
 * does not reshuffle item 7.
 */
export function deriveSeed(seed: number | bigint | string, label: string): number {
  return mix32((normaliseSeed(seed) ^ hashString(label)) >>> 0);
}

/** Mulberry32. */
export function createRng(seed: number | bigint | string): Rng {
  let state = normaliseSeed(seed);

  const nextUint32 = (): number => {
    state = (state + 0x6d2b_79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t = (t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))) >>> 0;
    return (t ^ (t >>> 14)) >>> 0;
  };

  const nextFloat = (): number => nextUint32() / UINT32;

  const nextInt = (maxExclusive: number): number => {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) {
      throw new RangeError(`nextInt requires a positive integer bound, got ${maxExclusive}`);
    }
    if (maxExclusive === 1) return 0;

    // Rejection sampling removes the modulo bias. The loop is expected to run
    // about once; the bound is at most the size of a question pool.
    const limit = UINT32 - (UINT32 % maxExclusive);
    let value = nextUint32();
    while (value >= limit) value = nextUint32();
    return value % maxExclusive;
  };

  return { nextUint32, nextFloat, nextInt };
}
