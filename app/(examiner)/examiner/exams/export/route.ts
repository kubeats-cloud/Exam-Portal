import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { csvResponse } from '@/app/_screens/csv';

export const dynamic = 'force-dynamic';

/** Every exam this user can see, as CSV. */
export async function GET(): Promise<Response> {
  await requireGroup('examiner');
  const supabase = await createClient();

  const { data, error } = await supabase
    .from('exams')
    .select(
      `id, title, description, status, mode_key, created_at,
       exam_versions!exam_versions_exam_id_fkey ( version, published_at )`,
    )
    .order('created_at', { ascending: false });

  if (error) {
    return new Response('The export could not be read. Try again.', { status: 500 });
  }

  const rows: unknown[][] = [
    ['Examination', 'Description', 'Mode', 'Status', 'Versions', 'Published versions', 'Created'],
    ...(data ?? []).map((exam) => {
      const versions = exam.exam_versions ?? [];
      return [
        exam.title,
        exam.description,
        exam.mode_key,
        exam.status,
        versions.length,
        versions.filter((version) => version.published_at !== null).length,
        exam.created_at,
      ];
    }),
  ];

  return csvResponse('examinations.csv', rows);
}
