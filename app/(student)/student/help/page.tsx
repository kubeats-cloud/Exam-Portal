import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { HelpCentre } from '@/app/_components/help-centre';
import { loadCandidateExams, notificationsFor } from '../_data';

export const metadata = { title: 'Help centre' };
export const dynamic = 'force-dynamic';

/**
 * Help centre — the prototype's `help()`, student side.
 *
 * The screen itself is `HelpCentre`, shared with the invigilator exactly as the
 * reference shares it. This page is the shell and the audience.
 */
export default async function StudentHelpPage() {
  const profile = await requireGroup('student');

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);

  return (
    <AppShell
      title="Help centre"
      subtitle="Exam support and common questions."
      profile={profile}
      notifications={notificationsFor(exams)}
    >
      <HelpCentre audience="student" />
    </AppShell>
  );
}
