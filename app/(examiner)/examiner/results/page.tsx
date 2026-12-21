import { requireGroup } from '@/lib/auth/guard';
import { ResultsScreen } from '@/app/_screens/results-screen';

export const metadata = { title: 'Results & analytics' };
export const dynamic = 'force-dynamic';

/**
 * Results & analytics — the Faculty workspace's route.
 *
 * The screen itself is shared with the Administrator console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function ResultsExaminerPage() {
  const profile = await requireGroup('examiner');
  return <ResultsScreen profile={profile} kind="examiner" />;
}
