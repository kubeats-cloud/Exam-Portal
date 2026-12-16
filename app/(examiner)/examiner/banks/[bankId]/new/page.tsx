import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { QuestionComposer } from './question-composer';

export const metadata = { title: 'New question · Exam Portal' };
export const dynamic = 'force-dynamic';

/**
 * Author one question into a bank (Pass 7).
 *
 * The page establishes only that the bank is reachable; everything else happens
 * through `POST /api/v1/banks/:bankId/questions`, which writes through the same
 * `import_questions_batch()` RPC the XLSX and PDF paths use.
 */
export default async function NewQuestionPage({
  params,
}: {
  params: Promise<{ bankId: string }>;
}) {
  const profile = await requireGroup('examiner');
  const { bankId } = await params;

  if (!Uuid.safeParse(bankId).success) notFound();

  const supabase = await createClient();

  const { data: bank } = await supabase
    .from('question_banks')
    .select('id, name, status')
    .eq('id', bankId)
    .maybeSingle();

  // RLS hides a bank this user cannot reach, so "no row" is the same as 404.
  if (!bank) notFound();

  return (
    <ConsoleShell title={`New question · ${bank.name}`} profile={profile}>
      {bank.status !== 'active' ? (
        <p className="alert" role="alert">
          This bank is archived, so nothing can be added to it.
        </p>
      ) : (
        <QuestionComposer bankId={bank.id} bankName={bank.name} />
      )}
    </ConsoleShell>
  );
}
