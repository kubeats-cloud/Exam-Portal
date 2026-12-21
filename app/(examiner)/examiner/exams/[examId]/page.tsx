import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { validateDraft } from '@/lib/services/exams';
import { ExamBuilder } from './exam-builder';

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
