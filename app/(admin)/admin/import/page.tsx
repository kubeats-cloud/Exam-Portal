import { requireGroup } from '@/lib/auth/guard';
import { ImportScreen } from '@/app/_screens/import-screen';

export const metadata = { title: 'Import questions' };
export const dynamic = 'force-dynamic';

/**
 * Import questions — the Administrator workspace's route.
 *
 * The screen itself is shared with the Faculty console (see
 * `app/_screens/console.ts` for why it is one component and not two). This file
 * authorises and renders it.
 */
export default async function ImportAdminPage() {
  const profile = await requireGroup('admin');
  return <ImportScreen profile={profile} kind="admin" />;
}
