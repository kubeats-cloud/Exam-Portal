import { describe, expect, it } from 'vitest';
import { createRng, deriveSeed, hashString, normaliseSeed } from '../rng';

/**
 * The RNG underpins every reproducibility claim in the system. If it is not
 * deterministic, a disputed paper cannot be rebuilt from its seed.
 */

describe('normaliseSeed', () => {
  it('is deterministic for a number', () => {
    expect(normaliseSeed(12345)).toBe(normaliseSeed(12345));
  });

  it('is deterministic for a bigint', () => {
    expect(normaliseSeed(9007199254740993n)).toBe(normaliseSeed(9007199254740993n));
  });

  it('is deterministic for a string', () => {
    expect(normaliseSeed('attempt-abc')).toBe(normaliseSeed('attempt-abc'));
  });

  it('always returns a uint32', () => {
    for (const seed of [0, 1, -1, 2 ** 31, 2 ** 53, Number.MAX_SAFE_INTEGER]) {
      const value = normaliseSeed(seed);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(2 ** 32);
    }
  });

  it('uses the whole of a 64-bit seed, not just the low word', () => {
    // These differ only above bit 32. A naive cast would collapse them.
    const low = 0x0000_0001n;
    const high = (1n << 40n) | 0x0000_0001n;
    expect(normaliseSeed(low)).not.toBe(normaliseSeed(high));
  });

  it('never throws on a hostile seed', () => {
    for (const seed of [Number.NaN, Number.POSITIVE_INFINITY, -0, 1.5]) {
      expect(() => normaliseSeed(seed)).not.toThrow();
    }
  });

  it('spreads nearby seeds apart', () => {
    const values = new Set([0, 1, 2, 3, 4, 5].map((n) => normaliseSeed(n)));
    expect(values.size).toBe(6);
  });
});

describe('hashString', () => {
  it('is stable', () => {
    expect(hashString('options:abc')).toBe(hashString('options:abc'));
  });

  it('separates similar labels', () => {
    expect(hashString('options:abc')).not.toBe(hashString('options:abd'));
    expect(hashString('draw:1')).not.toBe(hashString('draw:2'));
  });

  it('handles an empty string', () => {
    expect(Number.isInteger(hashString(''))).toBe(true);
  });
});

describe('deriveSeed', () => {
  it('is deterministic', () => {
    expect(deriveSeed(42, 'draw:rule-1')).toBe(deriveSeed(42, 'draw:rule-1'));
  });

  it('gives different streams for different labels', () => {
    expect(deriveSeed(42, 'draw:rule-1')).not.toBe(deriveSeed(42, 'draw:rule-2'));
  });

  it('gives different streams for different parent seeds', () => {
    expect(deriveSeed(42, 'draw:rule-1')).not.toBe(deriveSeed(43, 'draw:rule-1'));
  });
});

describe('createRng', () => {
  it('produces an identical sequence for the same seed', () => {
    const a = createRng(2026);
    const b = createRng(2026);
    const first = Array.from({ length: 50 }, () => a.nextUint32());
    const second = Array.from({ length: 50 }, () => b.nextUint32());
    expect(first).toEqual(second);
  });

  it('produces a different sequence for a different seed', () => {
    const a = Array.from({ length: 20 }, (() => {
      const rng = createRng(1);
      return () => rng.nextUint32();
    })());
    const b = Array.from({ length: 20 }, (() => {
      const rng = createRng(2);
      return () => rng.nextUint32();
    })());
    expect(a).not.toEqual(b);
  });

  it('accepts a string seed and stays deterministic', () => {
    const a = createRng('attempt-7');
    const b = createRng('attempt-7');
    expect(a.nextUint32()).toBe(b.nextUint32());
  });

  it('nextFloat stays inside [0, 1)', () => {
    const rng = createRng(99);
    for (let i = 0; i < 1000; i += 1) {
      const value = rng.nextFloat();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });

  it('nextInt stays inside [0, bound)', () => {
    const rng = createRng(7);
    for (const bound of [1, 2, 3, 7, 26, 1000]) {
      for (let i = 0; i < 200; i += 1) {
        const value = rng.nextInt(bound);
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(bound);
      }
    }
  });

  it('nextInt(1) is always 0', () => {
    const rng = createRng(5);
    expect(Array.from({ length: 10 }, () => rng.nextInt(1))).toEqual(Array(10).fill(0));
  });

  it.each([0, -1, 1.5, Number.NaN])('nextInt rejects a bound of %p', (bound) => {
    expect(() => createRng(1).nextInt(bound)).toThrow(RangeError);
  });

  it('is reasonably uniform across buckets', () => {
    // Not a statistical proof — a smoke check that no bucket is starved, which
    // is what a modulo-bias bug would show up as.
    const rng = createRng(31337);
    const buckets = new Array<number>(10).fill(0);
    const draws = 20_000;
    for (let i = 0; i < draws; i += 1) {
      const bucket = rng.nextInt(10);
      buckets[bucket] = (buckets[bucket] ?? 0) + 1;
    }

    const expected = draws / 10;
    for (const count of buckets) {
      expect(count).toBeGreaterThan(expected * 0.85);
      expect(count).toBeLessThan(expected * 1.15);
    }
  });
});
