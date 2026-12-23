import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { loadLiveBoard } from '@/lib/services/invigilation';
import { AppShell } from '@/app/_components/app-shell';
import { integrityFor } from '../../_data';
import { LiveBoard } from './live-board';

export const metadata = {
  title: 'Live session',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

/**
 * The invigilator's live view of one sitting (docs/BUILD-SPEC.md §12).
 *
 * The server renders the first board so the page is useful before any JavaScript
 * runs — an invigilator opening this during an exam should not look at a spinner
 * — and the client component then keeps it fresh by polling the same endpoint.
 */
export default async function LiveSessionPage({
  params,
}: {
  params: Promise<{ scheduleId: string }>;
}) {
  const profile = await requireGroup('invigilator');
  const { scheduleId } = await params;

  if (!Uuid.safeParse(scheduleId).success) notFound();

  const supabase = await createClient();
  const outcome = await loadLiveBoard(supabase, scheduleId);

  // RLS hides another org's schedule, so "not found" is also "not yours".
  if ('error' in outcome) {
    if (outcome.status === 404 || outcome.status === 403) notFound();
    return (
      <AppShell
        title="Exam session"
        profile={profile}
        breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
      >
        <p className="alert" role="alert">
          This sitting could not be loaded. Reload the page to try again.
        </p>
      </AppShell>
    );
  }

  const integrity = await integrityFor(supabase, scheduleId);

  return (
    <AppShell
      title={outcome.board.examTitle || 'Exam session'}
      subtitle={outcome.board.scheduleName || undefined}
      profile={profile}
      breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
      pageLabel="Live board"
    >
      <LiveBoard scheduleId={scheduleId} initial={outcome.board} onExceed={integrity?.onExceed ?? null} />
    </AppShell>
  );
}
