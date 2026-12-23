import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { csvResponse } from '@/app/_screens/csv';

export const dynamic = 'force-dynamic';

/** The candidate roster, as CSV. */
export async function GET(): Promise<Response> {
  await requireGroup('admin');
  const supabase = await createClient();

  const [
    { data: profiles, error: profilesError },
    { data: roles, error: rolesError },
    { data: memberships, error: membershipsError },
  ] = await Promise.all([
    supabase.from('profiles').select('id, full_name, status').order('full_name').limit(5000),
    supabase.from('user_roles').select('user_id, role_key'),
    supabase.from('cohort_members').select('user_id, cohorts(name)'),
  ]);

  if (profilesError || rolesError || membershipsError) {
    return new Response('The export could not be read. Try again.', { status: 500 });
  }

  const rolesByUser = new Map<string, string[]>();
  for (const row of roles ?? []) {
    rolesByUser.set(row.user_id, [...(rolesByUser.get(row.user_id) ?? []), row.role_key]);
  }

  const cohortsByUser = new Map<string, string[]>();
  for (const row of memberships ?? []) {
    const cohort = row.cohorts as unknown as { name: string } | null;
    if (cohort) {
      cohortsByUser.set(row.user_id, [...(cohortsByUser.get(row.user_id) ?? []), cohort.name]);
    }
  }

  const rows: unknown[][] = [
    ['Name', 'Profile id', 'Roles', 'Cohorts', 'Status'],
    ...(profiles ?? []).map((row) => [
      row.full_name,
      row.id,
      (rolesByUser.get(row.id) ?? []).join(' '),
      (cohortsByUser.get(row.id) ?? []).join(' | '),
      row.status,
    ]),
  ];

  return csvResponse('roster.csv', rows);
}
