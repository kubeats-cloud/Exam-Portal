import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  packageFiles,
  QTI_ITEM_RESOURCE_TYPE,
  QTI_TEST_RESOURCE_TYPE,
  qtiExportFragment,
  qtiIdentifier,
  renderAssessmentItem,
  renderAssessmentTest,
  renderManifest,
  renderPackageReadme,
  type QtiExportSection,
  type QuestionTypeKey,
  type QuestionVersionLike,
} from '@/lib/engine';
import type { Database } from '@/lib/db/types';
import { recordAuditEvent } from '../audit';
import { loadBlueprint } from '../exams/blueprint';
import { writeZip } from '../imports/zip';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * QTI 2.1 export (Pass 13, BUILD-SPEC §14).
 *
 * Reads questions the caller may already read, asks each handler for its QTI
 * fragment, and zips the result. The division of labour is the one this
 * codebase has used since Pass 1:
 *
 *   lib/engine   decides what the XML says (the handlers' `toQtiExport`) and
 *                writes it (`lib/engine/qti/export.ts`)
 *   this module  decides WHICH questions, reads them, and makes a file
 *   Postgres     decides whether the caller may read any of it
 *
 * ## Authorisation is not re-implemented here
 *
 * Every read below goes through the CALLER's client, so RLS answers "may you
 * see this bank?" exactly as it does for the question list screen. The answer
 * keys — which an export must contain, because a question paper without its
 * mark scheme is not an export — come from `public.get_answer_key()`, the Pass 1
 * SECURITY DEFINER function that is the only path to that column and that checks
 * an authoring-or-review role AND bank access on every single call.
 *
 * That function also writes an audit row per key. An export of 60 questions
 * therefore leaves 60 `question.answer_key_read` rows and one `qti.export` row,
 * which is the correct trail for an operation that puts 60 mark schemes into a
 * file somebody can email. It is not a side effect to be optimised away.
 */

/** Items in one package. A bank bigger than this is exported in parts. */
export const MAX_EXPORT_ITEMS = 300;

export interface QtiExportSummary {
  /** Items actually written. */
  items: number;
  /** Questions that could not be written, with the format's reason. */
  skipped: Array<{ title: string; reason: string }>;
  /** What the package does not carry, de-duplicated across its items. */
  lossy: string[];
  truncated: boolean;
}

export interface QtiExportResult {
  fileName: string;
  bytes: Uint8Array;
  summary: QtiExportSummary;
}

interface VersionRow {
  id: string;
  question_id: string;
  type: string;
  stem_rich: string;
  payload_jsonb: unknown;
  default_marks: number | string;
  negative_marks: number | string;
}

interface BuiltItem {
  identifier: string;
  xml: string;
  lossy: string[];
}

/**
 * Builds one `<assessmentItem>` from a version row plus its key.
 *
 * Returns the reason instead when the type has no QTI representation, which the
 * caller turns into a line in the package's README. Pass 12's rule about a
 * faulted execution applies to a serialiser too: an item that cannot be
 * expressed is reported as missing, never written as a different question.
 */
function buildItem(
  row: VersionRow,
  answerKey: unknown,
  title: string,
): BuiltItem | { skipped: string } {
  const version: QuestionVersionLike<unknown, unknown> = {
    id: row.id,
    type: row.type as QuestionTypeKey,
    stemRich: row.stem_rich,
    payload: row.payload_jsonb,
    answerKey,
    defaultMarks: Number(row.default_marks),
    negativeMarks: Number(row.negative_marks),
  };

  const fragment = qtiExportFragment(version);
  if (!fragment.ok) {
    return { skipped: fragment.errors.map((error) => error.message).join('; ') };
  }

  const identifier = qtiIdentifier(`ITEM-${row.id}`, 'ITEM');

  return {
    identifier,
    lossy: fragment.value.lossy,
    xml: renderAssessmentItem({
      ...fragment.value,
      identifier,
      title,
      portalType: version.type,
      stemText: version.stemRich,
      maxMarks: version.defaultMarks,
      negativeMarks: version.negativeMarks,
    }),
  };
}

/** The first line of a stem, as a title. QTI titles are labels, not prose. */
function titleOf(stem: string): string {
  const firstLine = stem.split('\n')[0] ?? stem;
  const trimmed = firstLine.trim();
  return (trimmed.length > 70 ? `${trimmed.slice(0, 67)}…` : trimmed) || 'Question';
}

function safeFileName(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^A-Za-z0-9 ._-]/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return cleaned === '' ? 'questions' : cleaned;
}

/** Reads the versions a set of ids names, as the caller. */
const VERSIONS_PER_READ = 80;

async function readVersions(
  supabase: Client,
  versionIds: readonly string[],
): Promise<VersionRow[] | Fail> {
  // The ids travel in the URL. Three hundred at once is longer than the gateway
  // accepts, so exporting a large bank failed outright.
  const rows: VersionRow[] = [];
  for (let from = 0; from < versionIds.length; from += VERSIONS_PER_READ) {
    const { data, error } = await supabase
      .from('question_versions')
      .select('id, question_id, type, stem_rich, payload_jsonb, default_marks, negative_marks')
      .in('id', versionIds.slice(from, from + VERSIONS_PER_READ));

    if (error) return { error: error.message, status: 400 };
    rows.push(...((data ?? []) as VersionRow[]));
  }
  return rows;
}

/**
 * The answer key for one version.
 *
 * One call per version, deliberately: `get_answer_key()` is the only path to
 * that column, it authorises per version, and it audits per version. A batching
 * RPC would have been a new SECURITY DEFINER function returning many keys at
 * once — a new surface to secure, in exchange for round trips on an operation a
 * human performs a few times a term.
 */
async function readAnswerKey(
  supabase: Client,
  versionId: string,
): Promise<{ key: unknown } | { error: string }> {
  const { data, error } = await supabase.rpc('get_answer_key', {
    p_question_version_id: versionId,
  });
  if (error) return { error: error.message };
  return { key: data ?? {} };
}

interface PackageInput {
  title: string;
  fileStem: string;
  versions: VersionRow[];
  truncated: boolean;
  test?: { identifier: string; xml: string; lossy: string[] } | undefined;
}

async function buildPackage(
  supabase: Client,
  input: PackageInput,
): Promise<{ result: QtiExportResult } | Fail> {
  const items: BuiltItem[] = [];
  const skipped: Array<{ title: string; reason: string }> = [];

  for (const row of input.versions) {
    const title = titleOf(row.stem_rich);
    const key = await readAnswerKey(supabase, row.id);

    if ('error' in key) {
      /**
       * A refused key is an AUTHORISATION answer, not a missing feature.
       *
       * The export stops rather than writing a package with some questions
       * silently keyless: a mark scheme that is quietly absent for three of
       * sixty questions is a worse outcome than an export that did not happen.
       */
      return {
        error: `The answer key for "${title}" could not be read: ${key.error}`,
        status: 403,
      };
    }

    const built = buildItem(row, key.key, title);
    if ('skipped' in built) {
      skipped.push({ title, reason: built.skipped });
      continue;
    }
    items.push(built);
  }

  if (items.length === 0) {
    return {
      error:
        skipped.length > 0
          ? `None of these ${skipped.length} questions can be written as QTI 2.1: ${skipped[0]?.reason}`
          : 'There is nothing to export',
      status: 409,
    };
  }

  const lossy = [...new Set([...items.flatMap((item) => item.lossy), ...(input.test?.lossy ?? [])])];

  const readme = renderPackageReadme({
    title: input.title,
    itemCount: items.length,
    exportedAt: new Date().toISOString(),
    lossy,
    skipped,
  });

  const manifest = renderManifest({
    identifier: qtiIdentifier(`MANIFEST-${input.fileStem}`, 'MANIFEST'),
    title: input.title,
    resources: [
      ...(input.test === undefined
        ? []
        : [
            {
              identifier: input.test.identifier,
              type: QTI_TEST_RESOURCE_TYPE,
              href: `${input.test.identifier}.xml`,
              files: [`${input.test.identifier}.xml`],
              dependencies: items.map((item) => item.identifier),
            },
          ]),
      ...items.map((item) => ({
        identifier: item.identifier,
        type: QTI_ITEM_RESOURCE_TYPE,
        href: `items/${item.identifier}.xml`,
        files: [`items/${item.identifier}.xml`],
      })),
    ],
  });

  const files = packageFiles({
    manifest,
    readme,
    items,
    ...(input.test === undefined
      ? {}
      : { test: { identifier: input.test.identifier, xml: input.test.xml } }),
  });

  return {
    result: {
      fileName: `${input.fileStem}-qti21.zip`,
      bytes: writeZip(files),
      summary: { items: items.length, skipped, lossy, truncated: input.truncated },
    },
  };
}

/* ---------------------------------------------------------------------------
 * A question bank
 * ------------------------------------------------------------------------- */

export async function exportBankToQti(
  supabase: Client,
  params: { bankId: string; includeRetired?: boolean },
): Promise<{ result: QtiExportResult } | Fail> {
  const { data: bank, error: bankError } = await supabase
    .from('question_banks')
    .select('id, name')
    .eq('id', params.bankId)
    .maybeSingle();

  if (bankError) return { error: bankError.message, status: 400 };
  // RLS hides a bank the caller may not reach, so "not found" is also "not yours".
  if (!bank) return { error: 'Question bank not found', status: 404 };

  let builder = supabase
    .from('questions')
    .select('id, current_version_id, status, external_ref')
    .eq('bank_id', params.bankId)
    .not('current_version_id', 'is', null)
    .order('created_at')
    .limit(MAX_EXPORT_ITEMS + 1);

  if (params.includeRetired !== true) builder = builder.neq('status', 'retired');

  const { data: questions, error: questionsError } = await builder;
  if (questionsError) return { error: questionsError.message, status: 400 };

  const rows = questions ?? [];
  const truncated = rows.length > MAX_EXPORT_ITEMS;
  const versionIds = rows
    .slice(0, MAX_EXPORT_ITEMS)
    .map((row) => row.current_version_id)
    .filter((id): id is string => id !== null);

  if (versionIds.length === 0) {
    return { error: 'This question bank has no questions to export', status: 409 };
  }

  const versions = await readVersions(supabase, versionIds);
  if ('error' in versions) return versions;

  // The order the questions were listed in, not the order Postgres returned the
  // versions in: a package should read like the bank it came from.
  const byId = new Map(versions.map((version) => [version.id, version]));
  const ordered = versionIds
    .map((id) => byId.get(id))
    .filter((version): version is VersionRow => version !== undefined);

  const built = await buildPackage(supabase, {
    title: bank.name,
    fileStem: safeFileName(bank.name),
    versions: ordered,
    truncated,
  });

  if ('error' in built) return built;

  const audit = await recordAuditEvent(supabase, {
    action: 'qti.export',
    entity: 'question_bank',
    entityId: params.bankId,
    after: {
      items: built.result.summary.items,
      skipped: built.result.summary.skipped.length,
      truncated,
      bytes: built.result.bytes.byteLength,
    },
  });
  if ('error' in audit) console.error('[qti] export audit failed', audit.error);

  return built;
}

/* ---------------------------------------------------------------------------
 * An exam version → an assessmentTest
 * ------------------------------------------------------------------------- */

export async function exportExamVersionToQti(
  supabase: Client,
  params: { examVersionId: string },
): Promise<{ result: QtiExportResult } | Fail> {
  const { data: version, error: versionError } = await supabase
    .from('exam_versions')
    .select('id, version, exam_id, published_at')
    .eq('id', params.examVersionId)
    .maybeSingle();

  if (versionError) return { error: versionError.message, status: 400 };
  if (!version) return { error: 'Exam version not found', status: 404 };

  const { data: exam } = await supabase
    .from('exams')
    .select('title')
    .eq('id', version.exam_id)
    .maybeSingle();

  const blueprint = await loadBlueprint(supabase, params.examVersionId);
  if ('error' in blueprint) return blueprint;

  const settings = blueprint.blueprint.settings;
  const sections: QtiExportSection[] = [];
  const versionIds: string[] = [];
  const lossy: string[] = [];

  for (const section of blueprint.blueprint.sections) {
    const itemIdentifiers: string[] = [];
    let selectCount: number | undefined;

    for (const rule of section.rules) {
      if (rule.kind === 'fixed') {
        versionIds.push(rule.questionVersionId);
        itemIdentifiers.push(qtiIdentifier(`ITEM-${rule.questionVersionId}`, 'ITEM'));
        continue;
      }

      /**
       * A draw rule IS QTI's `<selection>`: the pool becomes item references and
       * the section asks for N of them. The pool is resolved HERE, which is the
       * honest reading — "the questions this rule could have drawn, at the
       * moment of export" — and is noted as such, because a pool defined by a
       * tag filter goes on changing after the file is written.
       */
      for (const candidate of rule.pool) {
        versionIds.push(candidate.questionVersionId);
        itemIdentifiers.push(qtiIdentifier(`ITEM-${candidate.questionVersionId}`, 'ITEM'));
      }
      selectCount = (selectCount ?? 0) + rule.drawCount;
      lossy.push(
        'a draw rule was exported as a QTI selection over the questions its pool held at ' +
          'export time; the pool itself is a tag filter and is not part of the file',
      );
    }

    sections.push({
      identifier: qtiIdentifier(`SECTION-${section.id}`, 'SECTION'),
      title: section.title,
      itemIdentifiers,
      ...(selectCount === undefined ? {} : { selectCount }),
      shuffleItems: settings.shuffle.questions,
      ...(settings.timing.mode === 'section' && section.durationSec !== null
        ? { maxTimeSec: section.durationSec }
        : {}),
      partialCredit: section.scoringPolicy.partialCredit,
    });
  }

  if (versionIds.length === 0) {
    return { error: 'This exam version has no questions to export', status: 409 };
  }

  if (versionIds.length > MAX_EXPORT_ITEMS) {
    return {
      error: `This exam draws on ${versionIds.length} questions; a package holds ${MAX_EXPORT_ITEMS}`,
      status: 413,
    };
  }

  const unique = [...new Set(versionIds)];
  const versions = await readVersions(supabase, unique);
  if ('error' in versions) return versions;

  const byId = new Map(versions.map((row) => [row.id, row]));
  const ordered = unique
    .map((id) => byId.get(id))
    .filter((row): row is VersionRow => row !== undefined);

  const title = `${exam?.title ?? 'Exam'} (v${version.version})`;
  const testIdentifier = qtiIdentifier(`TEST-${version.id}`, 'TEST');

  const testXml = renderAssessmentTest({
    identifier: testIdentifier,
    title,
    ...(settings.timing.mode === 'exam' && settings.timing.totalDurationSec !== null
      ? { maxTimeSec: settings.timing.totalDurationSec }
      : {}),
    // QTI has two navigation modes; this platform has three (free, linear,
    // sectional). Linear maps exactly; the other two are both "the candidate may
    // move about", which QTI calls nonlinear.
    navigationMode: settings.navigation.mode === 'linear' ? 'linear' : 'nonlinear',
    sections,
    lossy: [
      ...new Set([
        ...lossy,
        ...(settings.navigation.mode === 'sectional'
          ? [
              "sectional navigation (a section locks once left) has no QTI 2.1 equivalent; the " +
                'test is written as nonlinear',
            ]
          : []),
        ...(version.published_at === null
          ? ['this exam version was not published when it was exported']
          : []),
        'integrity, proctoring and Safe Exam Browser settings are portal policy and are not ' +
          'part of a QTI package',
      ]),
    ],
  });

  const built = await buildPackage(supabase, {
    title,
    fileStem: safeFileName(title),
    versions: ordered,
    truncated: false,
    test: {
      identifier: testIdentifier,
      xml: testXml,
      lossy: [
        ...new Set([
          ...lossy,
          'section-level partial-credit and negative-marking policy is portal configuration ' +
            'and is not expressed in the exported response processing',
        ]),
      ],
    },
  });

  if ('error' in built) return built;

  const audit = await recordAuditEvent(supabase, {
    action: 'qti.export',
    entity: 'exam_version',
    entityId: params.examVersionId,
    after: {
      items: built.result.summary.items,
      skipped: built.result.summary.skipped.length,
      sections: sections.length,
      bytes: built.result.bytes.byteLength,
    },
  });
  if ('error' in audit) console.error('[qti] export audit failed', audit.error);

  return built;
}
