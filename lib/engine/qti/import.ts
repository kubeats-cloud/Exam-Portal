import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type { QuestionTypeKey, ToleranceMode } from '../types';
import type {
  QtiBaseType,
  QtiCardinality,
  QtiChoice,
  QtiFlag,
  QtiInteraction,
  QtiItemModel,
  QtiMappedQuestion,
  QtiMapping,
  QtiResponseProcessing,
} from './types';
import {
  attr,
  childElements,
  collapseWhitespace,
  findElements,
  firstChild,
  firstDescendant,
  isElement,
  parseXml,
  textContent,
  type XmlElement,
  type XmlLimits,
  type XmlNode,
} from './xml';

/**
 * QTI 2.1 → portal questions (Pass 13).
 *
 * Two functions, deliberately separated:
 *
 *   `parseAssessmentItem()`  XML text → the item MODEL. Fails when the document
 *                            is hostile or is not an assessmentItem at all.
 *   `mapQtiItem()`           the model → a draft row. Never fails: an item this
 *                            platform cannot represent becomes a row that says
 *                            so, because a reviewer who can see the question can
 *                            decide what to do with it, and a swallowed item
 *                            cannot be decided about at all.
 *
 * ## Why an unrepresentable item has no "blocking flag"
 *
 * It does not need one. It is mapped to a row with no options and no key, and
 * the three validation layers every import row goes through (`mapRow` → Zod →
 * `lib/engine`) refuse it exactly as they refuse any other incomplete question —
 * with a sentence naming what is missing. The flags below say WHY it is
 * incomplete. The moment the reviewer turns it into a real question, or excludes
 * it from the import, the refusal goes away on its own. A second gate keyed to a
 * flag would need its own rule for when the reviewer has "resolved" it, which is
 * guesswork about a human's intent — the row's own content is not.
 */

/* ---------------------------------------------------------------------------
 * The vocabulary
 * ------------------------------------------------------------------------- */

/** Interactions this platform can carry, with the element name QTI gives them. */
const SUPPORTED_INTERACTIONS = [
  'choiceInteraction',
  'orderInteraction',
  'matchInteraction',
  'textEntryInteraction',
  'extendedTextInteraction',
  'inlineChoiceInteraction',
  'uploadInteraction',
] as const;

/**
 * Interactions QTI defines and this platform does not implement.
 *
 * Listed EXPLICITLY rather than inferred from "anything ending in Interaction",
 * so the reviewer is told what the item actually is ("this is a hotspot
 * question") rather than "unknown element". An interaction QTI adds later falls
 * through to the generic message, which is still honest.
 */
const KNOWN_UNSUPPORTED: Readonly<Record<string, string>> = Object.freeze({
  hotspotInteraction: 'a hotspot question — the candidate clicks a region of an image',
  hottextInteraction: 'a hottext question — the candidate picks words inside a passage',
  gapMatchInteraction: 'a gap-match question — the candidate drags text into gaps',
  graphicGapMatchInteraction: 'a graphic gap-match question',
  graphicOrderInteraction: 'a graphic ordering question',
  graphicAssociateInteraction: 'a graphic association question',
  associateInteraction: 'an association question — the candidate pairs items from one set',
  selectPointInteraction: 'a select-point question — the candidate clicks coordinates',
  positionObjectInteraction: 'a position-object question',
  sliderInteraction: 'a slider question',
  drawingInteraction: 'a drawing question',
  mediaInteraction: 'a media-playback interaction',
  customInteraction: 'a custom interaction defined by the exporting system',
});

/**
 * `endAttemptInteraction` is a BUTTON, not an answer.
 *
 * Counting it would make a perfectly ordinary adaptive-ish item look like a
 * composite one and block it for no reason.
 */
const IGNORED_INTERACTIONS = new Set(['endAttemptInteraction']);

/** Elements whose presence means the body carried more than prose. */
const MEDIA_ELEMENTS = new Set(['img', 'object', 'math', 'svg', 'video', 'audio', 'picture']);
const STRUCTURAL_ELEMENTS = new Set(['table', 'thead', 'tbody', 'tr', 'td', 'th', 'ol', 'ul']);

/** Elements after which a line break belongs when prose is flattened. */
/**
 * Table cells. A table flattened without them reads
 * "TimeVelocity", which is worse than useless to the reviewer checking whether
 * the text survived.
 */
const SPACED_ELEMENTS = new Set(['td', 'th']);

const BLOCK_ELEMENTS = new Set([
  'p',
  'div',
  'br',
  'li',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'pre',
]);

/** Option letters the shared import template carries. */
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;
export const MAX_QTI_CHOICES = LETTERS.length;

/* ---------------------------------------------------------------------------
 * Parsing one assessmentItem
 * ------------------------------------------------------------------------- */

/**
 * Whether a parse failure was a SECURITY refusal rather than a bad file.
 *
 * The two are handled completely differently by the caller: a malformed item is
 * one unreadable question in a package that may hold fifty good ones, while a
 * DOCTYPE, an entity reference or an XInclude means the package is refused
 * whole and nothing in it is read. Deciding that in the engine keeps the rule
 * next to the code that enforces it.
 */
export function isXmlSecurityRefusal(errors: readonly EngineIssue[]): boolean {
  return errors.some((error) => error.code === 'not_allowed' && error.path.startsWith('xml'));
}

export function parseAssessmentItem(
  xml: string,
  limits?: XmlLimits,
): Result<QtiItemModel> {
  const parsed = limits === undefined ? parseXml(xml) : parseXml(xml, limits);
  if (!isOk(parsed)) return fail(...parsed.errors);

  const root = parsed.value;
  if (root.local !== 'assessmentItem') {
    return fail(
      issue(
        'assessmentItem',
        'invalid_type',
        `this file's root element is <${root.name}>, not <assessmentItem>`,
      ),
    );
  }

  const body = firstChild(root, 'itemBody');
  if (body === null) {
    return fail(issue('itemBody', 'required', 'this assessmentItem has no <itemBody>'));
  }

  const found = findInteractions(body);
  const interaction = found.supported[0] ?? null;

  const label = parsePortalLabel(attr(root, 'label'));
  const declarations = childElements(root, 'responseDeclaration');
  const responseIdentifier =
    interaction === null ? null : attr(interaction, 'responseIdentifier');
  const declaration =
    declarations.find((d) => attr(d, 'identifier') === responseIdentifier) ?? declarations[0] ?? null;

  const cardinality = readCardinality(declaration);
  const baseType = readBaseType(declaration);

  const model: QtiItemModel = {
    identifier: (attr(root, 'identifier') ?? '').trim(),
    title: (attr(root, 'title') ?? '').trim(),
    portalType: label.type,
    stemText: flattenBody(body, found.all),
    interaction:
      interaction === null
        ? { kind: 'extendedText' }
        : readInteraction(interaction, cardinality),
    cardinality,
    baseType,
    correct: readCorrectResponse(declaration),
    maxScore: readOutcomeValue(root, 'MAXSCORE'),
    negativeMarks: readOutcomeValue(root, 'PORTAL_NEGATIVE_MARKS'),
    responseProcessing: readResponseProcessingKind(root),
  };

  const mapping = readMapping(declaration);
  if (mapping !== null) model.mapping = mapping;

  const tolerance = readTolerance(root);
  if (tolerance !== null) model.tolerance = tolerance;

  const unit = label.unit ?? readUnit(root);
  if (unit !== null) model.unit = unit;

  // Carried on the model so the mapper can report them without re-walking the
  // document. Attached rather than returned separately because they are facts
  // about this item, and every caller that wants one wants the other.
  INTERACTION_REPORT.set(model, {
    supportedCount: found.supported.length,
    unsupported: found.unsupported,
    hasMedia: found.hasMedia,
    hasStructure: found.hasStructure,
  });

  return ok(model);
}

interface InteractionReport {
  supportedCount: number;
  unsupported: string[];
  hasMedia: boolean;
  hasStructure: boolean;
}

/**
 * A side table rather than a field on `QtiItemModel`.
 *
 * The model is the thing the EXPORT renders too, and an export has no "what the
 * source document also contained" to put here. Keeping the two apart means
 * `renderAssessmentItem(mapQtiItem(...))` cannot accidentally depend on a field
 * only the import can fill in — which is what makes the round-trip test honest.
 */
const INTERACTION_REPORT = new WeakMap<QtiItemModel, InteractionReport>();

function reportFor(model: QtiItemModel): InteractionReport {
  return (
    INTERACTION_REPORT.get(model) ?? {
      supportedCount: 1,
      unsupported: [],
      hasMedia: false,
      hasStructure: false,
    }
  );
}

interface FoundInteractions {
  supported: XmlElement[];
  unsupported: string[];
  all: Set<XmlElement>;
  hasMedia: boolean;
  hasStructure: boolean;
}

function findInteractions(body: XmlElement): FoundInteractions {
  const supported: XmlElement[] = [];
  const unsupported: string[] = [];
  const all = new Set<XmlElement>();
  let hasMedia = false;
  let hasStructure = false;

  const stack: XmlElement[] = [body];
  let visited = 0;

  while (stack.length > 0 && visited < 20_000) {
    const current = stack.shift() as XmlElement;
    visited += 1;

    if (MEDIA_ELEMENTS.has(current.local)) hasMedia = true;
    if (STRUCTURAL_ELEMENTS.has(current.local)) hasStructure = true;

    if ((SUPPORTED_INTERACTIONS as readonly string[]).includes(current.local)) {
      supported.push(current);
      all.add(current);
      // An interaction's own children are its choices, not the item's prose.
      continue;
    }

    if (current.local.endsWith('Interaction') && !IGNORED_INTERACTIONS.has(current.local)) {
      unsupported.push(current.local);
      all.add(current);
      continue;
    }

    if (IGNORED_INTERACTIONS.has(current.local)) {
      all.add(current);
      continue;
    }

    for (const child of current.children) if (isElement(child)) stack.push(child);
  }

  return { supported, unsupported, all, hasMedia, hasStructure };
}

/**
 * The item's prose, with the interactions taken out and the markup flattened.
 *
 * `stemRich` is rendered as TEXT by `QuestionView` (React escapes it), so
 * importing XHTML as-is would show a candidate the angle brackets. Flattening is
 * therefore not a shortcut — it is what the destination column holds. What is
 * lost (tables, emphasis, images, MathML) is FLAGGED, which is the difference
 * between a lossy import and a silent one.
 *
 * An interaction's own `<prompt>` IS part of the question and is kept: it is
 * where most QTI authors write "choose one of the following".
 */
function flattenBody(body: XmlElement, interactions: ReadonlySet<XmlElement>): string {
  const parts: string[] = [];

  const walk = (node: XmlNode): void => {
    if (!isElement(node)) {
      parts.push(node.text);
      return;
    }
    if (interactions.has(node)) {
      const prompt = firstChild(node, 'prompt');
      if (prompt !== null) {
        parts.push('\n');
        for (const child of prompt.children) walk(child);
        parts.push('\n');
      }
      return;
    }
    if (MEDIA_ELEMENTS.has(node.local)) {
      // The alt text is the only part of a picture a text column can hold, and
      // it is better than nothing for a reviewer deciding what to re-attach.
      const alt = attr(node, 'alt');
      if (alt !== null && alt.trim() !== '') parts.push(` [image: ${alt.trim()}] `);
      return;
    }
    const block = BLOCK_ELEMENTS.has(node.local);
    if (block) parts.push('\n');
    else if (SPACED_ELEMENTS.has(node.local)) parts.push(' ');
    for (const child of node.children) walk(child);
    if (block) parts.push('\n');
    else if (SPACED_ELEMENTS.has(node.local)) parts.push(' ');
  };

  for (const child of body.children) walk(child);

  return collapseWhitespace(parts.join('')).replace(/\n{3,}/g, '\n\n');
}

/**
 * `assessmentItem/@label`, when this platform wrote the file.
 *
 * A tiny `key=value;key=value` list under one `portal:` prefix, because QTI has
 * no place for the two facts the format cannot express: which of two portal
 * types an interaction means, and the UNIT a numeric answer is given in. Both
 * are read back on a re-import and both are ignored by every other system, which
 * is what `label` is for ("a human-readable label", unconstrained in content).
 *
 * Nothing SECURITY-bearing is ever read from here, and nothing that changes
 * marks: a forged label can pick a different portal type for an interaction that
 * already supports it, which is a decision the reviewer sees on screen and
 * confirms before anything is written.
 */
export function parsePortalLabel(label: string | null): {
  type: QuestionTypeKey | null;
  unit: string | null;
} {
  if (label === null || !label.trim().startsWith('portal:')) return { type: null, unit: null };

  const body = label.trim().slice('portal:'.length);
  const fields = new Map<string, string>();
  for (const part of body.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    fields.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }

  const type = fields.get('type') ?? null;
  const unit = fields.get('unit') ?? null;
  return {
    type: type !== null && /^[a-z_]{1,32}$/.test(type) ? (type as QuestionTypeKey) : null,
    unit: unit !== null && unit !== '' ? unit.slice(0, 32) : null,
  };
}

/** The label this platform writes, for `renderAssessmentItem()`. */
export function buildPortalLabel(type: QuestionTypeKey, unit?: string | undefined): string {
  const unitPart = unit === undefined || unit === '' ? '' : `;unit=${unit.replace(/[;]/g, ' ')}`;
  return `portal:type=${type}${unitPart}`.slice(0, 256);
}

function readCardinality(declaration: XmlElement | null): QtiCardinality {
  const raw = declaration === null ? null : attr(declaration, 'cardinality');
  if (raw === 'multiple') return 'multiple';
  if (raw === 'ordered') return 'ordered';
  return 'single';
}

function readBaseType(declaration: XmlElement | null): QtiBaseType {
  const raw = (declaration === null ? null : attr(declaration, 'baseType')) ?? 'identifier';
  const known: readonly string[] = [
    'identifier',
    'string',
    'integer',
    'float',
    'pair',
    'directedPair',
    'file',
  ];
  return (known.includes(raw) ? raw : 'identifier') as QtiBaseType;
}

function readChoices(parent: XmlElement, local: string): QtiChoice[] {
  return childElements(parent, local)
    .map((choice) => ({
      identifier: (attr(choice, 'identifier') ?? '').trim(),
      text: textContent(choice, 2_000),
    }))
    .filter((choice) => choice.identifier !== '');
}

function readInteraction(element: XmlElement, cardinality: QtiCardinality): QtiInteraction {
  const shuffle = attr(element, 'shuffle') === 'true';

  switch (element.local) {
    case 'choiceInteraction': {
      const declared = Number.parseInt(attr(element, 'maxChoices') ?? '1', 10);
      // QTI's default is 1. A `multiple` declaration with no maxChoices means
      // "as many as you like", which is 0 in QTI's own vocabulary.
      const maxChoices = Number.isFinite(declared)
        ? declared
        : cardinality === 'single'
          ? 1
          : 0;
      return {
        kind: 'choice',
        maxChoices: cardinality === 'single' ? 1 : maxChoices,
        shuffle,
        choices: readChoices(element, 'simpleChoice'),
      };
    }
    case 'orderInteraction':
      return { kind: 'order', shuffle, choices: readChoices(element, 'simpleChoice') };
    case 'matchInteraction': {
      const sets = childElements(element, 'simpleMatchSet');
      return {
        kind: 'match',
        prompts: sets[0] === undefined ? [] : readChoices(sets[0], 'simpleAssociableChoice'),
        targets: sets[1] === undefined ? [] : readChoices(sets[1], 'simpleAssociableChoice'),
      };
    }
    case 'inlineChoiceInteraction':
      return { kind: 'inlineChoice', choices: readChoices(element, 'inlineChoice') };
    case 'extendedTextInteraction': {
      const expectedLength = numberAttr(element, 'expectedLength');
      const expectedLines = numberAttr(element, 'expectedLines');
      return {
        kind: 'extendedText',
        ...(expectedLength === null ? {} : { expectedLength }),
        ...(expectedLines === null ? {} : { expectedLines }),
      };
    }
    case 'uploadInteraction': {
      const mediaType = attr(element, 'type');
      return { kind: 'upload', ...(mediaType === null ? {} : { mediaType }) };
    }
    case 'textEntryInteraction':
    default: {
      const expectedLength = numberAttr(element, 'expectedLength');
      return { kind: 'textEntry', ...(expectedLength === null ? {} : { expectedLength }) };
    }
  }
}

function numberAttr(element: XmlElement, name: string): number | null {
  const raw = attr(element, name);
  if (raw === null) return null;
  const value = Number(raw.trim());
  return Number.isFinite(value) ? value : null;
}

function readCorrectResponse(declaration: XmlElement | null): string[] | null {
  if (declaration === null) return null;
  const correct = firstChild(declaration, 'correctResponse');
  if (correct === null) return null;

  const values = childElements(correct, 'value').map((value) => textContent(value, 2_000));
  return values.length === 0 ? null : values;
}

function readMapping(declaration: XmlElement | null): QtiMapping | null {
  if (declaration === null) return null;
  const mapping = firstChild(declaration, 'mapping');
  if (mapping === null) return null;

  const entries = childElements(mapping, 'mapEntry')
    .map((entry) => ({
      mapKey: (attr(entry, 'mapKey') ?? '').trim(),
      mappedValue: Number(attr(entry, 'mappedValue') ?? '0'),
    }))
    .filter((entry) => entry.mapKey !== '' && Number.isFinite(entry.mappedValue));

  const lowerBound = numberAttr(mapping, 'lowerBound');
  const upperBound = numberAttr(mapping, 'upperBound');
  const defaultValue = numberAttr(mapping, 'defaultValue');

  return {
    defaultValue: defaultValue ?? 0,
    ...(lowerBound === null ? {} : { lowerBound }),
    ...(upperBound === null ? {} : { upperBound }),
    entries,
  };
}

function readOutcomeValue(root: XmlElement, identifier: string): number | null {
  for (const declaration of childElements(root, 'outcomeDeclaration')) {
    if (attr(declaration, 'identifier') !== identifier) continue;
    const value = firstDescendant(declaration, 'value');
    if (value === null) continue;
    const parsed = Number(textContent(value, 64));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function readResponseProcessingKind(root: XmlElement): QtiResponseProcessing {
  const processing = firstChild(root, 'responseProcessing');
  if (processing === null) return 'manual';

  const template = attr(processing, 'template') ?? '';
  if (template.endsWith('match_correct')) return 'match_correct';
  if (template.endsWith('map_response') || template.endsWith('map_response_point')) {
    return 'map_response';
  }
  if (processing.children.length === 0) return 'manual';
  if (findElements(processing, 'equal', 2).length > 0) return 'numeric_tolerance';
  return 'custom';
}

/**
 * A numeric item's tolerance, from the `<equal>` its response processing uses.
 *
 * QTI writes `tolerance="0.1 0.1"` — a lower and an upper bound. The portal has
 * ONE symmetric tolerance, so an asymmetric pair is taken at its WIDER end and
 * flagged: narrowing it would fail candidates the source paper would have
 * passed, which is the error that matters in that direction.
 */
function readTolerance(root: XmlElement): { mode: ToleranceMode; value: number } | null {
  const processing = firstChild(root, 'responseProcessing');
  if (processing === null) return null;

  for (const equal of findElements(processing, 'equal', 8)) {
    const raw = attr(equal, 'tolerance');
    if (raw === null) continue;

    const parts = raw
      .trim()
      .split(/\s+/)
      .map((part) => Number(part))
      .filter((part) => Number.isFinite(part) && part >= 0);
    if (parts.length === 0) continue;

    const mode: ToleranceMode =
      (attr(equal, 'toleranceMode') ?? 'absolute') === 'relative' ? 'relative' : 'absolute';
    return { mode, value: Math.max(...parts) };
  }

  return null;
}

/** `<printedVariable>`-style units are rare; the common form is an attribute. */
function readUnit(root: XmlElement): string | null {
  const body = firstChild(root, 'itemBody');
  if (body === null) return null;
  for (const entry of findElements(body, 'textEntryInteraction', 4)) {
    const unit = attr(entry, 'unit') ?? attr(entry, 'data-unit');
    if (unit !== null && unit.trim() !== '') return unit.trim().slice(0, 32);
  }
  return null;
}

/* ---------------------------------------------------------------------------
 * The model → a draft row
 * ------------------------------------------------------------------------- */

const UNSUPPORTED_NOTE =
  'This platform cannot represent it. Rewrite it as one of the supported types using the ' +
  'fields below, or exclude it from this import — it will not be written either way until ' +
  'you confirm.';

export function mapQtiItem(model: QtiItemModel, ordinal: number): QtiMappedQuestion {
  const report = reportFor(model);
  const flags = new Set<QtiFlag>();
  const notes: string[] = [];

  const row: QtiMappedQuestion = {
    ordinal,
    sourceNumber: model.identifier === '' ? null : model.identifier.slice(0, 16),
    type: 'mcq_single',
    stem: model.stemText,
    options: [],
    correct: '',
    prompts: '',
    tolerance: '',
    toleranceMode: '',
    unit: '',
    marks: model.maxScore === null ? '' : String(model.maxScore),
    negative: model.negativeMarks === null ? '' : String(model.negativeMarks),
    externalRef: model.identifier === '' ? '' : model.identifier.slice(0, 120),
    flags: [],
    confidence: 0,
    notes,
  };

  if (model.title !== '' && model.title !== model.stemText) {
    notes.push(`Title in the package: “${model.title}”.`);
  }

  // --- what the document also contained ---------------------------------------
  if (report.unsupported.length > 0) {
    flags.add('qti_unsupported_interaction');
    const described = report.unsupported
      .map((name) => KNOWN_UNSUPPORTED[name] ?? `a <${name}>, which this importer does not read`)
      .join('; ');
    notes.push(`This item is ${described}. ${UNSUPPORTED_NOTE}`);
  }

  if (report.supportedCount > 1) {
    flags.add('qti_multiple_interactions');
    notes.push(
      `This item asks ${report.supportedCount} separate questions in one body. A portal ` +
        'question holds one answer, so only the first is mapped — split the rest out by hand ' +
        'or exclude this row.',
    );
  }

  if (report.hasMedia) {
    flags.add('qti_media_dropped');
    notes.push(
      'The original carries a picture, formula or media object. Images are not imported: ' +
        'upload the figure and reference it in the Figure field after the import.',
    );
  }

  if (report.hasStructure) {
    flags.add('qti_markup_simplified');
    notes.push(
      'The original used a table or a list. The text has been flattened — check it reads ' +
        'correctly.',
    );
  }

  if (model.stemText.length > 2_000) {
    flags.add('qti_stem_long');
    notes.push(
      `The question text is ${model.stemText.length} characters; a portal stem holds 2,000. ` +
        'Shorten it before importing.',
    );
  }

  if (report.supportedCount === 0 && report.unsupported.length === 0) {
    flags.add('qti_no_interaction');
    notes.push(
      'No interaction was found in this item — there is nothing for a candidate to answer. ' +
        UNSUPPORTED_NOTE,
    );
    row.flags = [...flags];
    row.confidence = 10;
    return row;
  }

  if (report.unsupported.length > 0 && report.supportedCount === 0) {
    row.flags = [...flags];
    row.confidence = 10;
    return row;
  }

  // --- the interaction ---------------------------------------------------------
  switch (model.interaction.kind) {
    case 'choice':
    case 'inlineChoice':
      applyChoice(row, model, flags, notes);
      break;
    case 'order':
      applyOrdering(row, model, flags, notes);
      break;
    case 'match':
      applyMatching(row, model, flags, notes);
      break;
    case 'textEntry':
      applyTextEntry(row, model, flags, notes);
      break;
    case 'extendedText':
      row.type = 'essay';
      row.negative = '0';
      notes.push('An extended-text answer: imported as an essay, marked by a person.');
      break;
    case 'upload':
      row.type = uploadType(model);
      row.negative = '0';
      notes.push(
        row.type === 'photo_upload'
          ? 'An upload of an image: imported as a photo answer, marked by a person.'
          : 'A file upload: imported as a file answer, marked by a person.',
      );
      break;
  }

  // --- scoring ------------------------------------------------------------------
  if (model.responseProcessing === 'custom') {
    flags.add('qti_scoring_simplified');
    notes.push(
      'This item scores itself with its own response-processing rules, which are not ' +
        'imported. Its marks come from MAXSCORE and its correct answer; check the marking ' +
        'is what you expect.',
    );
  }

  if (model.maxScore === null) {
    notes.push('The package did not state a mark for this question; it defaults to 1.');
  }

  row.flags = [...flags];
  row.confidence = confidenceOf(row, flags);
  return row;
}

function uploadType(model: QtiItemModel): QuestionTypeKey {
  if (model.portalType === 'photo_upload' || model.portalType === 'file_upload') {
    return model.portalType;
  }
  const mediaType =
    model.interaction.kind === 'upload' ? (model.interaction.mediaType ?? '') : '';
  return mediaType.startsWith('image/') ? 'photo_upload' : 'file_upload';
}

/** True/False, however the exporting system spelled it. */
function looksTrueFalse(choices: readonly QtiChoice[]): boolean {
  if (choices.length !== 2) return false;
  const texts = choices.map((choice) => choice.text.trim().toLowerCase());
  return (
    (texts[0] === 'true' && texts[1] === 'false') || (texts[0] === 'false' && texts[1] === 'true')
  );
}

function applyChoice(
  row: QtiMappedQuestion,
  model: QtiItemModel,
  flags: Set<QtiFlag>,
  notes: string[],
): void {
  const interaction = model.interaction;
  const choices =
    interaction.kind === 'choice' || interaction.kind === 'inlineChoice' ? interaction.choices : [];
  const multiple =
    model.cardinality === 'multiple' ||
    (interaction.kind === 'choice' && interaction.maxChoices !== 1);

  row.type = multiple
    ? 'mcq_multi'
    : model.portalType === 'true_false' || looksTrueFalse(choices)
      ? 'true_false'
      : 'mcq_single';

  const kept = takeChoices(choices, flags, notes, 'option');
  row.options = kept.map((choice) => choice.text);

  const letters = lettersFor(model.correct, kept);
  if (letters.missing.length > 0) {
    flags.add('ambiguous_answer_key');
    notes.push(
      `The answer key names ${letters.missing.join(', ')}, which is not among the options that ` +
        'were imported.',
    );
  }

  if (letters.letters.length === 0) {
    flags.add('needs_answer_key');
  } else if (!multiple && letters.letters.length > 1) {
    flags.add('ambiguous_answer_key');
    notes.push('More than one answer was declared for a single-answer item.');
  }

  row.correct = letters.letters.join(',');

  if (kept.length < 2) flags.add('needs_options');
}

function applyOrdering(
  row: QtiMappedQuestion,
  model: QtiItemModel,
  flags: Set<QtiFlag>,
  notes: string[],
): void {
  row.type = 'ordering';
  const choices = model.interaction.kind === 'order' ? model.interaction.choices : [];
  const kept = takeChoices(choices, flags, notes, 'item');
  row.options = kept.map((choice) => choice.text);

  const letters = lettersFor(model.correct, kept);
  row.correct = letters.letters.join(',');

  if (letters.letters.length === 0) flags.add('needs_answer_key');
  if (kept.length < 2) flags.add('needs_options');
  if (letters.missing.length > 0) {
    flags.add('ambiguous_answer_key');
    notes.push(`The declared order names ${letters.missing.join(', ')}, which is not an item.`);
  }
}

/**
 * matching. QTI's correct response is a set of `directedPair` values —
 * "PROMPT TARGET" — and the portal's cell format is one target letter per
 * prompt, IN PROMPT ORDER. The conversion is the whole of the work here.
 */
function applyMatching(
  row: QtiMappedQuestion,
  model: QtiItemModel,
  flags: Set<QtiFlag>,
  notes: string[],
): void {
  row.type = 'matching';
  const interaction = model.interaction;
  const prompts = interaction.kind === 'match' ? interaction.prompts : [];
  const targets = interaction.kind === 'match' ? interaction.targets : [];

  const keptTargets = takeChoices(targets, flags, notes, 'target');
  row.options = keptTargets.map((choice) => choice.text);

  const keptPrompts = prompts.slice(0, 20);
  if (prompts.length > keptPrompts.length) {
    notes.push(`Only the first ${keptPrompts.length} prompts were imported.`);
  }
  // The prompts cell is split on "|" and on line breaks, so neither may survive
  // inside a prompt's own text.
  row.prompts = keptPrompts
    .map((prompt) => prompt.text.replace(/[|\r\n]+/g, ' / ').trim())
    .join('|');

  const byPrompt = new Map<string, string[]>();
  for (const value of model.correct ?? []) {
    const [left = '', right = ''] = value.trim().split(/\s+/, 2);
    if (left === '' || right === '') continue;
    // A directedPair may be written either way round by a careless exporter;
    // decide by which side is a known prompt.
    const promptFirst = keptPrompts.some((prompt) => prompt.identifier === left);
    const promptId = promptFirst ? left : right;
    const targetId = promptFirst ? right : left;
    const existing = byPrompt.get(promptId) ?? [];
    existing.push(targetId);
    byPrompt.set(promptId, existing);
  }

  const letters: string[] = [];
  let unmatched = 0;

  for (const prompt of keptPrompts) {
    const targetIds = byPrompt.get(prompt.identifier) ?? [];
    if (targetIds.length === 0) {
      unmatched += 1;
      continue;
    }
    if (targetIds.length > 1) {
      flags.add('ambiguous_answer_key');
      notes.push(
        `“${prompt.text.slice(0, 40)}” is paired with ${targetIds.length} targets; this ` +
          'platform allows one target per prompt.',
      );
    }
    const index = keptTargets.findIndex((target) => target.identifier === targetIds[0]);
    if (index === -1) {
      unmatched += 1;
      continue;
    }
    letters.push(LETTERS[index] as string);
  }

  row.correct = letters.join(',');

  if (unmatched > 0) {
    flags.add('needs_answer_key');
    notes.push(`${unmatched} prompt${unmatched === 1 ? ' has' : 's have'} no declared answer.`);
  }
  if (keptPrompts.length < 2 || keptTargets.length < 2) flags.add('needs_options');
}

function applyTextEntry(
  row: QtiMappedQuestion,
  model: QtiItemModel,
  flags: Set<QtiFlag>,
  notes: string[],
): void {
  const numeric = model.baseType === 'float' || model.baseType === 'integer';

  if (!numeric) {
    /**
     * A short free-text answer — `fill_in_blank` since Pass 15.
     *
     * Until Pass 15 this platform had no exact-text type, and the item was
     * flagged as unsupported with its expected answer preserved in a note,
     * because converting it into an ESSAY would have moved an auto-marked
     * question onto a marker's desk and changed when the candidate got a
     * result. That reasoning stands; what changed is that there is now a type
     * that means the same thing, so the conversion is faithful rather than an
     * approximation.
     *
     * ## The accepted answers
     *
     * `correctResponse` holds them, and a `<mapping>` may hold more — QTI's own
     * way of saying "any of these earns the mark". Both are read, deduplicated,
     * and written into `correct` as one `;`-separated group, which is the
     * shared template's format for a single gap.
     *
     * ## Where the gap goes
     *
     * QTI puts the interaction INLINE in the item body, but the body is
     * flattened to prose for the review screen and the interaction element is
     * skipped — so the position is not recoverable here. The marker is
     * therefore appended and the note says so, because a reviewer moving
     * `[[1]]` to the right place in a sentence they can see is a ten-second
     * job, and a gap silently landing mid-sentence in the wrong clause is not
     * something they would catch.
     */
    row.type = 'fill_in_blank';

    const accepted: string[] = [];
    const seen = new Set<string>();
    for (const value of [
      ...(model.correct ?? []),
      ...(model.mapping?.entries ?? [])
        .filter((entry) => entry.mappedValue > 0)
        .map((entry) => entry.mapKey),
    ]) {
      const cleaned = collapseWhitespace(value).trim();
      // `;` is the template's own separator between alternatives, so an answer
      // containing one would silently become two. Dropped with a note rather
      // than mangled.
      if (cleaned === '' || cleaned.includes(';')) continue;
      const dedupe = cleaned.toLowerCase();
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      accepted.push(cleaned);
    }

    row.correct = accepted.join('; ');
    // A fill-in-the-blank item is auto-marked, and QTI carries no penalty.
    row.negative = row.negative === '' ? '0' : row.negative;

    if (!row.stem.includes('[[1]]')) {
      row.stem = `${row.stem.trimEnd()} [[1]]`.trim();
      notes.push(
        'A fill-in-the-blank question. QTI places the gap inside the sentence, but the body is ' +
          'flattened to plain text here, so [[1]] has been added at the END — move it to where ' +
          'the gap belongs.',
      );
    }

    if (accepted.length === 0) {
      flags.add('needs_answer_key');
      notes.push('The package did not state an accepted answer for this gap.');
    } else {
      notes.push(
        `Accepted: ${accepted.map((value) => `“${value}”`).join(', ')}. Answers are ` +
          'matched after trimming, ignoring capitalisation and collapsing repeated spaces; ' +
          'change that in the question bank after importing if this gap needs to be exact.',
      );
    }

    const dropped = (model.correct ?? []).filter((value) => value.includes(';'));
    if (dropped.length > 0) {
      flags.add('ambiguous_answer_key');
      notes.push(
        `${dropped.length} accepted answer${dropped.length === 1 ? '' : 's'} contained a ` +
          'semicolon, which separates alternatives in this template, and could not be carried. ' +
          'Add it by hand after importing.',
      );
    }

    return;
  }

  row.type = 'numeric';
  const expected = (model.correct ?? [])[0] ?? '';
  row.correct = expected.trim();
  if (row.correct === '') flags.add('needs_answer_key');

  if (model.tolerance !== undefined) {
    row.tolerance = String(model.tolerance.value);
    row.toleranceMode = model.tolerance.mode;
  }
  if (model.unit !== undefined) row.unit = model.unit;

  if ((model.correct ?? []).length > 1) {
    flags.add('ambiguous_answer_key');
    notes.push(
      `The package accepts ${(model.correct ?? []).length} different numbers; only the first ` +
        'is imported. Widen the tolerance instead if they are all meant to pass.',
    );
  }
}

/** Trims a choice list to what the shared import template can carry. */
function takeChoices(
  choices: readonly QtiChoice[],
  flags: Set<QtiFlag>,
  notes: string[],
  noun: string,
): QtiChoice[] {
  const kept = choices.slice(0, MAX_QTI_CHOICES).map((choice) => ({
    identifier: choice.identifier,
    text: collapseWhitespace(choice.text).replace(/\n+/g, ' '),
  }));

  if (choices.length > MAX_QTI_CHOICES) {
    flags.add('qti_scoring_simplified');
    notes.push(
      `This item has ${choices.length} ${noun}s; the import carries ${MAX_QTI_CHOICES}. ` +
        `The rest were not imported: ${choices
          .slice(MAX_QTI_CHOICES)
          .map((choice) => choice.text.slice(0, 40))
          .join('; ')}`,
    );
  }

  if (kept.some((choice) => choice.text === '')) {
    notes.push(`One ${noun} has no text in the package — fill it in or remove it.`);
  }

  return kept;
}

/** Correct-response identifiers → the option letters the template uses. */
function lettersFor(
  correct: readonly string[] | null,
  choices: readonly QtiChoice[],
): { letters: string[]; missing: string[] } {
  const letters: string[] = [];
  const missing: string[] = [];

  for (const value of correct ?? []) {
    const trimmed = value.trim();
    if (trimmed === '') continue;
    const index = choices.findIndex((choice) => choice.identifier === trimmed);
    if (index === -1) {
      missing.push(trimmed);
      continue;
    }
    letters.push(LETTERS[index] as string);
  }

  return { letters, missing };
}

/**
 * How cleanly this item came out. ADVISORY ONLY — it gates nothing, exactly as
 * the PDF path's score gates nothing (Pass 6). A 100 is still read by a human.
 */
function confidenceOf(row: QtiMappedQuestion, flags: ReadonlySet<QtiFlag>): number {
  let score = 100;
  if (flags.has('qti_unsupported_interaction')) score -= 70;
  if (flags.has('qti_multiple_interactions')) score -= 40;
  if (flags.has('needs_answer_key')) score -= 40;
  if (flags.has('needs_options')) score -= 30;
  if (flags.has('ambiguous_answer_key')) score -= 20;
  if (flags.has('qti_scoring_simplified')) score -= 10;
  if (flags.has('qti_markup_simplified')) score -= 10;
  if (flags.has('qti_media_dropped')) score -= 10;
  if (flags.has('qti_stem_long')) score -= 10;
  if (row.stem.trim() === '') score -= 30;
  return Math.max(0, Math.min(100, score));
}

/* ---------------------------------------------------------------------------
 * The manifest
 * ------------------------------------------------------------------------- */

export interface QtiManifestResource {
  identifier: string;
  type: string;
  href: string;
  /** Every file the resource declares, so a reader knows what the package uses. */
  files: string[];
  dependencies: string[];
}

export interface QtiManifest {
  identifier: string;
  resources: QtiManifestResource[];
}

/** An `imsmanifest.xml`, read for the item files it points at. */
export function parseManifest(xml: string, limits?: XmlLimits): Result<QtiManifest> {
  const parsed = limits === undefined ? parseXml(xml) : parseXml(xml, limits);
  if (!isOk(parsed)) return fail(...parsed.errors);

  const root = parsed.value;
  if (root.local !== 'manifest') {
    return fail(
      issue('manifest', 'invalid_type', `imsmanifest.xml has <${root.name}> as its root element`),
    );
  }

  const container = firstChild(root, 'resources');
  const resources = (container === null ? [] : childElements(container, 'resource')).map(
    (resource) => ({
      identifier: (attr(resource, 'identifier') ?? '').trim(),
      type: (attr(resource, 'type') ?? '').trim(),
      href: (attr(resource, 'href') ?? '').trim(),
      files: childElements(resource, 'file')
        .map((file) => (attr(file, 'href') ?? '').trim())
        .filter((href) => href !== ''),
      dependencies: childElements(resource, 'dependency')
        .map((dependency) => (attr(dependency, 'identifierref') ?? '').trim())
        .filter((id) => id !== ''),
    }),
  );

  return ok({ identifier: (attr(root, 'identifier') ?? '').trim(), resources });
}

/** QTI 2.x item resource types, as the specification spells them. */
export function isItemResource(type: string): boolean {
  return type.startsWith('imsqti_item_xmlv2');
}

export function isTestResource(type: string): boolean {
  return type.startsWith('imsqti_test_xmlv2');
}
