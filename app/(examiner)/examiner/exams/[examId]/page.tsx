import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { validateDraft } from '@/lib/services/exams';
import { sebConfigStatus } from '@/lib/services/seb';
import { ExamBuilder } from './exam-builder';
import { AccommodationsPanel } from './accommodations-panel';
import { SebPanel } from './seb-panel';

export const metadata = { title: 'Exam builder' };
export const dynamic = 'force-dynamic';

export default async function ExamPage({ params }: { params: Promise<{ examId: string }> }) {
  const profile = await requireGroup('examiner');
  const { examId } = await params;
  if (!Uuid.safeParse(examId).success) notFound();

  const supabase = await createClient();

  const { data: exam } = await supabase
    .from('exams')
    .select('id, title, description, status, owner_id, mode_key')
    .eq('id', examId)
    .maybeSingle();

  // RLS hides an exam this user cannot reach, so "no row" is a 404.
  if (!exam) notFound();

  const { data: versions } = await supabase
    .from('exam_versions')
    .select('id, version, settings_jsonb, published_at, summary_jsonb')
    .eq('exam_id', examId)
    .order('version', { ascending: false });

  const current = versions?.[0];

  const { data: sections } = current
    ? await supabase
        .from('sections')
        .select(
          `id, ord, title, duration_sec, scoring_policy_jsonb,
           section_rules!section_rules_section_id_fkey (
             id, ord, kind, question_version_id, pool_filter_jsonb, draw_count, marks_override
           )`,
        )
        .eq('exam_version_id', current.id)
        .order('ord')
    : { data: [] };

  // The banks this examiner may draw from, for the pool filter.
  const { data: banks } = await supabase
    .from('question_banks')
    .select('id, name')
    .eq('status', 'active')
    .order('name');

  // Live publish verdict, straight from lib/engine.
  const validation = current && !current.published_at ? await validateDraft(supabase, current.id) : null;

  /*
    The candidates a provision can be granted to. Read on the SERVER under this
    examiner's own permissions, so the picker can only ever offer somebody RLS
    already returned — and `accommodations`' own policy refuses the rest.
  */
  const { data: candidateRoles } = await supabase
    .from('user_roles')
    .select('user_id')
    .eq('role_key', 'student');

  const candidateIds = [...new Set((candidateRoles ?? []).map((row) => row.user_id))];

  const { data: candidateProfiles } = candidateIds.length
    ? await supabase
        .from('profiles')
        .select('id, full_name')
        .in('id', candidateIds)
        .order('full_name')
        .limit(500)
    : { data: [] };

  const candidates = (candidateProfiles ?? []).map((row) => ({
    id: row.id,
    name: row.full_name || row.id.slice(0, 8),
  }));

  const nameOf = (id: string) =>
    candidates.find((candidate) => candidate.id === id)?.name ?? id.slice(0, 8);

  /* The provisions already in force. RLS on `accommodations` decides the rows. */
  const { data: accommodations } = await supabase
    .from('accommodations')
    .select('id, user_id, time_multiplier, note')
    .eq('exam_id', examId)
    .order('created_at');

  /* Does this version's frozen policy require Safe Exam Browser? */
  const sebSettings = (current?.settings_jsonb as { seb?: { require_seb?: boolean } } | null)?.seb;
  const requireSeb = sebSettings?.require_seb === true;

  /*
    The SEB status. `sebConfigStatus()` IS the authorisation — it asks
    `get_exam_seb_status()` as the caller — and it carries no key, by
    construction.
  */
  const seb = current ? await sebConfigStatus(supabase, current.id) : null;

  return (
    <AppShell
      title={exam.title}
      subtitle={exam.description || 'No description.'}
      profile={profile}
      breadcrumb={[
        { label: 'Faculty overview', href: '/examiner' },
        { label: 'Examinations', href: '/examiner/exams' },
      ]}
      pageLabel="Section builder"
      actions={
        <span className="row">
          <span className="badge gray">{exam.status}</span>
          <span className="badge blue">{exam.mode_key}</span>
        </span>
      }
    >
      <p className="muted">
        {exam.description || 'No description.'} · status <strong>{exam.status}</strong> · mode{' '}
        <code>{exam.mode_key}</code>
      </p>

      {current ? (
        <ExamBuilder
          examId={exam.id}
          version={{
            id: current.id,
            version: current.version,
            publishedAt: current.published_at,
            settings: current.settings_jsonb,
            summary: current.summary_jsonb,
          }}
          sections={(sections ?? []).map((section) => ({
            id: section.id,
            ord: section.ord,
            title: section.title,
            durationSec: section.duration_sec,
            scoringPolicy: section.scoring_policy_jsonb,
            rules: (section.section_rules ?? []).map((rule) => ({
              id: rule.id,
              ord: rule.ord,
              kind: rule.kind as 'fixed' | 'draw',
              questionVersionId: rule.question_version_id,
              poolFilter: rule.pool_filter_jsonb,
              drawCount: rule.draw_count,
              marksOverride: rule.marks_override === null ? null : Number(rule.marks_override),
            })),
          }))}
          banks={banks ?? []}
          validation={
            validation === null
              ? null
              : 'error' in validation
                ? { publishable: false, error: validation.error, issues: validation.details }
                : { publishable: true, report: validation.report }
          }
        />
      ) : (
        <p className="alert">This exam has no version yet.</p>
      )}

      {/*
        Two Pass-2/Pass-11 features that had no console surface at all until the
        integration pass. Both sit OUTSIDE the builder's frozen/draft split on
        purpose: a provision belongs to the exam rather than to a version, and a
        Browser Exam Key must be rotatable after publication or a lab upgrade
        would force a re-publish.
      */}
      <AccommodationsPanel
        examId={exam.id}
        candidates={candidates}
        rows={(accommodations ?? []).map((row) => ({
          id: row.id,
          userId: row.user_id,
          userName: nameOf(row.user_id),
          timeMultiplier: Number(row.time_multiplier),
          note: row.note ?? '',
        }))}
      />

      {current ? (
        <SebPanel
          versionId={current.id}
          requireSeb={requireSeb}
          initialStatus={seb && !('error' in seb) ? seb.status : null}
          loadError={seb && 'error' in seb ? seb.error : null}
        />
      ) : null}

      {versions && versions.length > 1 ? (
        <section className="panel">
          <h2>Version history</h2>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Version</th>
                  <th>Published</th>
                  <th>Items</th>
                  <th>Marks</th>
                </tr>
              </thead>
              <tbody>
                {versions.map((version) => {
                  const summary = version.summary_jsonb as
                    | { totalItems?: number; totalMarks?: number }
                    | null;
                  return (
                    <tr key={version.id}>
                      <td>v{version.version}</td>
                      <td className="muted">
                        {version.published_at
                          ? new Date(version.published_at).toISOString()
                          : 'draft'}
                      </td>
                      <td className="muted">{summary?.totalItems ?? '—'}</td>
                      <td className="muted">{summary?.totalMarks ?? '—'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

    </AppShell>
  );
}
