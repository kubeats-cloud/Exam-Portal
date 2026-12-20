import type { QuestionTypeKey } from '../types';
import { buildPortalLabel } from './import';
import type {
  QtiChoice,
  QtiExportItem,
  QtiExportSection,
  QtiExportTest,
  QtiPackageFile,
} from './types';
import { renderDocument, type XmlOut } from './xml';

/**
 * Portal questions → QTI 2.1 (Pass 13).
 *
 * Pure text generation: the handlers describe their question in the shared
 * `QtiExportFragment` shape and this module writes the XML. The service zips the
 * result and the route hands it over.
 *
 * ## What an export is honest about
 *
 * Every mapping that loses something says so, in the package itself
 * (`README.txt`), in the API response and in the staff console. The three that
 * matter, written down once here because they are properties of the FORMAT and
 * not of any one question:
 *
 *   * **Negative marking is not QTI.** QTI scores an item by its own response
 *     processing; "−1 for a wrong answer" is a portal policy and the standard
 *     templates have no room for it. It is exported as an extra outcome
 *     (`PORTAL_NEGATIVE_MARKS`) that our own import reads and every other system
 *     ignores — so a re-import keeps the marks and an export to a third party
 *     loses the penalty rather than silently changing it to something else.
 *   * **Partial-credit policy lives on the SECTION,** not on the question, so an
 *     exported item cannot carry it. `match_correct` (all-or-nothing) is what is
 *     written, which is the portal's own default.
 *   * **Images are references, not bytes.** A question's figure is a
 *     `media_assets` row behind a signed URL; writing the file into the package
 *     would publish an unreleased paper's artwork into a zip that then travels
 *     by email. The export names the figure and its description instead.
 *
 * ## Identifiers
 *
 * QTI identifiers are XML NCNames: they may not start with a digit and may hold
 * only letters, digits, `.`, `-` and `_`. Portal option ids are looser (`1`,
 * `opt 2`), so every identifier written here is normalised — and the correct
 * response is written from the SAME normalisation, which is the only thing that
 * has to be true for the file to be correct.
 */

export const QTI_ITEM_NS = 'http://www.imsglobal.org/xsd/imsqti_v2p1';
export const QTI_ITEM_SCHEMA =
  'http://www.imsglobal.org/xsd/imsqti_v2p1 ' +
  'http://www.imsglobal.org/xsd/qti/qtiv2p1/imsqti_v2p1.xsd';
export const CP_NS = 'http://www.imsglobal.org/xsd/imscp_v1p1';
export const CP_SCHEMA =
  'http://www.imsglobal.org/xsd/imscp_v1p1 ' +
  'http://www.imsglobal.org/xsd/qti/qtiv2p1/imscp_v1p2.xsd';

export const RP_TEMPLATE_BASE = 'http://www.imsglobal.org/question/qti_v2p1/rptemplates/';

export const QTI_ITEM_RESOURCE_TYPE = 'imsqti_item_xmlv2p1';
export const QTI_TEST_RESOURCE_TYPE = 'imsqti_test_xmlv2p1';

/** Normalises any string into a legal XML NCName. */
export function qtiIdentifier(raw: string, fallback = 'ID'): string {
  const cleaned = (raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^[^A-Za-z_]+/, '');
  const base = cleaned === '' ? fallback : cleaned;
  return base.slice(0, 64);
}

/* ---------------------------------------------------------------------------
 * One assessmentItem
 * ------------------------------------------------------------------------- */

function valueNodes(values: readonly string[]): XmlOut[] {
  return values.map((value) => ({ tag: 'value', text: value }));
}

function outcome(identifier: string, value: number): XmlOut {
  return {
    tag: 'outcomeDeclaration',
    attrs: { identifier, cardinality: 'single', baseType: 'float' },
    children: [{ tag: 'defaultValue', children: [{ tag: 'value', text: String(value) }] }],
  };
}

function choiceNodes(choices: readonly QtiChoice[], tag: string): XmlOut[] {
  return choices.map((choice) => ({
    tag,
    attrs: { identifier: choice.identifier },
    text: choice.text,
  }));
}

/** The stem, as XHTML paragraphs. Plain text in, `<p>` out, escaped. */
function stemNodes(stemText: string): XmlOut[] {
  const paragraphs = stemText
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (paragraphs.length === 0) return [{ tag: 'p', text: ' ' }];
  return paragraphs.map((text) => ({ tag: 'p', text }));
}

function interactionNode(item: QtiExportItem): XmlOut {
  const interaction = item.interaction;

  switch (interaction.kind) {
    case 'choice':
      return {
        tag: 'choiceInteraction',
        attrs: {
          responseIdentifier: 'RESPONSE',
          shuffle: interaction.shuffle,
          maxChoices: interaction.maxChoices,
        },
        children: choiceNodes(interaction.choices, 'simpleChoice'),
      };
    case 'inlineChoice':
      return {
        tag: 'inlineChoiceInteraction',
        attrs: { responseIdentifier: 'RESPONSE' },
        children: choiceNodes(interaction.choices, 'inlineChoice'),
      };
    case 'order':
      return {
        tag: 'orderInteraction',
        attrs: { responseIdentifier: 'RESPONSE', shuffle: interaction.shuffle },
        children: choiceNodes(interaction.choices, 'simpleChoice'),
      };
    case 'match':
      return {
        tag: 'matchInteraction',
        attrs: { responseIdentifier: 'RESPONSE', shuffle: false, maxAssociations: 0 },
        children: [
          {
            tag: 'simpleMatchSet',
            children: interaction.prompts.map((prompt) => ({
              tag: 'simpleAssociableChoice',
              attrs: { identifier: prompt.identifier, matchMax: 1 },
              text: prompt.text,
            })),
          },
          {
            tag: 'simpleMatchSet',
            children: interaction.targets.map((target) => ({
              tag: 'simpleAssociableChoice',
              attrs: { identifier: target.identifier, matchMax: 0 },
              text: target.text,
            })),
          },
        ],
      };
    case 'extendedText':
      return {
        tag: 'extendedTextInteraction',
        attrs: {
          responseIdentifier: 'RESPONSE',
          ...(interaction.expectedLength === undefined
            ? {}
            : { expectedLength: interaction.expectedLength }),
          ...(interaction.expectedLines === undefined
            ? {}
            : { expectedLines: interaction.expectedLines }),
        },
      };
    case 'upload':
      return {
        tag: 'uploadInteraction',
        attrs: {
          responseIdentifier: 'RESPONSE',
          ...(interaction.mediaType === undefined ? {} : { type: interaction.mediaType }),
        },
      };
    case 'textEntry':
      return {
        tag: 'textEntryInteraction',
        attrs: {
          responseIdentifier: 'RESPONSE',
          ...(interaction.expectedLength === undefined
            ? {}
            : { expectedLength: interaction.expectedLength }),
        },
      };
  }
}

/**
 * Response processing.
 *
 * `match_correct` and `map_response` are written as TEMPLATE references, which
 * is what every QTI system understands without reading a line of rule XML. A
 * numeric item's tolerance has no template, so its rules are written out — and
 * they are the rules this importer reads back, which is why a numeric item
 * round-trips its tolerance rather than losing it.
 */
function responseProcessingNode(item: QtiExportItem): XmlOut | null {
  switch (item.responseProcessing) {
    case 'manual':
      return null;
    case 'match_correct':
    case 'map_response':
      return { tag: 'responseProcessing', attrs: { template: RP_TEMPLATE_BASE + item.responseProcessing } };
    case 'numeric_tolerance': {
      const tolerance = item.tolerance ?? { mode: 'absolute' as const, value: 0 };
      return {
        tag: 'responseProcessing',
        children: [
          {
            tag: 'responseCondition',
            children: [
              {
                tag: 'responseIf',
                children: [
                  {
                    tag: 'equal',
                    attrs: {
                      toleranceMode: tolerance.mode,
                      tolerance: `${tolerance.value} ${tolerance.value}`,
                      includeLowerBound: true,
                      includeUpperBound: true,
                    },
                    children: [
                      { tag: 'variable', attrs: { identifier: 'RESPONSE' } },
                      { tag: 'correct', attrs: { identifier: 'RESPONSE' } },
                    ],
                  },
                  {
                    tag: 'setOutcomeValue',
                    attrs: { identifier: 'SCORE' },
                    children: [{ tag: 'baseValue', attrs: { baseType: 'float' }, text: String(item.maxMarks) }],
                  },
                ],
              },
              {
                tag: 'responseElse',
                children: [
                  {
                    tag: 'setOutcomeValue',
                    attrs: { identifier: 'SCORE' },
                    children: [{ tag: 'baseValue', attrs: { baseType: 'float' }, text: '0' }],
                  },
                ],
              },
            ],
          },
        ],
      };
    }
    case 'custom':
      return null;
  }
}

export function renderAssessmentItem(item: QtiExportItem): string {
  const children: XmlOut[] = [];

  const declaration: XmlOut = {
    tag: 'responseDeclaration',
    attrs: {
      identifier: 'RESPONSE',
      cardinality: item.cardinality,
      baseType: item.baseType,
    },
    children: [],
  };

  if (item.correct !== null && item.correct.length > 0) {
    declaration.children?.push({ tag: 'correctResponse', children: valueNodes(item.correct) });
  }

  if (item.mapping !== undefined) {
    declaration.children?.push({
      tag: 'mapping',
      attrs: {
        defaultValue: item.mapping.defaultValue,
        ...(item.mapping.lowerBound === undefined ? {} : { lowerBound: item.mapping.lowerBound }),
        ...(item.mapping.upperBound === undefined ? {} : { upperBound: item.mapping.upperBound }),
      },
      children: item.mapping.entries.map((entry) => ({
        tag: 'mapEntry',
        attrs: { mapKey: entry.mapKey, mappedValue: entry.mappedValue },
      })),
    });
  }

  if ((declaration.children ?? []).length === 0) delete declaration.children;
  children.push(declaration);

  children.push(outcome('SCORE', 0));
  children.push(outcome('MAXSCORE', item.maxMarks));
  if (item.negativeMarks > 0) children.push(outcome('PORTAL_NEGATIVE_MARKS', item.negativeMarks));

  children.push({
    tag: 'itemBody',
    children: [...stemNodes(item.stemText), interactionNode(item)],
  });

  const processing = responseProcessingNode(item);
  if (processing !== null) children.push(processing);

  return renderDocument({
    tag: 'assessmentItem',
    attrs: {
      xmlns: QTI_ITEM_NS,
      'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      'xsi:schemaLocation': QTI_ITEM_SCHEMA,
      identifier: item.identifier,
      title: item.title,
      label: buildPortalLabel(item.portalType, item.unit),
      adaptive: 'false',
      timeDependent: 'false',
    },
    children,
  });
}

/* ---------------------------------------------------------------------------
 * An exam → assessmentTest
 * ------------------------------------------------------------------------- */

function sectionNode(section: QtiExportSection): XmlOut {
  const children: XmlOut[] = [];

  /**
   * A draw rule IS QTI's `<selection>`.
   *
   * The portal draws N questions from a pool; QTI selects N of a section's
   * item references. So a draw section exports every question in its resolved
   * pool as an item reference and asks for N of them — which is the same exam,
   * expressed in the standard's own vocabulary rather than approximated.
   */
  if (section.selectCount !== undefined) {
    children.push({
      tag: 'selection',
      attrs: { select: section.selectCount, withReplacement: 'false' },
    });
  }

  children.push({ tag: 'ordering', attrs: { shuffle: section.shuffleItems } });

  if (section.maxTimeSec !== undefined) {
    children.push({
      tag: 'timeLimits',
      attrs: { maxTime: section.maxTimeSec, allowLateSubmission: 'false' },
    });
  }

  for (const identifier of section.itemIdentifiers) {
    children.push({
      tag: 'assessmentItemRef',
      attrs: { identifier: `${identifier}-REF`, href: `items/${identifier}.xml` },
    });
  }

  return {
    tag: 'assessmentSection',
    attrs: { identifier: section.identifier, title: section.title, visible: 'true' },
    children,
  };
}

export function renderAssessmentTest(test: QtiExportTest): string {
  const partChildren: XmlOut[] = [];

  if (test.maxTimeSec !== undefined) {
    partChildren.push({
      tag: 'timeLimits',
      attrs: { maxTime: test.maxTimeSec, allowLateSubmission: 'false' },
    });
  }

  partChildren.push(...test.sections.map(sectionNode));

  return renderDocument({
    tag: 'assessmentTest',
    attrs: {
      xmlns: QTI_ITEM_NS,
      'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      'xsi:schemaLocation': QTI_ITEM_SCHEMA,
      identifier: test.identifier,
      title: test.title,
    },
    children: [
      {
        tag: 'testPart',
        attrs: {
          identifier: 'PART1',
          navigationMode: test.navigationMode,
          submissionMode: 'simultaneous',
        },
        children: partChildren,
      },
      {
        tag: 'outcomeProcessing',
        children: [
          {
            tag: 'setOutcomeValue',
            attrs: { identifier: 'SCORE' },
            children: [
              {
                tag: 'sum',
                children: [
                  { tag: 'testVariables', attrs: { variableIdentifier: 'SCORE' } },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
}

/* ---------------------------------------------------------------------------
 * The manifest
 * ------------------------------------------------------------------------- */

export interface ManifestResourceInput {
  identifier: string;
  type: string;
  href: string;
  files: string[];
  dependencies?: string[] | undefined;
}

export function renderManifest(params: {
  identifier: string;
  title: string;
  resources: ManifestResourceInput[];
}): string {
  return renderDocument({
    tag: 'manifest',
    attrs: {
      identifier: params.identifier,
      xmlns: CP_NS,
      'xmlns:imsmd': 'http://ltsc.ieee.org/xsd/LOM',
      'xmlns:imsqti': QTI_ITEM_NS,
      'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
      'xsi:schemaLocation': CP_SCHEMA,
    },
    children: [
      {
        tag: 'metadata',
        children: [
          { tag: 'schema', text: 'QTIv2.1 Package' },
          { tag: 'schemaversion', text: '1.0.0' },
          {
            tag: 'imsmd:lom',
            children: [
              {
                tag: 'imsmd:general',
                children: [
                  {
                    tag: 'imsmd:title',
                    children: [{ tag: 'imsmd:string', attrs: { 'xml:lang': 'en' }, text: params.title }],
                  },
                ],
              },
            ],
          },
        ],
      },
      { tag: 'organizations' },
      {
        tag: 'resources',
        children: params.resources.map((resource) => ({
          tag: 'resource',
          attrs: { identifier: resource.identifier, type: resource.type, href: resource.href },
          children: [
            ...resource.files.map((href) => ({ tag: 'file', attrs: { href } })),
            ...(resource.dependencies ?? []).map((identifierref) => ({
              tag: 'dependency',
              attrs: { identifierref },
            })),
          ],
        })),
      },
    ],
  });
}

/* ---------------------------------------------------------------------------
 * What the package says about itself
 * ------------------------------------------------------------------------- */

/**
 * The README that travels with every export.
 *
 * Pass 6's rule — a control that claims more than it enforces is worse than
 * none — applied to a file format. Somebody will open this zip in a year, in
 * another system, and the one thing they must not have to guess at is what the
 * file does NOT contain.
 */
export function renderPackageReadme(params: {
  title: string;
  itemCount: number;
  exportedAt: string;
  lossy: readonly string[];
  skipped: ReadonlyArray<{ title: string; reason: string }>;
}): string {
  const lines: string[] = [
    `${params.title}`,
    `QTI 2.1 content package — ${params.itemCount} item${params.itemCount === 1 ? '' : 's'}`,
    `Exported ${params.exportedAt}`,
    '',
    'WHAT THIS PACKAGE CONTAINS',
    '  imsmanifest.xml   the IMS Content Packaging manifest',
    '  items/*.xml       one <assessmentItem> per question',
  ];

  if (params.lossy.length > 0) {
    lines.push('', 'WHAT IT DOES NOT CARRY');
    for (const note of params.lossy) lines.push(`  - ${note}`);
  }

  if (params.skipped.length > 0) {
    lines.push('', 'QUESTIONS THAT COULD NOT BE EXPORTED');
    for (const skipped of params.skipped) {
      lines.push(`  - ${skipped.title}: ${skipped.reason}`);
    }
  }

  lines.push(
    '',
    'Re-importing this package into the same platform reproduces the questions. Other',
    'systems will ignore the PORTAL_NEGATIVE_MARKS outcome and the portal: label, which',
    'is where the two facts QTI cannot express are kept.',
    '',
  );

  return lines.join('\n');
}

/** The file list for a package, ready for the service to zip. */
export function packageFiles(params: {
  manifest: string;
  readme: string;
  items: ReadonlyArray<{ identifier: string; xml: string }>;
  test?: { identifier: string; xml: string } | undefined;
}): QtiPackageFile[] {
  const files: QtiPackageFile[] = [
    { path: 'imsmanifest.xml', content: params.manifest },
    { path: 'README.txt', content: params.readme },
  ];
  if (params.test !== undefined) {
    files.push({ path: `${params.test.identifier}.xml`, content: params.test.xml });
  }
  for (const item of params.items) {
    files.push({ path: `items/${item.identifier}.xml`, content: item.xml });
  }
  return files;
}

/** The portal types that have no QTI 2.1 equivalent, with the reason. */
export const QTI_UNEXPORTABLE: Readonly<Partial<Record<QuestionTypeKey, string>>> = Object.freeze({
  coding:
    'a coding question runs source code against hidden test cases in an isolated service; ' +
    'QTI 2.1 has no interaction for it, and writing the hidden tests into a portable file ' +
    'would publish the answer key',
});
