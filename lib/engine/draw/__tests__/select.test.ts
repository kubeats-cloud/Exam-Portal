import { describe, expect, it } from 'vitest';
import { canonicalise, drawFromPool, optionOrderFor, shuffle } from '../select';
import { createRng } from '../rng';

/**
 * Selection determinism. These are the tests the exit check names: "the
 * pool-draw engine selection is deterministic per seed".
 */

const pool = (size: number) =>
  Array.from({ length: size }, (_, index) => ({ key: `q${String(index).padStart(3, '0')}` }));

const keysOf = (items: readonly { key: string }[]) => items.map((item) => item.key);

describe('canonicalise', () => {
  it('sorts by key', () => {
    expect(keysOf(canonicalise([{ key: 'c' }, { key: 'a' }, { key: 'b' }]))).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('does not mutate the input', () => {
    const input = [{ key: 'c' }, { key: 'a' }];
    canonicalise(input);
    expect(keysOf(input)).toEqual(['c', 'a']);
  });

  it('is idempotent', () => {
    const once = canonicalise(pool(10));
    expect(keysOf(canonicalise(once))).toEqual(keysOf(once));
  });
});

describe('shuffle', () => {
  it('is deterministic for a given seed', () => {
    const items = pool(20);
    const a = shuffle(items, createRng(1234));
    const b = shuffle(items, createRng(1234));
    expect(keysOf(a)).toEqual(keysOf(b));
  });

  it('differs for a different seed', () => {
    const items = pool(20);
    expect(keysOf(shuffle(items, createRng(1)))).not.toEqual(keysOf(shuffle(items, createRng(2))));
  });

  it('is a permutation — nothing lost, nothing duplicated', () => {
    const items = pool(50);
    const shuffled = shuffle(items, createRng(9));
    expect(shuffled).toHaveLength(50);
    expect(new Set(keysOf(shuffled)).size).toBe(50);
    expect([...keysOf(shuffled)].sort()).toEqual([...keysOf(items)].sort());
  });

  it('does not mutate the input', () => {
    const items = pool(5);
    const before = keysOf(items);
    shuffle(items, createRng(3));
    expect(keysOf(items)).toEqual(before);
  });

  it('handles empty and single-element inputs', () => {
    expect(shuffle([], createRng(1))).toEqual([]);
    expect(keysOf(shuffle([{ key: 'only' }], createRng(1)))).toEqual(['only']);
  });

  it('actually reorders, given a big enough set', () => {
    const items = pool(30);
    const shuffled = shuffle(items, createRng(77));
    expect(keysOf(shuffled)).not.toEqual(keysOf(items));
  });
});

describe('drawFromPool', () => {
  it('is deterministic for a given seed', () => {
    const first = drawFromPool(pool(40), 10, 'seed-a');
    const second = drawFromPool(pool(40), 10, 'seed-a');
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) expect(keysOf(first.value)).toEqual(keysOf(second.value));
  });

  it('is deterministic across 20 repeats', () => {
    const results = Array.from({ length: 20 }, () => {
      const result = drawFromPool(pool(40), 8, 12345);
      if (!result.ok) throw new Error('expected ok');
      return keysOf(result.value).join(',');
    });
    expect(new Set(results).size).toBe(1);
  });

  it('gives a different selection for a different seed', () => {
    const a = drawFromPool(pool(40), 10, 'seed-a');
    const b = drawFromPool(pool(40), 10, 'seed-b');
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(keysOf(a.value)).not.toEqual(keysOf(b.value));
  });

  /**
   * The property that makes reproducibility real rather than accidental: the
   * database may return the pool in any order, and the draw must not care.
   */
  it('ignores the order the pool arrives in', () => {
    const ordered = pool(30);
    const reversed = [...ordered].reverse();
    const scrambled = shuffle(ordered, createRng(999));

    const a = drawFromPool(ordered, 7, 'stable');
    const b = drawFromPool(reversed, 7, 'stable');
    const c = drawFromPool(scrambled, 7, 'stable');

    if (!a.ok || !b.ok || !c.ok) throw new Error('expected ok');
    expect(keysOf(b.value)).toEqual(keysOf(a.value));
    expect(keysOf(c.value)).toEqual(keysOf(a.value));
  });

  it('returns exactly the requested count', () => {
    for (const count of [1, 5, 25]) {
      const result = drawFromPool(pool(25), count, 'n');
      if (!result.ok) throw new Error('expected ok');
      expect(result.value).toHaveLength(count);
    }
  });

  it('never repeats a question', () => {
    const result = drawFromPool(pool(100), 40, 'unique');
    if (!result.ok) throw new Error('expected ok');
    expect(new Set(keysOf(result.value)).size).toBe(40);
  });

  it('draws only from the pool it was given', () => {
    const items = pool(20);
    const result = drawFromPool(items, 6, 'subset');
    if (!result.ok) throw new Error('expected ok');
    const available = new Set(keysOf(items));
    for (const key of keysOf(result.value)) expect(available.has(key)).toBe(true);
  });

  it('is a pure shuffle when the count equals the pool size', () => {
    const items = pool(12);
    const result = drawFromPool(items, 12, 'all');
    if (!result.ok) throw new Error('expected ok');
    expect([...keysOf(result.value)].sort()).toEqual([...keysOf(items)].sort());
  });

  it('refuses to draw more than the pool holds', () => {
    const result = drawFromPool(pool(5), 6, 'too-many');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.path).toBe('drawCount');
      expect(result.errors[0]?.message).toContain('pool of 5');
    }
  });

  it.each([0, -1, 2.5])('refuses a draw count of %p', (count) => {
    expect(drawFromPool(pool(10), count, 's').ok).toBe(false);
  });

  it('refuses a pool with duplicate keys', () => {
    const result = drawFromPool([{ key: 'a' }, { key: 'a' }, { key: 'b' }], 2, 's');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.code).toBe('duplicate');
  });

  it('refuses to draw from an empty pool', () => {
    expect(drawFromPool([], 1, 's').ok).toBe(false);
  });

  it('spreads selections across the pool over many seeds', () => {
    // Every question in a pool of 10 should be reachable when drawing 3.
    const seen = new Set<string>();
    for (let seed = 0; seed < 200; seed += 1) {
      const result = drawFromPool(pool(10), 3, seed);
      if (!result.ok) throw new Error('expected ok');
      for (const key of keysOf(result.value)) seen.add(key);
    }
    expect(seen.size).toBe(10);
  });

  it('produces varied papers across candidates', () => {
    // 200 candidates drawing 5 from 20 should not all receive the same paper.
    const papers = new Set(
      Array.from({ length: 200 }, (_, seed) => {
        const result = drawFromPool(pool(20), 5, seed);
        if (!result.ok) throw new Error('expected ok');
        return keysOf(result.value).join(',');
      }),
    );
    expect(papers.size).toBeGreaterThan(150);
  });
});

describe('optionOrderFor', () => {
  it('is deterministic for a given seed', () => {
    const a = optionOrderFor(4, 'q-1');
    const b = optionOrderFor(4, 'q-1');
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.value).toEqual(b.value);
  });

  it('is a permutation of the indices', () => {
    const result = optionOrderFor(6, 'q-2');
    if (!result.ok) throw new Error('expected ok');
    expect([...result.value].sort((x, y) => x - y)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('returns identity when shuffling is off', () => {
    const result = optionOrderFor(4, 'q-3', false);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual([0, 1, 2, 3]);
  });

  it('returns identity for fewer than two options', () => {
    for (const length of [0, 1]) {
      const result = optionOrderFor(length, 'q', true);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value).toEqual(Array.from({ length }, (_, i) => i));
    }
  });

  it('differs between questions under the same attempt seed', () => {
    const a = optionOrderFor(5, 'options:q-a');
    const b = optionOrderFor(5, 'options:q-b');
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.value).not.toEqual(b.value);
  });

  it('rejects a negative or fractional option count', () => {
    expect(optionOrderFor(-1, 's').ok).toBe(false);
    expect(optionOrderFor(2.5, 's').ok).toBe(false);
  });
});
