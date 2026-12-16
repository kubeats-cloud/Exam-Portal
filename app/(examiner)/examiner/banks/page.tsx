import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { CreateBankForm } from './create-bank-form';

export const metadata = { title: 'Question banks · Exam Portal' };
export const dynamic = 'force-dynamic';

export default async function BanksPage() {
  const profile = await requireGroup('examiner');
  const supabase = await createClient();

  const { data: banks } = await supabase
    .from('question_banks')
    .select('id, name, description, owner_id, status, created_at')
    .order('name');

  // Counting questions per bank is a separate read because RLS reaches them
  // through the bank, not the other way round.
  const { data: questions } = await supabase.from('questions').select('id, bank_id, status');

  const counts = new Map<string, number>();
  for (const question of questions ?? []) {
    counts.set(question.bank_id, (counts.get(question.bank_id) ?? 0) + 1);
  }

  return (
    <ConsoleShell title="Question banks" profile={profile}>
      <section className="card">
        <h2>Your banks</h2>
        {banks && banks.length > 0 ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Questions</th>
                  <th>Status</th>
                  <th>Owner</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {banks.map((bank) => (
                  <tr key={bank.id}>
                    <td>
                      <strong>{bank.name}</strong>
                      {bank.description ? (
                        <>
                          <br />
                          <span className="muted">{bank.description}</span>
                        </>
                      ) : null}
                    </td>
                    <td>{counts.get(bank.id) ?? 0}</td>
                    <td>{bank.status}</td>
                    <td className="muted">
                      {bank.owner_id === profile.id ? 'you' : bank.owner_id.slice(0, 8)}
                    </td>
                    <td>
                      <Link href={`/examiner/banks/${bank.id}`}>Browse →</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">No banks yet. Create one below, then import questions into it.</p>
        )}
      </section>

      <CreateBankForm />

      <p>
        <Link href="/examiner/import">Import questions from XLSX →</Link>
      </p>
    </ConsoleShell>
  );
}
