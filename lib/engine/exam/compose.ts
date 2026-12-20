import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import { createRng, deriveSeed } from '../draw/rng';
import { drawFromPool, optionOrderFor, shuffle } from '../draw/select';
import { resolveExamMode } from '../exam-mode/policy';
import { effectiveMarks } from './validate';
import type {
  ComposedItem,
  ComposedPaper,
  ComposedSection,
  ExamBlueprint,
  SectionBlueprint,
} from './types';

/**
 * Paper composition — the pure heart of exam delivery.
 *
 * Given a blueprint and a seed, produce the exact ordered list of items a
 * candidate will see. The Pass 3 pre-create worker calls this at T−30min and
 * stores the result in attempts.paper_jsonb; nothing here touches I/O, so the
 * same call can be replayed months later to reconstruct a disputed paper.
 *
 * Seed derivation is deliberately per-decision rather than one running stream:
 *
 *   draw:<ruleId>              which questions a draw rule selects
 *   order:<sectionId>          the order of items within a section
 *   options:<questionVersionId> the option order for one question
 *
 * That means editing one part of an exam does not reshuffle the others, and a
 * question keeps the same option order wherever it lands in the paper.
 */

function composeSection(
  section: SectionBlueprint,
  seed: string,
  shuffleQuestions: boolean,
  shuffleOptions: boolean,
  startPosition: number,
): Result<{ section: ComposedSection; nextPosition: number }> {
  const issues: EngineIssue[] = [];
  const sectionMarksOverride = section.scoringPolicy?.marksOverride ?? null;

  /** Items before ordering: (questionVersionId, marks, optionCount, ruleId). */
  const collected: Array<{
    questionVersionId: string;
    maxMarks: number;
    optionCount: number | null;
    ruleId: string;
  }> = [];

  for (const rule of section.rules ?? []) {
    if (rule.kind === 'fixed') {
      collected.push({
        questionVersionId: rule.questionVersionId,
        maxMarks: effectiveMarks(rule.defaultMarks, rule.marksOverride, sectionMarksOverride),
        optionCount: rule.optionCount,
        ruleId: rule.id,
      });
      continue;
    }

    const drawn = drawFromPool(rule.pool, rule.drawCount, deriveSeed(seed, `draw:${rule.id}`));
    if (!isOk(drawn)) {
      issues.push(...drawn.errors.map((e) => issue(`section.${section.id}.rule.${rule.id}.${e.path}`, e.code, e.message)));
      continue;
    }

    for (const candidate of drawn.value) {
      collected.push({
        questionVersionId: candidate.questionVersionId,
        maxMarks: effectiveMarks(candidate.defaultMarks, rule.marksOverride, sectionMarksOverride),
        optionCount: candidate.optionCount,
        ruleId: rule.id,
      });
    }
  }

  if (issues.length > 0) return fail(...issues);

  const ordered = shuffleQuestions
    ? shuffle(collected, createRng(deriveSeed(seed, `order:${section.id}`)))
    : collected;

  const items: ComposedItem[] = [];
  let position = startPosition;

  for (const entry of ordered) {
    const order = optionOrderFor(
      entry.optionCount ?? 0,
      deriveSeed(seed, `options:${entry.questionVersionId}`),
      shuffleOptions,
    );
    if (!isOk(order)) return fail(...order.errors);

    items.push({
      position,
      sectionId: section.id,
      questionVersionId: entry.questionVersionId,
      optionOrder: order.value,
      maxMarks: entry.maxMarks,
      ruleId: entry.ruleId,
    });
    position += 1;
  }

  return ok({
    section: {
      sectionId: section.id,
      ord: section.ord,
      title: section.title,
      durationSec: section.durationSec,
      scoringPolicy: section.scoringPolicy,
      items,
    },
    nextPosition: position,
  });
}

export function composePaper(
  blueprint: ExamBlueprint,
  seed: number | bigint | string,
): Result<ComposedPaper> {
  if (!Array.isArray(blueprint.sections) || blueprint.sections.length === 0) {
    return fail(issue('sections', 'required', 'an exam needs at least one section'));
  }

  const seedKey = String(seed);
  const shuffleQuestions = blueprint.settings?.shuffle?.questions ?? false;
  const shuffleOptions = blueprint.settings?.shuffle?.options ?? false;

  // Sections always run in authored order; only items within them may shuffle.
  const ordered = [...blueprint.sections].sort((a, b) => a.ord - b.ord);

  const sections: ComposedSection[] = [];
  let position = 1;

  for (const section of ordered) {
    const composed = composeSection(section, seedKey, shuffleQuestions, shuffleOptions, position);
    if (!isOk(composed)) return fail(...composed.errors);
    sections.push(composed.value.section);
    position = composed.value.nextPosition;
  }

  const totalItems = sections.reduce((sum, section) => sum + section.items.length, 0);
  const totalMarks =
    Math.round(
      sections.reduce(
        (sum, section) => sum + section.items.reduce((inner, item) => inner + item.maxMarks, 0),
        0,
      ) * 1000,
    ) / 1000;

  return ok({
    examVersionId: blueprint.examVersionId,
    seed: seedKey,
    sections,
    totalItems,
    totalMarks,
    /**
     * Pass 10. The navigation and timing strategy, snapshotted onto the paper.
     *
     * Derived from the settings, so it introduces no randomness: the same seed
     * and the same blueprint still produce the same paper, item for item. It is
     * here so that a paper produced today can be read in three years without
     * also having to read a frozen settings blob that a candidate may not be
     * able to see and a dispute may outlive.
     */
    mode: resolveExamMode(blueprint.settings),
  });
}
