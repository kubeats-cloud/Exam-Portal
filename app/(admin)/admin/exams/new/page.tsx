import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { ExamWizard } from '@/app/_screens/exam-wizard';
import { CONSOLE_BASE, consoleCrumb } from '@/app/_screens/console';

export const metadata = { title: 'Create examination' };
export const dynamic = 'force-dynamic';

/**
 * Create examination — the prototype's eight-step `builder()`, in the
 * Administrator workspace.
 *
 * The banks and cohorts are read on the SERVER under this user's own
 * permissions, so the wizard can only ever offer what RLS already returned.
 */
export default async function AdminExamWizardPage() {
  const profile = await requireGroup('admin');
  const supabase = await createClient();

  const [{ data: banks }, { data: cohorts }] = await Promise.all([
    supabase.from('question_banks').select('id, name').eq('status', 'active').order('name'),
    // Archived cohorts are deliberately not offered (migration 0020).
    supabase.from('cohorts').select('id, name').eq('status', 'active').order('name'),
  ]);

  return (
    <AppShell
      title="Create examination"
      subtitle="Configure the assessment before publishing."
      profile={profile}
      breadcrumb={[consoleCrumb('admin'), { label: 'Examinations', href: `${CONSOLE_BASE['admin']}/exams` }]}
      pageLabel="Create examination"
    >
      <ExamWizard
        banks={banks ?? []}
        cohorts={cohorts ?? []}
        basePath={CONSOLE_BASE['admin']}
      />
    </AppShell>
  );
}
