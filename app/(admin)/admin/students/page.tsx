import { requireGroup } from '@/lib/auth/guard';
import { StudentsScreen } from '@/app/_screens/students-screen';

export const metadata = { title: 'Student management' };
export const dynamic = 'force-dynamic';

/** Student management — the prototype's Administrator menu item, on real data. */
export default async function StudentsPage() {
  const profile = await requireGroup('admin');
  return <StudentsScreen profile={profile} kind="admin" />;
}
