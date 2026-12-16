import { requireGroup } from '@/lib/auth/guard';

/**
 * Gate for the (admin) route group. requireGroup() resolves the session, checks
 * the roles allowed by ROUTE_GROUP_ROLES.admin and redirects before any page in
 * this group renders.
 */
export default async function AdminGroupLayout({ children }: { children: React.ReactNode }) {
  await requireGroup('admin');
  return <>{children}</>;
}
