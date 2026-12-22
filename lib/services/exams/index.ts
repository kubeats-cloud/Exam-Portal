import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  AddFixedQuestionsInput,
  CreateExamInput,
  CreateSectionInput,
  CreateSectionRuleInput,
  DEFAULT_EXAM_SETTINGS,
  DEFAULT_SECTION_SCORING,
  UpdateExamVersionSettingsInput,
  UpdateSectionInput,
  type PublishResult,
} from '@/lib/contracts';
import {
  composePaper,
  resolveSebSettings,
  sebPublishReadiness,
  validateExamVersion,
  type ComposedPaper,
  type ExamValidationReport,
} from '@/lib/engine';
import type { Database } from '@/lib/db/types';
import { recordAuditEvent } from '../audit';
import { sebKeyCount } from '../seb';
import { loadBlueprint } from './blueprint';
import { resolvePool } from './pool';

export * from './pool';
export * from './blueprint';
export * from './scheduling';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Exam builder services (docs/BUILD-SPEC.md §9).
 *
 * Every function here reads and writes as the signed-in user, so RLS and the
 * 0004 policies decide what is permitted. The service's job is to move rows in
 * and out of the database and to hand blueprints to lib/engine; it makes no
 * selection, scoring or validation decisions of its own.
 */

/** Creates an exam and its first draft version in one step. */
export async function createExam(
  supabase: Client,
  orgId: string,
  actorId: string,
  input: unknown,
): Promise<{ examId: string; examVersionId: string } | Fail> {
  const parsed = CreateExamInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const { data: exam, error } = await supabase
    .from('exams')
    .insert({
      org_id: orgId,
      title: parsed.data.title,
      description: parsed.data.description,
      mode_key: parsed.data.modeKey,
      status: 'draft',
      owner_id: actorId,
      created_by: actorId,
    })
    .select('id')
    .single();

  if (error) {
    if (error.code === '23505') {
      return { error: 'An exam with that title already exists in your organisation', status: 409 };
    }
    if (error.code === '42501') {
      return { error: 'Your roles do not permit creating an exam', status: 403 };
    }
    return { error: error.message, status: 400 };
  }

  const { data: version, error: versionError } = await supabase
    .from('exam_versions')
    .insert({
      exam_id: exam.id,
      version: 1,
      settings_jsonb: (parsed.data.settings ?? DEFAULT_EXAM_SETTINGS) as never,
      created_by: actorId,
    })
    .select('id')
    .single();

  if (versionError) {
    // The exam row is left behind deliberately: deleting it would need an
    // unqualified-looking cleanup path, and an exam with no version is visible
    // and fixable in the UI.
    return { error: `Exam created but its first version failed: ${versionError.message}`, status: 400 };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'exam.create',
    entity: 'exam',
    entityId: exam.id,
    after: { title: parsed.data.title, version: 1 },
  });
  if ('error' in audit) console.error('[audit] exam.create failed', audit.error);

  return { examId: exam.id, examVersionId: version.id };
}

export async function updateVersionSettings(
  supabase: Client,
  examVersionId: string,
  input: unknown,
): Promise<{ ok: true } | Fail> {
  const parsed = UpdateExamVersionSettingsInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  // Qualified UPDATE on the primary key. The freeze trigger rejects this if the
  // version is already published.
  const { error, count } = await supabase
    .from('exam_versions')
    .update({ settings_jsonb: parsed.data.settings as never }, { count: 'exact' })
    .eq('id', examVersionId);

  if (error) return { error: error.message, status: error.code === '42501' ? 409 : 400 };
  if (count === 0) return { error: 'Exam version not found or not editable', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'exam.settings_update',
    entity: 'exam_version',
    entityId: examVersionId,
    after: { settings: parsed.data.settings },
  });
  if ('error' in audit) console.error('[audit] exam.settings_update failed', audit.error);

  return { ok: true };
}

export async function createSection(
  supabase: Client,
  examVersionId: string,
  input: unknown,
): Promise<{ sectionId: string } | Fail> {
  const parsed = CreateSectionInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const ord = parsed.data.ord ?? (await nextOrd(supabase, 'sections', 'exam_version_id', examVersionId));

  const { data, error } = await supabase
    .from('sections')
    .insert({
      exam_version_id: examVersionId,
      ord,
      title: parsed.data.title,
      duration_sec: parsed.data.durationSec,
      scoring_policy_jsonb: (parsed.data.scoringPolicy ?? DEFAULT_SECTION_SCORING) as never,
    })
    .select('id')
    .single();

  if (error) {
    if (error.code === '23505') return { error: `A section already uses order ${ord}`, status: 409 };
    if (error.code === '42501') {
      return { error: 'This exam version is published and can no longer be edited', status: 409 };
    }
    return { error: error.message, status: 400 };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'section.create',
    entity: 'section',
    entityId: data.id,
    after: { examVersionId, title: parsed.data.title, ord },
  });
  if ('error' in audit) console.error('[audit] section.create failed', audit.error);

  return { sectionId: data.id };
}

export async function updateSection(
  supabase: Client,
  sectionId: string,
  input: unknown,
): Promise<{ ok: true } | Fail> {
  const parsed = UpdateSectionInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const patch: Record<string, unknown> = {};
  if (parsed.data.title !== undefined) patch.title = parsed.data.title;
  if (parsed.data.durationSec !== undefined) patch.duration_sec = parsed.data.durationSec;
  if (parsed.data.scoringPolicy !== undefined) patch.scoring_policy_jsonb = parsed.data.scoringPolicy;

  if (Object.keys(patch).length === 0) return { error: 'Nothing to update', status: 400 };

  const { error, count } = await supabase
    .from('sections')
    .update(patch as never, { count: 'exact' })
    .eq('id', sectionId);

  if (error) return { error: error.message, status: error.code === '42501' ? 409 : 400 };
  if (count === 0) return { error: 'Section not found or not editable', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'section.update',
    entity: 'section',
    entityId: sectionId,
    after: patch,
  });
  if ('error' in audit) console.error('[audit] section.update failed', audit.error);

  return { ok: true };
}

export async function deleteSection(
  supabase: Client,
  sectionId: string,
): Promise<{ ok: true } | Fail> {
  const { error, count } = await supabase
    .from('sections')
    .delete({ count: 'exact' })
    .eq('id', sectionId);

  if (error) return { error: error.message, status: error.code === '42501' ? 409 : 400 };
  if (count === 0) return { error: 'Section not found or not editable', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'section.delete',
    entity: 'section',
    entityId: sectionId,
  });
  if ('error' in audit) console.error('[audit] section.delete failed', audit.error);

  return { ok: true };
}

/** Adds one rule — a fixed question reference, or a draw-from-pool rule. */
export async function createSectionRule(
  supabase: Client,
  sectionId: string,
  input: unknown,
): Promise<{ ruleId: string; poolSize?: number } | Fail> {
  const parsed = CreateSectionRuleInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const ord = parsed.data.ord ?? (await nextOrd(supabase, 'section_rules', 'section_id', sectionId));

  if (parsed.data.kind === 'fixed') {
    const { data, error } = await supabase
      .from('section_rules')
      .insert({
        section_id: sectionId,
        ord,
        kind: 'fixed',
        question_version_id: parsed.data.questionVersionId,
        marks_override: parsed.data.marksOverride,
      })
      .select('id')
      .single();

    if (error) return ruleError(error);

    await auditRule(supabase, data.id, { sectionId, kind: 'fixed', questionVersionId: parsed.data.questionVersionId });
    return { ruleId: data.id };
  }

  // A draw rule is checked against its live pool at creation time, so the author
  // learns immediately rather than at publish — the engine makes the call.
  const pool = await resolvePool(supabase, parsed.data.poolFilter);
  if ('error' in pool) return { error: pool.error, status: 400 };

  if (parsed.data.drawCount > pool.pool.length) {
    return {
      error: `This filter matches ${pool.pool.length} question(s), so ${parsed.data.drawCount} cannot be drawn`,
      status: 400,
    };
  }

  const { data, error } = await supabase
    .from('section_rules')
    .insert({
      section_id: sectionId,
      ord,
      kind: 'draw',
      pool_filter_jsonb: parsed.data.poolFilter as never,
      draw_count: parsed.data.drawCount,
      marks_override: parsed.data.marksOverride,
    })
    .select('id')
    .single();

  if (error) return ruleError(error);

  await auditRule(supabase, data.id, {
    sectionId,
    kind: 'draw',
    drawCount: parsed.data.drawCount,
    poolSize: pool.pool.length,
  });
  return { ruleId: data.id, poolSize: pool.pool.length };
}

/** Adds several fixed questions at once, appended in the order given. */
export async function addFixedQuestions(
  supabase: Client,
  sectionId: string,
  input: unknown,
): Promise<{ added: number } | Fail> {
  const parsed = AddFixedQuestionsInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const start = await nextOrd(supabase, 'section_rules', 'section_id', sectionId);

  const rows = parsed.data.questionVersionIds.map((questionVersionId, index) => ({
    section_id: sectionId,
    ord: start + index,
    kind: 'fixed' as const,
    question_version_id: questionVersionId,
    marks_override: parsed.data.marksOverride,
  }));

  const { data, error } = await supabase.from('section_rules').insert(rows).select('id');
  if (error) return ruleError(error);

  const audit = await recordAuditEvent(supabase, {
    action: 'section_rule.create',
    entity: 'section_rule',
    entityId: sectionId,
    after: { sectionId, added: data?.length ?? 0, kind: 'fixed' },
  });
  if ('error' in audit) console.error('[audit] section_rule.create failed', audit.error);

  return { added: data?.length ?? 0 };
}

export async function deleteSectionRule(
  supabase: Client,
  ruleId: string,
): Promise<{ ok: true } | Fail> {
  const { error, count } = await supabase
    .from('section_rules')
    .delete({ count: 'exact' })
    .eq('id', ruleId);

  if (error) return { error: error.message, status: error.code === '42501' ? 409 : 400 };
  if (count === 0) return { error: 'Rule not found or not editable', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'section_rule.delete',
    entity: 'section_rule',
    entityId: ruleId,
  });
  if ('error' in audit) console.error('[audit] section_rule.delete failed', audit.error);

  return { ok: true };
}

/**
 * Validates a draft version without publishing it — what the builder shows live.
 * The verdict comes entirely from lib/engine.
 */
export async function validateDraft(
  supabase: Client,
  examVersionId: string,
): Promise<{ report: ExamValidationReport } | Fail> {
  const loaded = await loadBlueprint(supabase, examVersionId);
  if ('error' in loaded) return loaded;

  const result = validateExamVersion(loaded.blueprint);
  if (!result.ok) {
    return {
      error: 'This exam cannot be published yet',
      status: 422,
      details: result.errors,
    };
  }
  return { report: result.value };
}

/**
 * Publishes a version: validate with the engine, then freeze with the RPC.
 *
 * The RPC re-checks the structural invariants in SQL and does the freeze plus
 * the audit entry in one transaction (migration 0004 §8).
 */
export async function publishExamVersion(
  supabase: Client,
  examVersionId: string,
): Promise<{ result: PublishResult; report: ExamValidationReport } | Fail> {
  const validated = await validateDraft(supabase, examVersionId);
  if ('error' in validated) return validated;

  /**
   * Pass 11. The one SEB rule the settings cannot state on their own.
   *
   * An exam that REQUIRES Safe Exam Browser and holds no key would refuse every
   * request from every candidate — including a correctly configured client, since
   * there would be nothing to verify a hash against. The engine owns the rule;
   * the key COUNT comes from the database, because the keys live in a table the
   * engine never sees and this service must not read either.
   *
   * Checked at publish, which is the last moment it is cheap: afterwards the
   * version is frozen and a schedule may already have been built on it.
   */
  const { data: version } = await supabase
    .from('exam_versions')
    .select('settings_jsonb')
    .eq('id', examVersionId)
    .maybeSingle();

  const sebSettings = resolveSebSettings(
    (version?.settings_jsonb as { seb?: unknown } | null)?.seb ?? null,
  );

  if (sebSettings.require_seb) {
    const readiness = sebPublishReadiness({
      settings: sebSettings,
      keyCount: await sebKeyCount(supabase, examVersionId),
    });

    if (!readiness.ok) {
      return {
        error: readiness.errors.map((e) => e.message).join('; '),
        status: 409,
        details: readiness.errors.map((e) => ({ path: e.path, message: e.message })),
      };
    }
  }

  const { data, error } = await supabase.rpc('publish_exam_version', {
    p_exam_version_id: examVersionId,
    p_summary: validated.report as never,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 409 : 400,
    };
  }

  const summary = (data ?? {}) as {
    examVersionId?: string;
    examId?: string;
    version?: number;
    auditEventId?: number;
  };

  return {
    result: {
      examVersionId: summary.examVersionId ?? examVersionId,
      examId: summary.examId ?? '',
      version: summary.version ?? 0,
      auditEventId: summary.auditEventId ?? null,
    },
    report: validated.report,
  };
}

/**
 * Composes the paper a given seed would produce. Used by the builder to preview
 * what candidates will see, and by the Pass 3 pre-create worker for real.
 */
export async function previewPaper(
  supabase: Client,
  examVersionId: string,
  seed: string,
): Promise<{ paper: ComposedPaper } | Fail> {
  const loaded = await loadBlueprint(supabase, examVersionId);
  if ('error' in loaded) return loaded;

  const result = composePaper(loaded.blueprint, seed);
  if (!result.ok) {
    return { error: 'This exam cannot be composed', status: 422, details: result.errors };
  }
  return { paper: result.value };
}

/* ------------------------------------------------------------------------- */

/**
 * The next free `ord` under a parent. Written as two concrete branches rather
 * than one generic query: PostgREST's types narrow the filterable columns from
 * the selected ones, so a `table`/`column` pair cannot be typed generically.
 */
async function nextOrd(
  supabase: Client,
  table: 'sections' | 'section_rules',
  _column: 'exam_version_id' | 'section_id',
  parentId: string,
): Promise<number> {
  if (table === 'sections') {
    const { data } = await supabase
      .from('sections')
      .select('ord')
      .eq('exam_version_id', parentId)
      .order('ord', { ascending: false })
      .limit(1);
    return (data?.[0]?.ord ?? 0) + 1;
  }

  const { data } = await supabase
    .from('section_rules')
    .select('ord')
    .eq('section_id', parentId)
    .order('ord', { ascending: false })
    .limit(1);
  return (data?.[0]?.ord ?? 0) + 1;
}

function ruleError(error: { code?: string; message: string }): Fail {
  if (error.code === '23505') return { error: 'A rule already uses that order', status: 409 };
  if (error.code === '42501') {
    return { error: 'This exam version is published and can no longer be edited', status: 409 };
  }
  if (error.code === '23503') {
    return { error: 'That question does not exist or you cannot reach it', status: 400 };
  }
  return { error: error.message, status: 400 };
}

async function auditRule(supabase: Client, ruleId: string, after: Record<string, unknown>) {
  const audit = await recordAuditEvent(supabase, {
    action: 'section_rule.create',
    entity: 'section_rule',
    entityId: ruleId,
    after,
  });
  if ('error' in audit) console.error('[audit] section_rule.create failed', audit.error);
}
