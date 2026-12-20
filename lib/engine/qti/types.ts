import type { PartialCreditPolicy, QuestionTypeKey, ToleranceMode } from '../types';

/**
 * QTI 2.1 ↔ portal types (Pass 13, docs/BUILD-SPEC.md §14).
 *
 * This folder is the MAPPING, and only the mapping: XML text in, portal-shaped
 * questions out, and portal questions back to XML text. It unzips nothing,
 * reads no file and fetches nothing — `lib/services/imports/qti-package.ts` and
 * the worker do the I/O, exactly as `pdf-text.ts` does for Pass 6.
 *
 * Two deliberate consequences of that split:
 *
 *   * every hardening rule for a hostile document (no DTD, no entities, bounded
 *     depth, bounded size) is a PURE function with a unit test, rather than an
 *     option passed to a library we have to trust; and
 *   * a QTI fixture can be mapped, rendered and re-mapped in a millisecond, so
 *     "a supported type round-trips" is an ordinary table-driven test.
 */

/* ---------------------------------------------------------------------------
 * The interaction model
 * ------------------------------------------------------------------------- */

/** QTI response cardinality, as far as this platform needs it. */
export type QtiCardinality = 'single' | 'multiple' | 'ordered';

/** QTI base types this platform reads or writes. */
export type QtiBaseType =
  | 'identifier'
  | 'string'
  | 'integer'
  | 'float'
  | 'pair'
  | 'directedPair'
  | 'file';

/** One choice, order item, or match-set entry. */
export interface QtiChoice {
  identifier: string;
  text: string;
}

/**
 * The interactions this platform can carry.
 *
 * Anything else — hotspot, graphicGapMatch, slider, drawing, gapMatch,
 * associate, positionObject, customInteraction — is UNSUPPORTED and is reported
 * as such (see `QtiFlag`). It is never approximated into one of these: a
 * hotspot silently imported as a four-option multiple choice is a wrong question
 * that looks right, which is the one outcome §8's review screen exists to
 * prevent.
 */
export type QtiInteraction =
  | {
      kind: 'choice';
      /** 1 for a single-answer item; >1 or 0 (unbounded) for multiple. */
      maxChoices: number;
      shuffle: boolean;
      choices: QtiChoice[];
    }
  | { kind: 'order'; shuffle: boolean; choices: QtiChoice[] }
  | {
      kind: 'match';
      /** The left-hand simpleMatchSet: QTI's "source" set. */
      prompts: QtiChoice[];
      /** The right-hand simpleMatchSet: QTI's "target" set. */
      targets: QtiChoice[];
    }
  | { kind: 'textEntry'; expectedLength?: number | undefined }
  | { kind: 'extendedText'; expectedLength?: number | undefined; expectedLines?: number | undefined }
  | { kind: 'inlineChoice'; choices: QtiChoice[] }
  | { kind: 'upload'; mediaType?: string | undefined };

export type QtiInteractionKind = QtiInteraction['kind'];

/** How an item's marks are decided. */
export type QtiResponseProcessing =
  /** The standard `match_correct` template: all-or-nothing against correctResponse. */
  | 'match_correct'
  /** The standard `map_response` template: per-key credit from `<mapping>`. */
  | 'map_response'
  /** A numeric comparison with a tolerance, written out rather than templated. */
  | 'numeric_tolerance'
  /** No machine scoring: a human marks it. */
  | 'manual'
  /** Something else entirely — read, reported, and not relied on. */
  | 'custom';

/** One `<mapEntry>`: credit for a single response value. */
export interface QtiMapEntry {
  mapKey: string;
  mappedValue: number;
}

export interface QtiMapping {
  defaultValue: number;
  lowerBound?: number | undefined;
  upperBound?: number | undefined;
  entries: QtiMapEntry[];
}

/**
 * One `<assessmentItem>`, in the only shape this platform cares about.
 *
 * Both directions use it: `parseAssessmentItem()` produces one from XML and
 * `renderAssessmentItem()` turns one back into XML, so the round-trip test is a
 * statement about ONE model rather than about two serialisers that happen to
 * agree.
 */
export interface QtiItemModel {
  identifier: string;
  title: string;
  /**
   * `assessmentItem/@label`, when this platform wrote the file.
   *
   * QTI cannot express "this is a true/false item rather than a two-option
   * multiple choice", or "this upload wants a photograph rather than a
   * document": both pairs are the same interaction. The label carries our own
   * answer (`portal:type=true_false`) so an export of ours re-imports EXACTLY,
   * and the import falls back to inference for everybody else's files — which is
   * the case that has to work anyway.
   */
  portalType: QuestionTypeKey | null;
  /** The item body's prose, flattened to text. See `flattenBody()`. */
  stemText: string;
  interaction: QtiInteraction;
  cardinality: QtiCardinality;
  baseType: QtiBaseType;
  /**
   * `<correctResponse>` values. `null` means the file declared none — which is
   * a FACT about the document, flagged for the reviewer, never a guess.
   */
  correct: string[] | null;
  mapping?: QtiMapping | undefined;
  /** A numeric item's accepted tolerance, from `<equal>`'s attributes. */
  tolerance?: { mode: ToleranceMode; value: number } | undefined;
  /** The unit a numeric answer is expressed in, when the item states one. */
  unit?: string | undefined;
  /** `MAXSCORE`'s default value, when the item declares one. */
  maxScore: number | null;
  /** `PORTAL_NEGATIVE_MARKS` — our own outcome. Absent in a foreign file. */
  negativeMarks: number | null;
  responseProcessing: QtiResponseProcessing;
}

/* ---------------------------------------------------------------------------
 * What the reviewer is told
 * ------------------------------------------------------------------------- */

/**
 * The QTI-specific draft flags.
 *
 * A SUBSET of `DraftFlag` in lib/contracts, and `tests/unit/qti-package.test.ts`
 * asserts the two agree — the engine may not import Zod, so the alignment is a
 * test rather than a type. It matters more than it looks: a flag the engine
 * emits and the contract does not accept makes `DraftQuestionRow.safeParse()`
 * fail, and `parseRows()` DROPS a row that fails to parse. The question would
 * vanish from the review screen with no error anywhere.
 *
 * None of them BLOCKS by itself. An item this platform cannot represent is
 * mapped to a row that is not a valid question — no options, no key — so the
 * ordinary three-layer validation refuses it and goes on refusing it until a
 * human either rewrites it or excludes it from the import. A separate blocking
 * mechanism would be a second answer to a question the pipeline already
 * answers; these say WHY, which is what a reviewer needs.
 */
export const QTI_FLAGS = [
  'qti_unsupported_interaction',
  'qti_multiple_interactions',
  'qti_no_interaction',
  'qti_markup_simplified',
  'qti_media_dropped',
  'qti_scoring_simplified',
  'qti_stem_long',
  'needs_answer_key',
  'needs_options',
  'ambiguous_answer_key',
] as const;

export type QtiFlag = (typeof QTI_FLAGS)[number];

/**
 * One mapped item, in the TEXT shape the review screen and the shared import
 * pipeline use (lib/contracts' `DraftQuestionRow`).
 *
 * Text-shaped for the Pass 6 reason, which has not changed: the conversion from
 * what a document said into a validated question definition happens in exactly
 * one place — `mapRow()` — and a draft that already carried a parsed answer key
 * would be a second definition of "what a valid question is". A QTI package is
 * the third source to be fed through it.
 */
export interface QtiMappedQuestion {
  ordinal: number;
  sourceNumber: string | null;
  type: QuestionTypeKey;
  stem: string;
  options: string[];
  correct: string;
  prompts: string;
  tolerance: string;
  toleranceMode: string;
  unit: string;
  marks: string;
  negative: string;
  externalRef: string;
  flags: QtiFlag[];
  confidence: number;
  /** Rendered beside the row: what this item was, and what was lost. */
  notes: string[];
}

/* ---------------------------------------------------------------------------
 * Export
 * ------------------------------------------------------------------------- */

/**
 * A portal question, as a handler hands it to the QTI serialiser.
 *
 * `toQtiExport()` on a QuestionTypeHandler returns this: the interaction, the
 * correct response and anything the serialiser cannot work out for itself.
 * Everything a handler does NOT know — the resource identifier, the file name,
 * the manifest — is the caller's.
 */
export interface QtiExportFragment {
  interaction: QtiInteraction;
  cardinality: QtiCardinality;
  baseType: QtiBaseType;
  correct: string[] | null;
  mapping?: QtiMapping | undefined;
  tolerance?: { mode: ToleranceMode; value: number } | undefined;
  unit?: string | undefined;
  responseProcessing: QtiResponseProcessing;
  /**
   * What this export does NOT carry, in the words a human would audit for.
   *
   * Pass 6's inert-security-option rule, applied to a file format: an export
   * that quietly drops a figure or a rubric and says nothing is worse than one
   * that says "the figure is not included". Rendered into the package's
   * README and listed by the API, never swallowed.
   */
  lossy: string[];
}

/** The complete input the serialiser needs for one `<assessmentItem>`. */
export interface QtiExportItem extends QtiExportFragment {
  identifier: string;
  title: string;
  portalType: QuestionTypeKey;
  stemText: string;
  maxMarks: number;
  negativeMarks: number;
}

/** One section of an exported `<assessmentTest>`. */
export interface QtiExportSection {
  identifier: string;
  title: string;
  /** Item resource identifiers, in order. */
  itemIdentifiers: string[];
  /** `<selection select="n">` — a draw rule. Absent for a fixed section. */
  selectCount?: number | undefined;
  shuffleItems: boolean;
  /** Section time limit in seconds, when the exam times sections separately. */
  maxTimeSec?: number | undefined;
  partialCredit?: PartialCreditPolicy | undefined;
}

export interface QtiExportTest {
  identifier: string;
  title: string;
  /** Whole-exam time limit in seconds, when the exam has one. */
  maxTimeSec?: number | undefined;
  /** `navigationMode` / `submissionMode` of the single testPart. */
  navigationMode: 'linear' | 'nonlinear';
  sections: QtiExportSection[];
  lossy: string[];
}

/** One file in the package the service will zip. */
export interface QtiPackageFile {
  path: string;
  content: string;
}
