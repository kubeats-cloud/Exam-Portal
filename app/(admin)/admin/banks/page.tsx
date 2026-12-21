import { requireGroup } from '@/lib/auth/guard';
import { BanksScreen } from '@/app/_screens/banks-screen';

export const metadata = { title: 'Question bank' };
export const dynamic = 'force-dynamic';

/**
 * Question bank — the Administrator workspace's route.
 *
 * The screen itself is shared with the Faculty console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function BanksAdminPage() {
  const profile = await requireGroup('admin');
  return <BanksScreen profile={profile} kind="admin" />;
}
