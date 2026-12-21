import { requireGroup } from '@/lib/auth/guard';
import { BanksScreen } from '@/app/_screens/banks-screen';

export const metadata = { title: 'Question bank' };
export const dynamic = 'force-dynamic';

/**
 * Question bank — the Faculty workspace's route.
 *
 * The screen itself is shared with the Administrator console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function BanksExaminerPage() {
  const profile = await requireGroup('examiner');
  return <BanksScreen profile={profile} kind="examiner" />;
}
