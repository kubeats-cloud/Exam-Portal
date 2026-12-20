import { describe, expect, it } from 'vitest';
import { composePaper } from '../compose';
import { blueprint, drawRule, fixedRule, mixedBlueprint, poolOf, section, settings } from './fixtures';

/**
 * Paper composition. The exit check asks that "the pool-draw engine selection is
 * deterministic per seed" — these tests make that claim at the paper level,
 * where a candidate actually experiences it.
 */

const itemIds = (paper: { sections: { items: { questionVersionId: string }[] }[] }) =>
  paper.sections.flatMap((s) => s.items.map((i) => i.questionVersionId));

describe('composePaper · structure', () => {
  it('composes a fixed-only paper in authored order', () => {
    const result = composePaper(blueprint(), 'seed-1');
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(itemIds(result.value)).toEqual(['qv-1', 'qv-2']);
    expect(result.value.totalItems).toBe(2);
    expect(result.value.totalMarks).toBe(8);
    expect(result.value.seed).toBe('seed-1');
  });

  it('numbers positions 1..n across the whole paper', () => {
    const result = composePaper(mixedBlueprint(), 'seed-1');
    if (!result.ok) throw new Error('expected ok');

    const positions = result.value.sections.flatMap((s) => s.items.map((i) => i.position));
    expect(positions).toEqual(Array.from({ length: 8 }, (_, index) => index + 1));
  });

  it('keeps sections in their authored order regardless of input order', () => {
    const mixed = mixedBlueprint();
    const reversed = { ...mixed, sections: [...mixed.sections].reverse() };

    const result = composePaper(reversed, 'seed-1');
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.sections.map((s) => s.ord)).toEqual([1, 2]);
    expect(result.value.sections[0]?.title).toBe('Part A — Core');
  });

  it('tags each item with the rule that produced it', () => {
    const result = composePaper(mixedBlueprint(), 'seed-1');
    if (!result.ok) throw new Error('expected ok');

    const ruleIds = new Set(result.value.sections.flatMap((s) => s.items.map((i) => i.ruleId)));
    expect(ruleIds).toEqual(new Set(['f1', 'f2', 'f3', 'd1']));
  });

  it('carries the section scoring policy through to the paper', () => {
    const result = composePaper(
      blueprint({
        sections: [
          section({
            scoringPolicy: {
              partialCredit: 'partial_with_penalty',
              negativeMarking: { enabled: true, override: 2 },
              marksOverride: null,
            },
          }),
        ],
      }),
      's',
    );
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.sections[0]?.scoringPolicy.partialCredit).toBe('partial_with_penalty');
  });

  it('applies rule and section marks overrides', () => {
    const result = composePaper(
      blueprint({
        sections: [
          section({
            scoringPolicy: { partialCredit: 'none', negativeMarking: { enabled: true, override: null }, marksOverride: 10 },
            rules: [fixedRule('r1', 'qv-1'), fixedRule('r2', 'qv-2', { marksOverride: 3 })],
          }),
        ],
      }),
      's',
    );
    if (!result.ok) throw new Error('expected ok');

    const marks = result.value.sections[0]!.items.map((i) => i.maxMarks);
    expect(marks).toEqual([10, 3]); // section override, then rule override
    expect(result.value.totalMarks).toBe(13);
  });

  it('rejects an exam with no sections', () => {
    expect(composePaper(blueprint({ sections: [] }), 's').ok).toBe(false);
  });

  it('propagates a draw that cannot be satisfied', () => {
    const result = composePaper(
      blueprint({ sections: [section({ rules: [drawRule('d1', 10, 3)] })] }),
      's',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toContain('cannot draw 10');
  });
});

describe('composePaper · determinism', () => {
  it('produces an identical paper for the same seed', () => {
    const bp = mixedBlueprint();
    const a = composePaper(bp, 'candidate-7');
    const b = composePaper(bp, 'candidate-7');
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.value).toEqual(b.value);
  });

  it('is identical across 20 repeats', () => {
    const bp = mixedBlueprint();
    const signatures = Array.from({ length: 20 }, () => {
      const result = composePaper(bp, 987654321n);
      if (!result.ok) throw new Error('expected ok');
      return JSON.stringify(result.value);
    });
    expect(new Set(signatures).size).toBe(1);
  });

  it('gives different candidates different drawn questions', () => {
    const bp = mixedBlueprint();
    const papers = new Set(
      Array.from({ length: 100 }, (_, seed) => {
        const result = composePaper(bp, seed);
        if (!result.ok) throw new Error('expected ok');
        return itemIds(result.value).join(',');
      }),
    );
    expect(papers.size).toBeGreaterThan(80);
  });

  it('always gives every candidate the same fixed questions', () => {
    const bp = mixedBlueprint();
    for (let seed = 0; seed < 30; seed += 1) {
      const result = composePaper(bp, seed);
      if (!result.ok) throw new Error('expected ok');
      const fixedSection = result.value.sections.find((s) => s.sectionId === 'sec-fixed');
      expect(fixedSection?.items.map((i) => i.questionVersionId)).toEqual(['qv-a', 'qv-b', 'qv-c']);
    }
  });

  it('always gives every candidate the same number of items and marks', () => {
    const bp = mixedBlueprint();
    for (let seed = 0; seed < 30; seed += 1) {
      const result = composePaper(bp, seed);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.totalItems).toBe(8);
      expect(result.value.totalMarks).toBe(32);
    }
  });

  it('does not depend on the order the pool arrives in', () => {
    const pool = poolOf(20);
    const forward = blueprint({ sections: [section({ rules: [drawRule('d1', 6, 0, { pool })] })] });
    const backward = blueprint({
      sections: [section({ rules: [drawRule('d1', 6, 0, { pool: [...pool].reverse() })] })],
    });

    const a = composePaper(forward, 'stable-seed');
    const b = composePaper(backward, 'stable-seed');
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(itemIds(a.value)).toEqual(itemIds(b.value));
  });
});

describe('composePaper · shuffling', () => {
  it('leaves question order alone when shuffling is off', () => {
    const bp = blueprint({
      settings: settings({ shuffle: { questions: false, options: false } }),
      sections: [
        section({
          rules: [fixedRule('r1', 'qv-1'), fixedRule('r2', 'qv-2'), fixedRule('r3', 'qv-3')],
        }),
      ],
    });
    for (let seed = 0; seed < 10; seed += 1) {
      const result = composePaper(bp, seed);
      if (!result.ok) throw new Error('expected ok');
      expect(itemIds(result.value)).toEqual(['qv-1', 'qv-2', 'qv-3']);
    }
  });

  it('shuffles question order within a section when enabled', () => {
    const bp = blueprint({
      settings: settings({ shuffle: { questions: true, options: false } }),
      sections: [
        section({
          rules: Array.from({ length: 10 }, (_, index) => fixedRule(`r${index}`, `qv-${index}`)),
        }),
      ],
    });

    const orders = new Set(
      Array.from({ length: 30 }, (_, seed) => {
        const result = composePaper(bp, seed);
        if (!result.ok) throw new Error('expected ok');
        return itemIds(result.value).join(',');
      }),
    );
    expect(orders.size).toBeGreaterThan(20);
  });

  it('never loses or duplicates a question while shuffling', () => {
    const bp = blueprint({
      settings: settings({ shuffle: { questions: true, options: false } }),
      sections: [
        section({
          rules: Array.from({ length: 12 }, (_, index) => fixedRule(`r${index}`, `qv-${index}`)),
        }),
      ],
    });

    for (let seed = 0; seed < 20; seed += 1) {
      const result = composePaper(bp, seed);
      if (!result.ok) throw new Error('expected ok');
      const ids = itemIds(result.value);
      expect(ids).toHaveLength(12);
      expect(new Set(ids).size).toBe(12);
    }
  });

  it('gives identity option order when option shuffling is off', () => {
    const result = composePaper(
      blueprint({ settings: settings({ shuffle: { questions: false, options: false } }) }),
      's',
    );
    if (!result.ok) throw new Error('expected ok');
    for (const item of result.value.sections[0]!.items) {
      expect(item.optionOrder).toEqual([0, 1, 2, 3]);
    }
  });

  it('shuffles option order when enabled, as a true permutation', () => {
    const result = composePaper(
      blueprint({ settings: settings({ shuffle: { questions: false, options: true } }) }),
      'opt-seed',
    );
    if (!result.ok) throw new Error('expected ok');

    for (const item of result.value.sections[0]!.items) {
      expect([...item.optionOrder].sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);
    }
  });

  it('gives a numeric item an empty option order', () => {
    const result = composePaper(
      blueprint({
        settings: settings({ shuffle: { questions: false, options: true } }),
        sections: [section({ rules: [fixedRule('r1', 'qv-num', { optionCount: null })] })],
      }),
      's',
    );
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.sections[0]?.items[0]?.optionOrder).toEqual([]);
  });

  /**
   * The reason sub-seeds are derived per question rather than drawn from one
   * running stream: editing the paper must not reshuffle unrelated questions.
   */
  it('keeps a question option order stable when the paper around it changes', () => {
    const base = blueprint({
      settings: settings({ shuffle: { questions: false, options: true } }),
      sections: [section({ rules: [fixedRule('r1', 'qv-keep'), fixedRule('r2', 'qv-2')] })],
    });
    const extended = blueprint({
      settings: settings({ shuffle: { questions: false, options: true } }),
      sections: [
        section({
          rules: [fixedRule('r0', 'qv-new'), fixedRule('r1', 'qv-keep'), fixedRule('r2', 'qv-2')],
        }),
      ],
    });

    const a = composePaper(base, 'same-seed');
    const b = composePaper(extended, 'same-seed');
    if (!a.ok || !b.ok) throw new Error('expected ok');

    const orderOf = (paper: typeof a.value, id: string) =>
      paper.sections.flatMap((s) => s.items).find((i) => i.questionVersionId === id)?.optionOrder;

    expect(orderOf(b.value, 'qv-keep')).toEqual(orderOf(a.value, 'qv-keep'));
  });

  it('gives different questions different option orders under one seed', () => {
    const bp = blueprint({
      settings: settings({ shuffle: { questions: false, options: true } }),
      sections: [
        section({
          rules: Array.from({ length: 8 }, (_, index) => fixedRule(`r${index}`, `qv-${index}`)),
        }),
      ],
    });
    const result = composePaper(bp, 'one-seed');
    if (!result.ok) throw new Error('expected ok');

    const orders = new Set(result.value.sections[0]!.items.map((i) => i.optionOrder.join(',')));
    expect(orders.size).toBeGreaterThan(1);
  });
});

describe('composePaper · confidentiality', () => {
  it('carries no answer key of any kind', () => {
    const result = composePaper(mixedBlueprint(), 'seed');
    if (!result.ok) throw new Error('expected ok');

    const serialised = JSON.stringify(result.value);
    for (const leak of ['answerKey', 'answer_key', 'correctOptionId', 'correctOptionIds', 'expected']) {
      expect(serialised).not.toContain(leak);
    }
  });

  it('carries no question text', () => {
    // The composer only ever sees identifiers; stems arrive later, per item.
    const result = composePaper(mixedBlueprint(), 'seed');
    if (!result.ok) throw new Error('expected ok');
    expect(JSON.stringify(result.value)).not.toContain('stem');
  });
});

describe('composePaper - the ExamMode on the paper (Pass 10)', () => {
  it('snapshots the navigation and timing strategy', () => {
    const blueprint = mixedBlueprint();
    blueprint.settings = {
      ...blueprint.settings,
      navigation: { mode: 'sectional', allowBackward: true, allowSectionReentry: true },
      timing: { ...blueprint.settings.timing, mode: 'section' },
    };

    const result = composePaper(blueprint, 'seed');
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.mode).toEqual({
      navigation: 'sectional',
      allowBackward: true,
      allowSectionReentry: true,
      timing: 'section',
    });
  });

  it('keeps each section durationSec, so the paper describes its own clocks', () => {
    const result = composePaper(mixedBlueprint(), 'seed');
    if (!result.ok) throw new Error('expected ok');

    for (const section of result.value.sections) {
      expect(section).toHaveProperty('durationSec');
    }
  });

  it('adds NO randomness: the same seed still produces the same paper', () => {
    const blueprint = mixedBlueprint();
    blueprint.settings = {
      ...blueprint.settings,
      navigation: { mode: 'linear', allowBackward: false, allowSectionReentry: false },
    };

    const a = composePaper(blueprint, 'seed-42');
    const b = composePaper(blueprint, 'seed-42');
    if (!a.ok || !b.ok) throw new Error('expected ok');

    // Item for item, position for position: the mode is derived from settings,
    // never drawn, so a paper stays reconstructible from the seed alone.
    expect(JSON.stringify(a.value)).toBe(JSON.stringify(b.value));

    const withoutMode = composePaper(mixedBlueprint(), 'seed-42');
    if (!withoutMode.ok) throw new Error('expected ok');
    expect(withoutMode.value.sections).toEqual(a.value.sections);
  });
});
