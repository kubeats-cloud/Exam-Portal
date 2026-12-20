import { describe, expect, it } from 'vitest';
import {
  QTI_BILLION_LAUGHS_ITEM,
  QTI_BROKEN_KEY_ITEM,
  QTI_CHOICE_ITEM,
  QTI_COMPOSITE_ITEM,
  QTI_ESSAY_ITEM,
  QTI_HOTSPOT_ITEM,
  QTI_MATCH_ITEM,
  QTI_MULTI_ITEM,
  QTI_NUMERIC_ITEM,
  QTI_ORDER_ITEM,
  QTI_RICH_BODY_ITEM,
  QTI_TEXT_ENTRY_ITEM,
  QTI_TRUE_FALSE_ITEM,
  QTI_UPLOAD_ITEM,
  QTI_XINCLUDE_ITEM,
  QTI_XXE_ITEM,
  qtiManifest,
} from '@/tests/fixtures/qti-items';
import {
  isItemResource,
  isXmlSecurityRefusal,
  mapQtiItem,
  parseAssessmentItem,
  parseManifest,
  parsePortalLabel,
} from '../import';
import type { QtiMappedQuestion } from '../types';

/** Parse + map, which is what the service does for every file in a package. */
function mapOne(xml: string, ordinal = 1): QtiMappedQuestion {
  const parsed = parseAssessmentItem(xml);
  expect(parsed.ok, parsed.ok ? '' : parsed.errors.map((e) => e.message).join(' | ')).toBe(true);
  if (!parsed.ok) throw new Error('unreachable');
  return mapQtiItem(parsed.value, ordinal);
}

describe('QTI import — the supported interactions', () => {
  it('maps a choiceInteraction to mcq_single, by option position', () => {
    const row = mapOne(QTI_CHOICE_ITEM);

    expect(row.type).toBe('mcq_single');
    expect(row.stem).toContain('What is the capital of India?');
    // The interaction's own prompt is part of the question, not furniture.
    expect(row.stem).toContain('Choose one answer.');
    expect(row.options).toEqual(['Delhi', 'Mumbai', 'Kolkata', 'Chennai']);
    expect(row.correct).toBe('A');
    expect(row.marks).toBe('4');
    expect(row.externalRef).toBe('Q-CAPITAL');
    expect(row.flags).toEqual([]);
  });

  it('maps a multiple-cardinality choice to mcq_multi and reads our own negative marks', () => {
    const row = mapOne(QTI_MULTI_ITEM);

    expect(row.type).toBe('mcq_multi');
    expect(row.correct).toBe('B,D');
    expect(row.marks).toBe('4');
    expect(row.negative).toBe('2');
  });

  it('recognises a True/False pair without being told', () => {
    const row = mapOne(QTI_TRUE_FALSE_ITEM);

    expect(row.type).toBe('true_false');
    expect(row.options).toEqual(['True', 'False']);
    expect(row.correct).toBe('A');
  });

  it('maps a numeric textEntry, with its tolerance and unit', () => {
    const row = mapOne(QTI_NUMERIC_ITEM);

    expect(row.type).toBe('numeric');
    expect(row.correct).toBe('9.8');
    expect(row.tolerance).toBe('0.1');
    expect(row.toleranceMode).toBe('absolute');
    expect(row.unit).toBe('m/s2');
    expect(row.options).toEqual([]);
  });

  it('maps an orderInteraction, translating identifiers into the correct sequence', () => {
    const row = mapOne(QTI_ORDER_ITEM);

    expect(row.type).toBe('ordering');
    expect(row.options).toEqual(['Anaphase', 'Metaphase', 'Telophase', 'Prophase']);
    // Pro, Meta, Ana, Telo → D, B, A, C in the order the items were listed.
    expect(row.correct).toBe('D,B,A,C');
  });

  it('maps a matchInteraction to prompts, targets and one target per prompt', () => {
    const row = mapOne(QTI_MATCH_ITEM);

    expect(row.type).toBe('matching');
    expect(row.prompts).toBe('India|Japan|Kenya');
    expect(row.options).toEqual(['New Delhi', 'Tokyo', 'Nairobi', 'Lima']);
    expect(row.correct).toBe('A,B,C');
  });

  it('maps an extendedTextInteraction to an essay with no key and no penalty', () => {
    const row = mapOne(QTI_ESSAY_ITEM);

    expect(row.type).toBe('essay');
    expect(row.correct).toBe('');
    expect(row.negative).toBe('0');
    expect(row.marks).toBe('10');
  });

  it('maps an image upload to a photo answer and a general one to a file answer', () => {
    expect(mapOne(QTI_UPLOAD_ITEM).type).toBe('photo_upload');

    const generic = QTI_UPLOAD_ITEM.replace('type="image/*"', 'type="application/pdf"');
    expect(mapOne(generic).type).toBe('file_upload');
  });
});

describe('QTI import — what it refuses to guess', () => {
  it('flags a hotspot item and leaves it unimportable rather than approximating it', () => {
    const row = mapOne(QTI_HOTSPOT_ITEM);

    expect(row.flags).toContain('qti_unsupported_interaction');
    expect(row.notes.join(' ')).toMatch(/hotspot question/);
    // No options and no key: the shared pipeline refuses it like any other
    // incomplete question, which is the whole mechanism.
    expect(row.options).toEqual([]);
    expect(row.correct).toBe('');
    expect(row.stem).toContain('Click on the nucleus');
  });

  /**
   * Pass 15 changed this case deliberately.
   *
   * Until then a short free-text item was flagged as unsupported, because
   * turning it into an essay would have moved an auto-marked question onto a
   * marker's desk. `fill_in_blank` means exactly what a text entry means, so
   * the conversion is now faithful rather than an approximation — and the
   * assertions below are about the question that gets IMPORTED rather than
   * about the refusal that used to be the only honest answer.
   */
  it('imports a short free-text item as a fill-in-the-blank question', () => {
    const row = mapOne(QTI_TEXT_ENTRY_ITEM);

    expect(row.type).toBe('fill_in_blank');
    expect(row.correct).toBe('Paris');
    // The gap is appended, because the body is flattened and the interaction's
    // position inside the sentence is not recoverable.
    expect(row.stem).toContain('Name the capital of France.');
    expect(row.stem).toContain('[[1]]');
    expect(row.notes.join(' ')).toMatch(/move it to where the gap belongs/i);
    expect(row.notes.join(' ')).toContain('Paris');
    // It is a real question now, not a refusal.
    expect(row.flags).not.toContain('qti_unsupported_interaction');
    expect(row.flags).not.toContain('needs_answer_key');
  });

  it('round-trips that imported row through the shared pipeline', async () => {
    const { buildColumnMap } = await import('@/lib/services/imports/header-map');
    const { mapRow } = await import('@/lib/services/imports/row-mapper');
    const { DRAFT_CELL_HEADERS, draftRowToCells } = await import(
      '@/lib/services/imports/drafts'
    );

    const row = mapOne(QTI_TEXT_ENTRY_ITEM);
    const cells = draftRowToCells({
      ordinal: row.ordinal,
      type: row.type,
      stem: row.stem,
      options: row.options,
      correct: row.correct,
      prompts: row.prompts,
      tolerance: row.tolerance,
      toleranceMode: row.toleranceMode,
      unit: row.unit,
      marks: row.marks === '' ? '1' : row.marks,
      negative: row.negative,
      stemImage: '',
      tags: '',
      difficulty: '',
      externalRef: row.externalRef,
      flags: [],
      notes: [],
      confidence: row.confidence,
      excluded: false,
    } as never);

    const mapped = mapRow(2, cells, buildColumnMap([...DRAFT_CELL_HEADERS]));
    expect(mapped.issues).toEqual([]);
    expect(mapped.definition?.type).toBe('fill_in_blank');
    expect(mapped.definition?.answerKey).toEqual({
      blanks: [{ id: 'B1', accepted: ['Paris'] }],
    });
  });

  it('flags an item that asks two questions in one body', () => {
    const row = mapOne(QTI_COMPOSITE_ITEM);

    expect(row.flags).toContain('qti_multiple_interactions');
    expect(row.notes.join(' ')).toMatch(/2 separate questions/);
    // The first one is still mapped, so the reviewer can see what they have.
    expect(row.options).toEqual(['First', 'Second']);
  });

  it('flags flattened markup and a dropped figure, keeping the alt text', () => {
    const row = mapOne(QTI_RICH_BODY_ITEM);

    expect(row.flags).toContain('qti_markup_simplified');
    expect(row.flags).toContain('qti_media_dropped');
    expect(row.stem).toContain('[image: A velocity-time graph rising to 20 m/s]');
    expect(row.stem).toContain('Time Velocity');
    expect(row.notes.join(' ')).toMatch(/Images are not imported/);
  });

  it('flags an answer key that names an option the item does not have', () => {
    const row = mapOne(QTI_BROKEN_KEY_ITEM);

    expect(row.flags).toContain('ambiguous_answer_key');
    expect(row.flags).toContain('needs_answer_key');
    expect(row.correct).toBe('');
    expect(row.notes.join(' ')).toContain('NOT_THERE');
  });

  it('flags an item with no interaction at all', () => {
    const empty = QTI_ESSAY_ITEM.replace(
      /<extendedTextInteraction[^>]*\/>/,
      '<p>nothing to answer</p>',
    );
    const row = mapOne(empty);

    expect(row.flags).toContain('qti_no_interaction');
    expect(row.confidence).toBeLessThan(20);
  });

  it('never silently drops an item: every mapped row keeps its stem', () => {
    for (const xml of [QTI_HOTSPOT_ITEM, QTI_TEXT_ENTRY_ITEM, QTI_COMPOSITE_ITEM]) {
      expect(mapOne(xml).stem.length).toBeGreaterThan(5);
    }
  });
});

describe('QTI import — hostile files', () => {
  it.each([
    ['an XXE payload', QTI_XXE_ITEM],
    ['an entity-expansion bomb', QTI_BILLION_LAUGHS_ITEM],
    ['an XInclude', QTI_XINCLUDE_ITEM],
  ])('refuses %s as a security refusal', (_label, xml) => {
    const parsed = parseAssessmentItem(xml);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(isXmlSecurityRefusal(parsed.errors)).toBe(true);
  });

  it('separates a merely malformed item from a hostile one', () => {
    const parsed = parseAssessmentItem('<assessmentItem><itemBody></assessmentItem>');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(isXmlSecurityRefusal(parsed.errors)).toBe(false);
  });

  it('refuses a file that is not an assessmentItem', () => {
    const parsed = parseAssessmentItem('<html><body>hello</body></html>');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors[0]?.message).toMatch(/not <assessmentItem>/);
  });
});

describe('the manifest', () => {
  it('reads the item resources it points at', () => {
    const parsed = parseManifest(
      qtiManifest([
        { identifier: 'RES-1', href: 'items/one.xml' },
        { identifier: 'RES-2', href: 'items/two.xml' },
      ]),
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.resources).toHaveLength(2);
    expect(parsed.value.resources.every((resource) => isItemResource(resource.type))).toBe(true);
    expect(parsed.value.resources[0]?.href).toBe('items/one.xml');
    expect(parsed.value.resources[0]?.files).toEqual(['items/one.xml']);
  });

  it('refuses a hostile manifest exactly as it refuses a hostile item', () => {
    const parsed = parseManifest('<!DOCTYPE m [<!ENTITY e SYSTEM "file:///etc/passwd">]><manifest/>');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(isXmlSecurityRefusal(parsed.errors)).toBe(true);
  });
});

describe('the portal label', () => {
  it('reads a type and a unit, and ignores anything else', () => {
    expect(parsePortalLabel('portal:type=true_false')).toEqual({ type: 'true_false', unit: null });
    expect(parsePortalLabel('portal:type=numeric;unit=m/s2')).toEqual({
      type: 'numeric',
      unit: 'm/s2',
    });
    expect(parsePortalLabel('Some other system label')).toEqual({ type: null, unit: null });
    expect(parsePortalLabel(null)).toEqual({ type: null, unit: null });
    expect(parsePortalLabel('portal:type=<script>')).toEqual({ type: null, unit: null });
  });

  it('decides between two portal types an interaction cannot distinguish', () => {
    const labelled = QTI_UPLOAD_ITEM.replace(
      'identifier="Q-WORKING"',
      'identifier="Q-WORKING" label="portal:type=file_upload"',
    );
    expect(mapOne(labelled).type).toBe('file_upload');
  });
});
