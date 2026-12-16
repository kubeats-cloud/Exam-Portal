import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  DEFAULT_EXAM_SETTINGS,
  DEFAULT_SECTION_SCORING,
  ExamSettingsInput,
  SectionScoringPolicyInput,
} from '@/lib/contracts';
import type { ExamBlueprint, SectionBlueprint, SectionRuleBlueprint } from '@/lib/engine';
import type { Database } from '@/lib/db/types';
import { countOptions, resolvePool } from './pool';

type Client = SupabaseClient<Database>;

/**
 * Assembles an ExamBlueprint from the database for lib/engine to work on.
 *
 * This is the whole of the service's job in exam composition: read rows, resolve
 * each draw rule's pool, hand the result to the engine. No selection, no
 * shuffling and no validation logic lives here.
 */
export async function loadBlueprint(
  supabase: Client,
  examVersionId: string,
): Promise<{ blueprint: ExamBlueprint } | { error: string; status: number }> {
  const { data: version, error: versionError } = await supabase
    .from('exam_versions')
    .select('id, exam_id, version, settings_jsonb, published_at')
    .eq('id', examVersionId)
    .maybeSingle();

  if (versionError) return { error: versionError.message, status: 400 };
  // RLS hides a version the caller cannot reach, so absent means forbidden too.
  if (!version) return { error: 'Exam version not found', status: 404 };

  const { data: sections, error: sectionsError } = await supabase
    .from('sections')
    .select('id, ord, title, duration_sec, scoring_policy_jsonb')
    .eq('exam_version_id', examVersionId)
    .order('ord');

  if (sectionsError) return { error: sectionsError.message, status: 400 };

  const sectionIds = (sections ?? []).map((section) => section.id);

  const { data: rules, error: rulesError } = sectionIds.length
    ? await supabase
        .from('section_rules')
        .select(
          `id, section_id, ord, kind, question_version_id, pool_filter_jsonb, draw_count, marks_override,
           question_versions!section_rules_question_version_id_fkey (
             id, question_id, payload_jsonb, default_marks
           )`,
        )
        .in('section_id', sectionIds)
        .order('ord')
    : { data: [], error: null };

  if (rulesError) return { error: rulesError.message, status: 400 };

  // Settings and policies are parsed, not cast: a jsonb column can hold anything,
  // and the engine should never be handed a shape it did not expect.
  const settingsParsed = ExamSettingsInput.safeParse(version.settings_jsonb);
  const settings = settingsParsed.success ? settingsParsed.data : DEFAULT_EXAM_SETTINGS;

  const blueprintSections: SectionBlueprint[] = [];

  for (const section of sections ?? []) {
    const policyParsed = SectionScoringPolicyInput.safeParse(section.scoring_policy_jsonb);
    const scoringPolicy = policyParsed.success ? policyParsed.data : DEFAULT_SECTION_SCORING;

    const sectionRules: SectionRuleBlueprint[] = [];

    for (const rule of (rules ?? []).filter((r) => r.section_id === section.id)) {
      if (rule.kind === 'fixed') {
        const qv = rule.question_versions;
        if (!qv) {
          return {
            error: `Section "${section.title}" references a question that no longer exists`,
            status: 409,
          };
        }
        sectionRules.push({
          id: rule.id,
          kind: 'fixed',
          questionVersionId: qv.id,
          questionId: qv.question_id,
          defaultMarks: Number(qv.default_marks),
          optionCount: countOptions(qv.payload_jsonb),
          marksOverride: rule.marks_override === null ? null : Number(rule.marks_override),
        });
        continue;
      }

      const pool = await resolvePool(supabase, rule.pool_filter_jsonb);
      if ('error' in pool) {
        return { error: `Section "${section.title}": ${pool.error}`, status: 400 };
      }

      sectionRules.push({
        id: rule.id,
        kind: 'draw',
        drawCount: rule.draw_count ?? 0,
        marksOverride: rule.marks_override === null ? null : Number(rule.marks_override),
        pool: pool.pool,
      });
    }

    blueprintSections.push({
      id: section.id,
      ord: section.ord,
      title: section.title,
      durationSec: section.duration_sec,
      scoringPolicy,
      rules: sectionRules,
    });
  }

  return {
    blueprint: {
      examVersionId: version.id,
      version: version.version,
      settings,
      sections: blueprintSections,
    },
  };
}
