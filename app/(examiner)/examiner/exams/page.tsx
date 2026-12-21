import { requireGroup } from '@/lib/auth/guard';
import { ExamsScreen } from '@/app/_screens/exams-screen';

export const metadata = { title: 'Examinations' };
export const dynamic = 'force-dynamic';

/**
 * Examinations — the Faculty workspace's route.
 *
 * The screen itself is shared with the Administrator console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function ExamsExaminerPage() {
  const profile = await requireGroup('examiner');
  return <ExamsScreen profile={profile} kind="examiner" />;
}
