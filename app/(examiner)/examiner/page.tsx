import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';

export const metadata = { title: 'Examiner · Exam Portal' };
export const dynamic = 'force-dynamic';

export default async function ExaminerPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('examiner');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;

  const supabase = await createClient();
  const { data: cohorts } = await supabase.from('cohorts').select('id, name').order('name');

  return (
    <ConsoleShell title="Examiner console" profile={profile} denied={denied}>
      <section className="card">
        <h2>Cohorts in your organisation</h2>
        {cohorts && cohorts.length > 0 ? (
          <ul>
            {cohorts.map((c) => (
              <li key={c.id}>{c.name}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">No cohorts visible.</p>
        )}
      </section>

      <section className="card">
        <h2>Question bank</h2>
        <p>
          <Link href="/examiner/banks">Browse question banks →</Link>
          <br />
          <Link href="/examiner/import">Import questions from XLSX →</Link>
        </p>
      </section>

      <section className="card">
        <h2>Exams</h2>
        <p>
          <Link href="/examiner/exams">Build and publish exams →</Link>
          <br />
          <Link href="/examiner/schedules">Schedules and assignments →</Link>
        </p>
        <p className="muted" style={{ marginBottom: 0 }}>
          Selection, shuffling and scoring live in <code>lib/engine</code>, never in a component.
        </p>
      </section>

      <section className="card">
        <h2>Marking</h2>
        <p>
          <Link href="/examiner/grading">Questions waiting to be marked →</Link>
        </p>
        <p className="muted" style={{ marginBottom: 0 }}>
          Essays, file answers and photographed working are marked by a person. Marking is blind
          by default: you are shown a question and an answer, not whose it is.
        </p>
      </section>
    </ConsoleShell>
  );
}
