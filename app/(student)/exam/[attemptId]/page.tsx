import { notFound, redirect } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { loadAttemptState } from '@/lib/services/attempts';
import { ExamRunner } from './runner';

export const metadata = {
  title: 'Exam · Exam Portal',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

/**
 * The runner's server shell.
 *
 * Deliberately thin: it authorises, loads the attempt once so the first paint is
 * not blank, and hands over to a client component. Everything after this point is
 * client-rendered with minimal dependencies (docs/BUILD-SPEC.md §10) — the exam
 * must keep working when the network does not.
 */
export default async function ExamPage({ params }: { params: Promise<{ attemptId: string }> }) {
  const profile = await requireGroup('student');
  const { attemptId } = await params;

  if (!Uuid.safeParse(attemptId).success) notFound();

  const supabase = await createClient();
  const outcome = await loadAttemptState(supabase, attemptId);

  // RLS hides another candidate's attempt, so "not found" is also "not yours".
  if ('error' in outcome) {
    if (outcome.status === 404) notFound();
    redirect(`/student?error=${encodeURIComponent(outcome.error)}`);
  }

  return (
    <ExamRunner
      attemptId={attemptId}
      initial={outcome.state}
      candidateName={profile.full_name || profile.email}
    />
  );
}
