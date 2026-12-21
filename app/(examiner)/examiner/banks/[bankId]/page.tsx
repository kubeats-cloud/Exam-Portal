import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { RevealAnswerKey } from './reveal-answer-key';

export const metadata = { title: 'Bank' };
export const dynamic = 'force-dynamic';

export default async function BankPage({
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
    .select('id, name, description, status, owner_id')
    .eq('id', bankId)
    .maybeSingle();

  // RLS hides a bank this user cannot reach, so "no row" is the same as 404.
  if (!bank) notFound();

  // Columns are listed explicitly and answer_key_jsonb is absent. Even `*` would
  // be refused: `authenticated` has no SELECT grant on that column (0002 §5).
  const { data: questions } = await supabase
    .from('questions')
    .select(
      `id, status, tags, difficulty, external_ref, current_version_id,
       question_versions!question_versions_question_id_fkey (
         id, version, type, stem_rich, payload_jsonb, default_marks, negative_marks
       )`,
    )
    .eq('bank_id', bankId)
    .order('created_at');

  return (
    <AppShell
      title={bank.name}
      subtitle={bank.description || 'Question bank'}
      profile={profile}
      breadcrumb={[
        { label: 'Faculty overview', href: '/examiner' },
        { label: 'Question bank', href: '/examiner/banks' },
      ]}
      pageLabel="Browse questions"
      actions={
        <>
          <Link className="btn outline" href="/examiner/import">
            Import questions
          </Link>
          <Link className="btn primary" href={`/examiner/banks/${bankId}/new`}>
            Add question
          </Link>
        </>
      }
    >
      <p className="muted">
        {bank.description || 'No description.'} · {questions?.length ?? 0} questions ·{' '}
        {bank.owner_id === profile.id ? 'owned by you' : 'owned by a colleague'}
      </p>

      <p>
        <Link className="btn primary" href={`/examiner/banks/${bankId}/new`}>
          Write a question
        </Link>{' '}
        <Link className="btn outline" href="/examiner/import">
          Import from a file
        </Link>{' '}
        {/*
          Pass 13. A plain link, because the response IS the file: the route
          authorises (a package contains the mark scheme), reads every answer key
          through get_answer_key() — which audits each one — and streams a zip.
          A fetch-and-blob would add a spinner and lose the browser's own
          download handling.
        */}
        <a className="btn outline" href={`/api/v1/banks/${bankId}/qti-export`}>
          Export as QTI 2.1
        </a>
      </p>

      <p className="muted">
        A QTI 2.1 export is a zip of standard <code>&lt;assessmentItem&gt;</code> XML plus an IMS
        manifest, readable by any QTI 2.1 system, and re-importable here. It contains the{' '}
        <strong>answer keys</strong>, so treat the file as you would a question paper. Coding
        questions are not included — QTI 2.1 has no interaction for them — and the package&rsquo;s
        README lists everything else the format cannot carry.
      </p>

      <section className="panel">
        <h2>Questions</h2>
        {questions && questions.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Ref</th>
                  <th>Type</th>
                  <th>Stem</th>
                  <th>Answers</th>
                  <th>Marks</th>
                  <th>Tags</th>
                  <th>Answer key</th>
                </tr>
              </thead>
              <tbody>
                {questions.map((question) => {
                  const versions = question.question_versions ?? [];
                  const current =
                    versions.find((v) => v.id === question.current_version_id) ?? versions[0];
                  const payload = current?.payload_jsonb as
                    | {
                        options?: Array<{ id: string; text: string }>;
                        prompts?: Array<{ id: string; text: string }>;
                        targets?: Array<{ id: string; text: string }>;
                        items?: Array<{ id: string; text: string }>;
                        tolerance?: { mode: string; value: number };
                        unit?: string;
                        media?: { stem?: unknown; parts?: Record<string, unknown> };
                      }
                    | null;

                  // matching lists its two columns, ordering its items, the
                  // choice types their options. One column, read by the type.
                  const answerList =
                    payload?.prompts && payload?.targets
                      ? `${payload.prompts.length} prompts → ${payload.targets.length} targets`
                      : payload?.items
                        ? payload.items.map((i) => `${i.id}. ${i.text}`).join(' · ')
                        : payload?.options
                          ? payload.options.map((o) => `${o.id}. ${o.text}`).join(' · ')
                          : payload?.tolerance
                            ? `±${payload.tolerance.value} ${payload.tolerance.mode}`
                            : '—';

                  const imageCount =
                    (payload?.media?.stem ? 1 : 0) +
                    Object.keys(payload?.media?.parts ?? {}).length;

                  return (
                    <tr key={question.id}>
                      <td className="muted">{question.external_ref ?? '—'}</td>
                      <td>
                        <code>{current?.type ?? '—'}</code>
                      </td>
                      <td style={{ maxWidth: '20rem' }}>{current?.stem_rich ?? '—'}</td>
                      <td className="muted">
                        {answerList}
                        {imageCount > 0 ? (
                          <>
                            {' '}
                            <span className="badge gray">
                              {imageCount} image{imageCount === 1 ? '' : 's'}
                            </span>
                          </>
                        ) : null}
                      </td>
                      <td className="muted">
                        +{current?.default_marks ?? 0} / −{current?.negative_marks ?? 0}
                      </td>
                      <td className="muted">{question.tags.join(', ') || '—'}</td>
                      <td>
                        {current ? <RevealAnswerKey versionId={current.id} /> : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">
            No questions yet.{' '}
            <Link href={`/examiner/banks/${bankId}/new`}>Write one →</Link> or{' '}
            <Link href="/examiner/import">import some from a file →</Link>
          </p>
        )}
      </section>

    </AppShell>
  );
}
