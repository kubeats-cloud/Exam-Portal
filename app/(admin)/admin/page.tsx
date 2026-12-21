import { requireGroup } from '@/lib/auth/guard';
import { OverviewScreen } from '@/app/_screens/overview-screen';

export const metadata = { title: 'Overview' };
export const dynamic = 'force-dynamic';

/**
 * The Administrator overview — the prototype's `dashboardAdmin(false)`.
 *
 * One screen serves both staff workspaces, as the reference's one function
 * serves both of its menus; `kind` chooses the heading and the figures.
 */
export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('admin');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;

  return <OverviewScreen profile={profile} kind="admin" denied={denied} />;
}
