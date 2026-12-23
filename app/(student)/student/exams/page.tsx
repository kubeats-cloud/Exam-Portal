import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Tabs, TabLink } from '@/app/_components/kit';
import { ExamCards } from '../exam-cards';
import { loadCandidateExams, notificationsFor } from '../_data';

export const metadata = { title: 'My examinations' };
export const dynamic = 'force-dynamic';

const FILTERS = ['All', 'Upcoming', 'Completed'] as const;
type Filter = (typeof FILTERS)[number];

/**
 * My examinations — the prototype's `myexams()`.
 *
 * `head()`, the three-tab strip, and the exam-card grid. The reference keeps
 * the filter in a module variable and re-renders; here it is a query parameter,
 * so the page stays a Server Component, a tab is a real link, and a candidate
 * can bookmark or share "my completed exams".
 *
 * The buckets are the reference's three. "Live" rows sit under Upcoming
 * alongside the ones still to open, because both are things that have not
 * happened yet — and a live one is unmissable: it carries a red dot badge and
 * sorts first.
 */
export default async function StudentExamsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('student');
  const params = await searchParams;
  const requested = typeof params.filter === 'string' ? params.filter : 'All';
  const filter: Filter = (FILTERS as readonly string[]).includes(requested)
    ? (requested as Filter)
    : 'All';

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);

  if (exams.error) {
    return (
      <AppShell title="My examinations" profile={profile}>
        <p className="alert" role="alert">
          {exams.error}
        </p>
      </AppShell>
    );
  }

  const shown =
    filter === 'Upcoming'
      ? [...exams.openNow, ...exams.upcoming]
      : filter === 'Completed'
        ? exams.completed
        : exams.rows;

  return (
    <AppShell
      title="My examinations"
      subtitle="Review scheduled assessments and completed attempts."
      profile={profile}
      notifications={notificationsFor(exams)}
    >
      <Tabs>
        {FILTERS.map((name) => (
          <TabLink
            key={name}
            href={name === 'All' ? '/student/exams' : `/student/exams?filter=${name}`}
            active={filter === name}
            data-testid={`tab-${name.toLowerCase()}`}
          >
            {name}
          </TabLink>
        ))}
      </Tabs>

      {shown.length === 0 ? (
        <div className="panel">
          <div className="empty">
            {filter === 'Completed'
              ? 'You have not completed an examination on this portal yet.'
              : 'Nothing scheduled yet. An examination appears here once your cohort is assigned to a sitting.'}
          </div>
        </div>
      ) : (
        <ExamCards rows={shown} />
      )}
    </AppShell>
  );
}
