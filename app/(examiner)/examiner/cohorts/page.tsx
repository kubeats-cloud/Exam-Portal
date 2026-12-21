import { requireGroup } from '@/lib/auth/guard';
import { CohortsScreen } from '@/app/_screens/cohorts-screen';

export const metadata = { title: 'Cohorts' };
export const dynamic = 'force-dynamic';

/**
 * Cohort management, in the Faculty workspace.
 *
 * The same component and the same SQL as `/admin/cohorts`, under the same
 * policies, returning different rows — the console split's whole rule. An
 * examiner is named by `cohorts_insert_staff`, so this is not a read-only copy:
 * they create and archive their own cohorts here. What they cannot do is read
 * the candidate DIRECTORY, so the member picker is empty for them and says
 * which role can fill it.
 */
export default async function ExaminerCohortsPage() {
  const profile = await requireGroup('examiner');
  return <CohortsScreen profile={profile} kind="examiner" />;
}
