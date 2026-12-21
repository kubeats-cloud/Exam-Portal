import { requireGroup } from '@/lib/auth/guard';
import { CohortsScreen } from '@/app/_screens/cohorts-screen';

export const metadata = { title: 'Cohorts' };
export const dynamic = 'force-dynamic';

/** Cohort management, in the Administrator workspace. */
export default async function AdminCohortsPage() {
  const profile = await requireGroup('admin');
  return <CohortsScreen profile={profile} kind="admin" />;
}
