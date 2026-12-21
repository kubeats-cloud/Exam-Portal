import { requireGroup } from '@/lib/auth/guard';
import { GradingScreen } from '@/app/_screens/grading-screen';

export const metadata = { title: 'Evaluation' };
export const dynamic = 'force-dynamic';

/**
 * Evaluation — the Administrator workspace's route.
 *
 * The screen itself is shared with the Faculty console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function GradingAdminPage() {
  const profile = await requireGroup('admin');
  return <GradingScreen profile={profile} kind="admin" />;
}
