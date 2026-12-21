import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { HelpCentre } from '@/app/_components/help-centre';

export const metadata = { title: 'Help centre' };
export const dynamic = 'force-dynamic';

/**
 * Help centre — the prototype's `help()`, invigilator side.
 *
 * The same component the student's help page renders, exactly as the reference
 * shares one `help()` between the two roles; the audience decides which
 * questions are answered.
 */
export default async function InvigilatorHelpPage() {
  const profile = await requireGroup('invigilator');

  return (
    <AppShell
      title="Help centre"
      subtitle="Running an examination, and what each invigilator action does."
      profile={profile}
    >
      <HelpCentre audience="invigilator" />
    </AppShell>
  );
}
