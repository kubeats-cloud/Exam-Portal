import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { loadGradingItem } from '@/lib/services/grading';
import { MarkingScreen } from './marking-screen';

export const metadata = { title: 'Mark' };
export const dynamic = 'force-dynamic';

/**
 * Marking one item.
 *
 * The page authorises and loads; everything confidential is decided inside
 * `get_grading_item()` — the rubric, the answer, this marker's own previous mark,
 * the existence of a peer's mark but not its value, and a candidate's name only
 * when the exam has switched blind marking off.
 */
export default async function MarkingPage({
  params,
}: {
  params: Promise<{ attemptItemId: string }>;
}) {
  const profile = await requireGroup('examiner');
  const { attemptItemId } = await params;

  if (!Uuid.safeParse(attemptItemId).success) notFound();

  const supabase = await createClient();
  const outcome = await loadGradingItem(supabase, attemptItemId);

  if ('error' in outcome) {
    return (
      <AppShell title="Marking" profile={profile}>
        <p className="alert" role="alert" data-testid="grading-error">
          {outcome.error}
        </p>
      </AppShell>
    );
  }

  return (
    <AppShell
      title={`Question ${outcome.item.position}`}
      subtitle={[
        outcome.item.rubric ? 'Mark against the rubric.' : 'Read the answer and record a mark.',
        ...(outcome.item.candidateName === null ? ['You are not shown whose work this is.'] : []),
      ].join(' ')}
      profile={profile}
      breadcrumb={[
        { label: 'Faculty overview', href: '/examiner' },
        { label: 'Answer evaluation', href: '/examiner/grading' },
      ]}
      pageLabel="Marking"
    >
      <MarkingScreen item={outcome.item} />
    </AppShell>
  );
}
