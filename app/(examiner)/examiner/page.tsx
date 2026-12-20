import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';

export const metadata = { title: 'Examiner · KU Exam360' };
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
    <ConsoleShell
      title="Examiner console"
      subtitle="Author questions, build papers, schedule sittings, and mark what a person must mark."
      profile={profile}
      denied={denied}
    >
      {/*
        Pass 14. The three places an examiner starts work, as cards rather than
        a list of links — the reference sheet's faculty workspace. Every
        destination here was already reachable from this page; only the
        presentation changed, and no query was added to fill a tile.
      */}
      <div className="card-grid">
        <section className="card card-feature">
          <h2>Question bank</h2>
          <p>Author, review and version the questions a paper is built from.</p>
          <div className="btn-row">
            <Link className="btn" href="/examiner/banks">
              Browse banks
            </Link>
            <Link className="btn btn-secondary" href="/examiner/import">
              Import
            </Link>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>
            Spreadsheet, PDF and QTI 2.1 packages all land on the same review screen.
          </p>
        </section>

        <section className="card card-feature">
          <h2>Exams</h2>
          <p>Compose sections, set the rules, publish a version and schedule it.</p>
          <div className="btn-row">
            <Link className="btn" href="/examiner/exams">
              Build exams
            </Link>
            <Link className="btn btn-secondary" href="/examiner/schedules">
              Schedules
            </Link>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>
            Selection, shuffling and scoring live in <code>lib/engine</code>, never in a component.
          </p>
        </section>

        <section className="card card-feature">
          <h2>Marking</h2>
          <p>Essays, file answers and photographed working, marked by a person.</p>
          <div className="btn-row">
            <Link className="btn" href="/examiner/grading">
              Open the grading queue
            </Link>
          </div>
          <p className="muted" style={{ marginBottom: 0 }}>
            Marking is blind by default: you are shown a question and an answer, not whose it is.
          </p>
        </section>
      </div>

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
    </ConsoleShell>
  );
}
