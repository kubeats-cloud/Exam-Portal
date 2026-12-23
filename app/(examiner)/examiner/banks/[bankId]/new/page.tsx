import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { QuestionComposer } from './question-composer';

export const metadata = { title: 'New question' };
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

  const { data: bank, error } = await supabase
    .from('question_banks')
    .select('id, name, status')
    .eq('id', bankId)
    .maybeSingle();

  if (error) {
    return (
      <AppShell title="New question" profile={profile}>
        <p className="alert" role="alert">
          This bank could not be loaded. Reload the page to try again.
        </p>
      </AppShell>
    );
  }
  // RLS hides a bank this user cannot reach, so "no row" is the same as 404.
  if (!bank) notFound();

  return (
    <AppShell
      title="New question"
      subtitle={bank.name}
      profile={profile}
      breadcrumb={[
        { label: 'Faculty overview', href: '/examiner' },
        { label: 'Question bank', href: '/examiner/banks' },
        { label: bank.name, href: `/examiner/banks/${bank.id}` },
      ]}
      pageLabel="New question"
    >
      {bank.status !== 'active' ? (
        <p className="alert" role="alert">
          This bank is archived, so nothing can be added to it.
        </p>
      ) : (
        <QuestionComposer bankId={bank.id} bankName={bank.name} />
      )}
    </AppShell>
  );
}
