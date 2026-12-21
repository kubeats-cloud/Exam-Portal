import { requireGroup } from '@/lib/auth/guard';
import { SettingsScreen } from '@/app/_screens/settings-screen';

export const metadata = { title: 'System settings' };
export const dynamic = 'force-dynamic';

/** System settings — the prototype's Administrator menu item, on real data. */
export default async function SettingsPage() {
  const profile = await requireGroup('admin');
  return <SettingsScreen profile={profile} kind="admin" />;
}
