import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { CreateExamForm } from './create-exam-form';

export const metadata = { title: 'Exams · Exam Portal' };
export const dynamic = 'force-dynamic';

export default async function ExamsPage() {
  const profile = await requireGroup('examiner');
  const supabase = await createClient();

  const { data: exams } = await supabase
    .from('exams')
    .select(
      `id, title, description, status, owner_id, created_at,
       exam_versions!exam_versions_exam_id_fkey ( id, version, published_at )`,
    )
    .order('created_at', { ascending: false });

  return (
    <ConsoleShell title="Exams" profile={profile}>
      <section className="card">
        <h2>Your exams</h2>
        {exams && exams.length > 0 ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Status</th>
                  <th>Versions</th>
                  <th>Owner</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {exams.map((exam) => {
                  const versions = exam.exam_versions ?? [];
                  const published = versions.filter((v) => v.published_at !== null).length;
                  return (
                    <tr key={exam.id}>
                      <td>
                        <strong>{exam.title}</strong>
                        {exam.description ? (
                          <>
                            <br />
                            <span className="muted">{exam.description}</span>
                          </>
                        ) : null}
                      </td>
                      <td>{exam.status}</td>
                      <td className="muted">
                        {versions.length} ({published} published)
                      </td>
                      <td className="muted">
                        {exam.owner_id === profile.id ? 'you' : exam.owner_id.slice(0, 8)}
                      </td>
                      <td>
                        <Link href={`/examiner/exams/${exam.id}`}>Open →</Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No exams yet. Create one below.</p>
        )}
      </section>

      <CreateExamForm />

      <p>
        <Link href="/examiner/schedules">Schedules →</Link>
        {' · '}
        <Link href="/examiner/banks">Question banks →</Link>
      </p>
    </ConsoleShell>
  );
}
