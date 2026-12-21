import { requireGroup } from '@/lib/auth/guard';
import { GradingScreen } from '@/app/_screens/grading-screen';

export const metadata = { title: 'Evaluation' };
export const dynamic = 'force-dynamic';

/**
 * Evaluation — the Faculty workspace's route.
 *
 * The screen itself is shared with the Administrator console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function GradingExaminerPage() {
  const profile = await requireGroup('examiner');
  return <GradingScreen profile={profile} kind="examiner" />;
}
