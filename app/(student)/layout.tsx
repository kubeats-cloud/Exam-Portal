import { requireGroup } from '@/lib/auth/guard';

/**
 * Gate for the (student) route group. requireGroup() resolves the session, checks
 * the roles allowed by ROUTE_GROUP_ROLES.student and redirects before any page in
 * this group renders.
 */
export default async function StudentGroupLayout({ children }: { children: React.ReactNode }) {
  await requireGroup('student');
  return <>{children}</>;
}
