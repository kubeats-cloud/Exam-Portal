import { requireGroup } from '@/lib/auth/guard';
import { SchedulesScreen } from '@/app/_screens/schedules-screen';

export const metadata = { title: 'Schedules & batches' };
export const dynamic = 'force-dynamic';

/**
 * Schedules & batches — the Faculty workspace's route.
 *
 * The screen itself is shared with the Administrator console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function SchedulesExaminerPage() {
  const profile = await requireGroup('examiner');
  return <SchedulesScreen profile={profile} kind="examiner" />;
}
