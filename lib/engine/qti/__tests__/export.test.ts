import { describe, expect, it } from 'vitest';
import { qtiExportableTypes, qtiExportFragment } from '../../question-types';
import type { QuestionTypeKey, QuestionVersionLike } from '../../types';
import { mapQtiItem, parseAssessmentItem } from '../import';
import {
  packageFiles,
  QTI_ITEM_RESOURCE_TYPE,
  qtiIdentifier,
  renderAssessmentItem,
  renderAssessmentTest,
  renderManifest,
  renderPackageReadme,
} from '../export';
import type { QtiExportItem, QtiMappedQuestion } from '../types';
import { parseXml } from '../xml';

/**
 * The export, and the claim that matters about it: a supported type survives a
 * round trip (docs/BUILD-SPEC.md §14, Pass 13).
 *
 * "Survives" means the QUESTION is the same — the same stem, the same options in
 * the same order, the same answer, the same marks. It deliberately does not mean
 * the same identifiers: an imported option is labelled by its position (A, B, C)
 * in the shared import template, so `ChoiceA` becomes `A` and the paper a
 * candidate sits is unchanged. Asserting identifier equality would be asserting
 * a property of our own id generator rather than a property of the exam.
 */

function version<P, K>(
  type: QuestionTypeKey,
  payload: P,
  answerKey: K,
  marks = 4,
  negative = 0,
): QuestionVersionLike<P, K> {
  return {
    id: '11111111-2222-3333-4444-555555555555',
    type,
    stemRich: 'Which of these is a noble gas?',
    payload,
    answerKey,
    defaultMarks: marks,
    negativeMarks: negative,
  };
}

function exportItem(
  qv: QuestionVersionLike<unknown, unknown>,
  overrides: Partial<QtiExportItem> = {},
): string {
  const fragment = qtiExportFragment(qv);
  expect(fragment.ok, fragment.ok ? '' : fragment.errors.map((e) => e.message).join(' | ')).toBe(
    true,
  );
  if (!fragment.ok) throw new Error('unreachable');

  return renderAssessmentItem({
    ...fragment.value,
    identifier: qtiIdentifier(`ITEM-${qv.id}`),
    title: qv.stemRich.slice(0, 60),
    portalType: qv.type,
    stemText: qv.stemRich,
    maxMarks: qv.defaultMarks,
    negativeMarks: qv.negativeMarks,
    ...overrides,
  });
}

function roundTrip(qv: QuestionVersionLike<unknown, unknown>): QtiMappedQuestion {
  const xml = exportItem(qv);
  const parsed = parseAssessmentItem(xml);
  expect(parsed.ok, parsed.ok ? '' : parsed.errors.map((e) => e.message).join(' | ')).toBe(true);
  if (!parsed.ok) throw new Error('unreachable');
  return mapQtiItem(parsed.value, 1);
}

const CHOICES = {
  options: [
    { id: 'A', text: 'Hydrogen' },
    { id: 'B', text: 'Helium' },
    { id: 'C', text: 'Lithium' },
  ],
};

describe('QTI export — every supported type round-trips', () => {
  it('mcq_single', () => {
    const row = roundTrip(version('mcq_single', CHOICES, { correctOptionId: 'B' }));

    expect(row.type).toBe('mcq_single');
    expect(row.options).toEqual(['Hydrogen', 'Helium', 'Lithium']);
    expect(row.correct).toBe('B');
    expect(row.marks).toBe('4');
    expect(row.flags).toEqual([]);
  });

  it('mcq_multi, with the negative marks QTI cannot express', () => {
    const row = roundTrip(
      version('mcq_multi', CHOICES, { correctOptionIds: ['B', 'C'] }, 4, 1.5),
    );

    expect(row.type).toBe('mcq_multi');
    expect(row.correct).toBe('B,C');
    expect(row.negative).toBe('1.5');
  });

  it('true_false — which only the label distinguishes from a two-option choice', () => {
    const row = roundTrip(
      version(
        'true_false',
        { options: [{ id: 'TRUE', text: 'True' }, { id: 'FALSE', text: 'False' }] },
        { correctOptionId: 'FALSE' },
        1,
      ),
    );

    expect(row.type).toBe('true_false');
    expect(row.correct).toBe('B');
  });

  it('numeric, keeping its tolerance and its unit', () => {
    const row = roundTrip(
      version(
        'numeric',
        { tolerance: { mode: 'relative' as const, value: 0.05 }, unit: 'm/s2' },
        { expected: 9.81 },
        3,
      ),
    );

    expect(row.type).toBe('numeric');
    expect(row.correct).toBe('9.81');
    expect(row.tolerance).toBe('0.05');
    expect(row.toleranceMode).toBe('relative');
    expect(row.unit).toBe('m/s2');
  });

  it('matching', () => {
    const row = roundTrip(
      version(
        'matching',
        {
          prompts: [
            { id: 'p1', text: 'India' },
            { id: 'p2', text: 'Japan' },
          ],
          targets: [
            { id: 't1', text: 'New Delhi' },
            { id: 't2', text: 'Tokyo' },
            { id: 't3', text: 'Lima' },
          ],
        },
        {
          pairs: [
            { promptId: 'p1', targetId: 't1' },
            { promptId: 'p2', targetId: 't2' },
          ],
        },
        3,
      ),
    );

    expect(row.type).toBe('matching');
    expect(row.prompts).toBe('India|Japan');
    expect(row.options).toEqual(['New Delhi', 'Tokyo', 'Lima']);
    expect(row.correct).toBe('A,B');
  });

  it('ordering', () => {
    const row = roundTrip(
      version(
        'ordering',
        {
          items: [
            { id: 'a', text: 'Anaphase' },
            { id: 'b', text: 'Metaphase' },
            { id: 'c', text: 'Prophase' },
          ],
        },
        { order: ['c', 'b', 'a'] },
        4,
      ),
    );

    expect(row.type).toBe('ordering');
    expect(row.correct).toBe('C,B,A');
  });

  it('essay, file_upload and photo_upload keep their marking mode', () => {
    expect(roundTrip(version('essay', { wordLimit: 300 }, {}, 10)).type).toBe('essay');
    expect(roundTrip(version('file_upload', {}, {}, 5)).type).toBe('file_upload');
    expect(roundTrip(version('photo_upload', {}, {}, 5)).type).toBe('photo_upload');
  });

  it('a stem with XML metacharacters survives intact', () => {
    const qv = version('mcq_single', CHOICES, { correctOptionId: 'A' });
    qv.stemRich = 'Is 5 < 6 & 7 > 2? Say "yes" if the inequality a<b holds.';

    const xml = exportItem(qv);
    expect(xml).not.toContain('5 < 6');
    expect(xml).toContain('5 &lt; 6 &amp; 7');

    const row = roundTrip(qv);
    expect(row.stem).toContain('Is 5 < 6 & 7 > 2?');
  });

  it('normalises option ids into legal XML identifiers without losing the answer', () => {
    const row = roundTrip(
      version(
        'mcq_single',
        {
          options: [
            { id: '1', text: 'First' },
            { id: '1-a', text: 'Second' },
            { id: '1_a', text: 'Third' },
          ],
        },
        { correctOptionId: '1_a' },
      ),
    );

    // Three ids that normalise towards each other must still be three choices,
    // and the key must still point at the third.
    expect(row.options).toHaveLength(3);
    expect(row.correct).toBe('C');
  });
});

describe('QTI export — what it refuses and what it says', () => {
  it('refuses a coding question rather than approximating one', () => {
    const qv = version(
      'coding',
      {
        languages: ['python3'],
        limits: { timeSec: 2, memoryKb: 128_000, outputKb: 64 },
        visibleTests: [],
      },
      { hiddenTests: [] },
    );

    const result = qtiExportFragment(qv);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toMatch(/no interaction for it/);
    expect(result.errors[0]?.message).toMatch(/publish the answer key/);
  });

  it('lists exactly the types that implement an export', () => {
    expect(qtiExportableTypes()).toEqual([
      'mcq_single',
      'mcq_multi',
      'true_false',
      'numeric',
      'matching',
      'ordering',
      'essay',
      'file_upload',
      'photo_upload',
      // Pass 15. Implements an export; a MULTI-blank item is then refused by
      // the fragment itself, with the format's reason — see fill-in-blank.test.
      'fill_in_blank',
    ]);
    expect(qtiExportableTypes()).not.toContain('coding');
  });

  it('says what the format cannot carry, per question', () => {
    const withPenalty = qtiExportFragment(
      version('mcq_multi', CHOICES, { correctOptionIds: ['A'] }, 4, 2),
    );
    expect(withPenalty.ok).toBe(true);
    if (!withPenalty.ok) return;

    expect(withPenalty.value.lossy.join(' ')).toMatch(/negative marking/);
    expect(withPenalty.value.lossy.join(' ')).toMatch(/partial credit is a SECTION setting/);
  });

  it('never exports a rubric', () => {
    const essay = qtiExportFragment(version('essay', { wordLimit: 200 }, {}, 10));
    expect(essay.ok).toBe(true);
    if (!essay.ok) return;
    expect(essay.value.lossy.join(' ')).toMatch(/rubric is not exported/);

    const xml = exportItem(version('essay', { wordLimit: 200 }, {}, 10));
    expect(xml.toLowerCase()).not.toContain('rubric');
  });

  it('reports a dropped figure rather than hiding it', () => {
    const fragment = qtiExportFragment(
      version(
        'mcq_single',
        { ...CHOICES, media: { stem: { assetId: 'abc', alt: 'a graph' } } },
        { correctOptionId: 'A' },
      ),
    );
    expect(fragment.ok).toBe(true);
    if (!fragment.ok) return;
    expect(fragment.value.lossy.join(' ')).toMatch(/figure attached to this question is not included/);
  });
});

describe('the package', () => {
  it('writes a manifest that names every item file', () => {
    const manifest = renderManifest({
      identifier: 'MANIFEST-1',
      title: 'Physics bank',
      resources: [
        {
          identifier: 'ITEM-1',
          type: QTI_ITEM_RESOURCE_TYPE,
          href: 'items/ITEM-1.xml',
          files: ['items/ITEM-1.xml'],
        },
      ],
    });

    const parsed = parseXml(manifest);
    expect(parsed.ok).toBe(true);
    expect(manifest).toContain('imsqti_item_xmlv2p1');
    expect(manifest).toContain('items/ITEM-1.xml');
  });

  it('writes an assessmentTest whose draw section is a QTI selection', () => {
    const xml = renderAssessmentTest({
      identifier: 'TEST-1',
      title: 'Mid-term',
      maxTimeSec: 3600,
      navigationMode: 'nonlinear',
      sections: [
        {
          identifier: 'SEC-1',
          title: 'Section A',
          itemIdentifiers: ['ITEM-1', 'ITEM-2', 'ITEM-3'],
          selectCount: 2,
          shuffleItems: true,
          maxTimeSec: 1200,
        },
      ],
      lossy: [],
    });

    expect(parseXml(xml).ok).toBe(true);
    expect(xml).toContain('<selection select="2" withReplacement="false"/>');
    expect(xml).toContain('maxTime="3600"');
    expect(xml).toContain('maxTime="1200"');
    expect(xml).toContain('href="items/ITEM-1.xml"');
  });

  it('puts the manifest first and every item under items/', () => {
    const files = packageFiles({
      manifest: '<manifest/>',
      readme: 'hello',
      items: [{ identifier: 'ITEM-1', xml: '<assessmentItem/>' }],
    });

    expect(files[0]?.path).toBe('imsmanifest.xml');
    expect(files.map((file) => file.path)).toContain('items/ITEM-1.xml');
  });

  it('writes a README that states what is missing', () => {
    const readme = renderPackageReadme({
      title: 'Physics bank',
      itemCount: 3,
      exportedAt: '2026-01-01T00:00:00Z',
      lossy: ['negative marking is a portal policy'],
      skipped: [{ title: 'Reverse a string', reason: 'coding questions have no QTI interaction' }],
    });

    expect(readme).toContain('WHAT IT DOES NOT CARRY');
    expect(readme).toContain('QUESTIONS THAT COULD NOT BE EXPORTED');
    expect(readme).toContain('Reverse a string');
  });
});
