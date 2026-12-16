import { requireGroup } from '@/lib/auth/guard';

/**
 * Gate for the (examiner) route group. requireGroup() resolves the session, checks
 * the roles allowed by ROUTE_GROUP_ROLES.examiner and redirects before any page in
 * this group renders.
 */
export default async function ExaminerGroupLayout({ children }: { children: React.ReactNode }) {
  await requireGroup('examiner');
  return <>{children}</>;
}
