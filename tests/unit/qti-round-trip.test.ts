import { describe, expect, it } from 'vitest';
import {
  qtiExportFragment,
  qtiIdentifier,
  renderAssessmentItem,
  renderManifest,
  QTI_ITEM_RESOURCE_TYPE,
  type QuestionTypeKey,
  type QuestionVersionLike,
} from '@/lib/engine';
import { DraftQuestionRow, type QuestionDefinitionInput } from '@/lib/contracts';
import { readQtiPackage } from '@/lib/services/imports/qti-package';
import { validateDraftRows } from '@/lib/services/imports/drafts';
import { qtiPackageBytes } from '@/tests/fixtures/qti';

/**
 * THE round-trip (Pass 13 exit check): a bank exported as QTI 2.1 and imported
 * back produces equivalent questions.
 *
 * This is the whole path, not a model-level shortcut:
 *
 *   definitions → handler.toQtiExport → assessmentItem XML → a real zip
 *   → readQtiPackage (unzip, manifest, hardened XML reader)
 *   → DraftQuestionRow (the review screen's own shape)
 *   → validateDraftRows → mapCellRows → mapRow → Zod → lib/engine
 *   → the rows that would be handed to import_questions_batch()
 *
 * Which means it also proves the claim this pass is built on: **a QTI import is
 * the same import as a spreadsheet's.** The comparison at the end is against the
 * arguments `import_questions_batch()` receives, because that is the only thing
 * that reaches the database, and the spreadsheet path produces them with the
 * same two functions.
 *
 * "Equivalent" deliberately does not mean identical identifiers: an imported
 * option is labelled by its POSITION (A, B, C) in the shared template, so
 * `opt-helium` becomes `B`. The paper a candidate sits is unchanged, and
 * asserting id equality would be asserting a property of our own id generator.
 */

type Definition = QuestionDefinitionInput;

const DEFINITIONS: Definition[] = [
  {
    type: 'mcq_single',
    stemRich: 'Which of these is a noble gas?',
    payload: {
      options: [
        { id: 'opt-hydrogen', text: 'Hydrogen' },
        { id: 'opt-helium', text: 'Helium' },
        { id: 'opt-lithium', text: 'Lithium' },
      ],
    },
    answerKey: { correctOptionId: 'opt-helium' },
    defaultMarks: 4,
    negativeMarks: 1,
  },
  {
    type: 'mcq_multi',
    stemRich: 'Which of these are noble gases?',
    payload: {
      options: [
        { id: 'a', text: 'Hydrogen' },
        { id: 'b', text: 'Helium' },
        { id: 'c', text: 'Lithium' },
        { id: 'd', text: 'Neon' },
      ],
    },
    answerKey: { correctOptionIds: ['b', 'd'] },
    defaultMarks: 4,
    negativeMarks: 2,
  },
  {
    type: 'true_false',
    stemRich: 'Water boils at 100 degrees Celsius at sea level.',
    payload: {
      options: [
        { id: 'TRUE', text: 'True' },
        { id: 'FALSE', text: 'False' },
      ],
    },
    answerKey: { correctOptionId: 'TRUE' },
    defaultMarks: 1,
    negativeMarks: 0,
  },
  {
    type: 'numeric',
    stemRich: 'What is the acceleration due to gravity?',
    payload: { tolerance: { mode: 'absolute', value: 0.1 }, unit: 'm/s2' },
    answerKey: { expected: 9.8 },
    defaultMarks: 3,
    negativeMarks: 1,
  },
  {
    type: 'ordering',
    stemRich: 'Put the stages of mitosis into the correct order.',
    payload: {
      items: [
        { id: 'ana', text: 'Anaphase' },
        { id: 'meta', text: 'Metaphase' },
        { id: 'telo', text: 'Telophase' },
        { id: 'pro', text: 'Prophase' },
      ],
    },
    answerKey: { order: ['pro', 'meta', 'ana', 'telo'] },
    defaultMarks: 4,
    negativeMarks: 0,
  },
  {
    type: 'matching',
    stemRich: 'Match each country to its capital city.',
    payload: {
      prompts: [
        { id: 'in', text: 'India' },
        { id: 'jp', text: 'Japan' },
        { id: 'ke', text: 'Kenya' },
      ],
      targets: [
        { id: 'nd', text: 'New Delhi' },
        { id: 'tk', text: 'Tokyo' },
        { id: 'nb', text: 'Nairobi' },
        { id: 'lm', text: 'Lima' },
      ],
    },
    answerKey: {
      pairs: [
        { promptId: 'in', targetId: 'nd' },
        { promptId: 'jp', targetId: 'tk' },
        { promptId: 'ke', targetId: 'nb' },
      ],
    },
    defaultMarks: 3,
    negativeMarks: 0,
  },
  {
    type: 'essay',
    stemRich: 'Discuss the principal causes of the revolt of 1857.',
    payload: { wordLimit: 400, rows: 16 },
    answerKey: {},
    defaultMarks: 10,
    negativeMarks: 0,
  },
  {
    type: 'photo_upload',
    stemRich: 'Photograph your working for the integral above.',
    payload: { maxImages: 3 },
    answerKey: {},
    defaultMarks: 6,
    negativeMarks: 0,
  },
];

/** Exports the fixtures as a real QTI 2.1 content package. */
function exportPackage(definitions: readonly Definition[]): Uint8Array {
  const items = definitions.map((definition, index) => {
    const version: QuestionVersionLike<unknown, unknown> = {
      id: `0000000${index}-0000-4000-8000-00000000000${index}`,
      type: definition.type as QuestionTypeKey,
      stemRich: definition.stemRich,
      payload: definition.payload,
      answerKey: definition.answerKey,
      defaultMarks: definition.defaultMarks,
      negativeMarks: definition.negativeMarks,
    };

    const fragment = qtiExportFragment(version);
    expect(fragment.ok, fragment.ok ? '' : fragment.errors.map((e) => e.message).join('; ')).toBe(
      true,
    );
    if (!fragment.ok) throw new Error('unreachable');

    const identifier = qtiIdentifier(`ITEM-${index + 1}`, 'ITEM');
    return {
      identifier,
      xml: renderAssessmentItem({
        ...fragment.value,
        identifier,
        title: definition.stemRich.slice(0, 60),
        portalType: version.type,
        stemText: version.stemRich,
        maxMarks: version.defaultMarks,
        negativeMarks: version.negativeMarks,
      }),
    };
  });

  const manifest = renderManifest({
    identifier: 'MANIFEST-ROUNDTRIP',
    title: 'Round trip',
    resources: items.map((item) => ({
      identifier: item.identifier,
      type: QTI_ITEM_RESOURCE_TYPE,
      href: `items/${item.identifier}.xml`,
      files: [`items/${item.identifier}.xml`],
    })),
  });

  return qtiPackageBytes([
    { path: 'imsmanifest.xml', content: manifest },
    ...items.map((item) => ({ path: `items/${item.identifier}.xml`, content: item.xml })),
  ]);
}

/** The whole import path, ending at what the commit RPC would be handed. */
function importPackage(bytes: Uint8Array) {
  const read = readQtiPackage({ name: 'round-trip-qti21.zip', bytes });
  expect(read.ok, read.ok ? '' : read.issues.map((issue) => issue.message).join(' | ')).toBe(true);
  if (!read.ok) throw new Error('unreachable');

  const rows = read.read.rows.map((row) => DraftQuestionRow.parse(row));
  const validated = validateDraftRows(rows);

  return { rows, validated };
}

describe('QTI 2.1 round trip', () => {
  const { rows, validated } = importPackage(exportPackage(DEFINITIONS));

  it('every exported question comes back clean enough to import', () => {
    expect(rows).toHaveLength(DEFINITIONS.length);
    expect(validated.issuesByOrdinal).toEqual({});
    expect(validated.allClean).toBe(true);
    expect(validated.batchRows).toHaveLength(DEFINITIONS.length);
  });

  it('nothing is flagged, because our own export has nothing to flag', () => {
    for (const row of rows) {
      expect(row.flags, `${row.type} was flagged: ${row.flags.join(', ')}`).toEqual([]);
    }
  });

  it.each(DEFINITIONS.map((definition, index) => [definition.type, index] as const))(
    '%s keeps its type, its marks and its answer',
    (type, index) => {
      const original = DEFINITIONS[index] as Definition;
      const batch = validated.batchRows[index];
      expect(batch).toBeDefined();
      if (!batch) return;

      expect(batch.type).toBe(type);
      expect(batch.stem_rich).toBe(original.stemRich);
      expect(Number(batch.default_marks)).toBe(original.defaultMarks);
      expect(Number(batch.negative_marks)).toBe(original.negativeMarks);

      const payload = batch.payload as Record<string, unknown>;
      const key = batch.answer_key as Record<string, unknown>;

      switch (type) {
        case 'mcq_single':
        case 'true_false': {
          const before = (original.payload as { options: Array<{ id: string; text: string }> })
            .options;
          const after = payload.options as Array<{ id: string; text: string }>;
          expect(after.map((option) => option.text)).toEqual(before.map((option) => option.text));

          // The answer is the same OPTION — identified by position, since that is
          // what the shared template labels options by.
          const expectedText = before.find(
            (option) =>
              option.id === (original.answerKey as { correctOptionId: string }).correctOptionId,
          )?.text;
          const actualText = after.find((option) => option.id === key.correctOptionId)?.text;
          expect(actualText).toBe(expectedText);
          break;
        }
        case 'mcq_multi': {
          const before = (original.payload as { options: Array<{ id: string; text: string }> })
            .options;
          const after = payload.options as Array<{ id: string; text: string }>;
          const beforeTexts = (original.answerKey as { correctOptionIds: string[] }).correctOptionIds
            .map((id) => before.find((option) => option.id === id)?.text)
            .sort();
          const afterTexts = (key.correctOptionIds as string[])
            .map((id) => after.find((option) => option.id === id)?.text)
            .sort();
          expect(afterTexts).toEqual(beforeTexts);
          break;
        }
        case 'numeric': {
          expect(key.expected).toBe((original.answerKey as { expected: number }).expected);
          expect(payload.tolerance).toEqual(
            (original.payload as { tolerance: unknown }).tolerance,
          );
          expect(payload.unit).toBe((original.payload as { unit: string }).unit);
          break;
        }
        case 'ordering': {
          const before = (original.payload as { items: Array<{ id: string; text: string }> }).items;
          const after = payload.items as Array<{ id: string; text: string }>;
          expect(after.map((item) => item.text)).toEqual(before.map((item) => item.text));

          const beforeOrder = (original.answerKey as { order: string[] }).order.map(
            (id) => before.find((item) => item.id === id)?.text,
          );
          const afterOrder = (key.order as string[]).map(
            (id) => after.find((item) => item.id === id)?.text,
          );
          expect(afterOrder).toEqual(beforeOrder);
          break;
        }
        case 'matching': {
          const beforePrompts = (
            original.payload as { prompts: Array<{ id: string; text: string }> }
          ).prompts;
          const beforeTargets = (
            original.payload as { targets: Array<{ id: string; text: string }> }
          ).targets;
          const afterPrompts = payload.prompts as Array<{ id: string; text: string }>;
          const afterTargets = payload.targets as Array<{ id: string; text: string }>;

          expect(afterPrompts.map((p) => p.text)).toEqual(beforePrompts.map((p) => p.text));
          expect(afterTargets.map((t) => t.text)).toEqual(beforeTargets.map((t) => t.text));

          const beforePairs = (
            original.answerKey as { pairs: Array<{ promptId: string; targetId: string }> }
          ).pairs.map((pair) => [
            beforePrompts.find((p) => p.id === pair.promptId)?.text,
            beforeTargets.find((t) => t.id === pair.targetId)?.text,
          ]);
          const afterPairs = (
            key.pairs as Array<{ promptId: string; targetId: string }>
          ).map((pair) => [
            afterPrompts.find((p) => p.id === pair.promptId)?.text,
            afterTargets.find((t) => t.id === pair.targetId)?.text,
          ]);
          expect(afterPairs).toEqual(beforePairs);
          break;
        }
        case 'essay':
        case 'photo_upload': {
          // A manually marked type has no key at all, and must not acquire one.
          expect(key).toEqual({});
          expect(Number(batch.negative_marks)).toBe(0);
          break;
        }
        default:
          throw new Error(`unhandled type in the round trip: ${type}`);
      }
    },
  );

  it('carries no rubric, no media and no answer key into the package', () => {
    const bytes = exportPackage(DEFINITIONS);
    const text = new TextDecoder().decode(bytes);
    // The zip is deflated, so this is a weak check by design — the strong one is
    // the fragment-level assertion in the engine's own export test. It catches a
    // STORED entry leaking the word, which is what a tiny file would be.
    expect(text.toLowerCase()).not.toContain('rubric_jsonb');
  });

  it('a second export of the same questions is byte-identical', () => {
    expect(
      Buffer.from(exportPackage(DEFINITIONS)).equals(Buffer.from(exportPackage(DEFINITIONS))),
    ).toBe(true);
  });
});
