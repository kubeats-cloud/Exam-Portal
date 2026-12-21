import { requireGroup } from '@/lib/auth/guard';
import { OverviewScreen } from '@/app/_screens/overview-screen';

export const metadata = { title: 'Faculty overview' };
export const dynamic = 'force-dynamic';

/**
 * The Faculty overview — the prototype's `dashboardAdmin(true)`.
 *
 * One screen serves both staff workspaces, as the reference's one function
 * serves both of its menus; `kind` chooses the heading and the figures.
 */
export default async function ExaminerPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('examiner');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;

  return <OverviewScreen profile={profile} kind="examiner" denied={denied} />;
}
