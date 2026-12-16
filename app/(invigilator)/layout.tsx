import { requireGroup } from '@/lib/auth/guard';

/**
 * Gate for the (invigilator) route group. requireGroup() resolves the session, checks
 * the roles allowed by ROUTE_GROUP_ROLES.invigilator and redirects before any page in
 * this group renders.
 */
export default async function InvigilatorGroupLayout({ children }: { children: React.ReactNode }) {
  await requireGroup('invigilator');
  return <>{children}</>;
}
