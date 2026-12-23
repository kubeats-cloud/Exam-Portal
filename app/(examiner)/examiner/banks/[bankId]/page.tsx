import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { LearnMore } from '@/app/_components/kit';
import { plural } from '@/app/_components/result-format';
import { canAuthor } from '@/app/_components/console-nav';
import { createClient } from '@/lib/db/server';
import { QUESTION_TYPE_LABELS, Uuid } from '@/lib/contracts';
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

  const { data: bank, error: bankError } = await supabase
    .from('question_banks')
    .select('id, name, description, status, owner_id')
    .eq('id', bankId)
    .maybeSingle();

  if (bankError) {
    return (
      <AppShell title="Question bank" profile={profile}>
        <p className="alert" role="alert">
          This bank could not be loaded. Reload the page to try again.
        </p>
      </AppShell>
    );
  }
  // RLS hides a bank this user cannot reach, so "no row" is the same as 404.
  if (!bank) notFound();

  // Columns are listed explicitly and answer_key_jsonb is absent. Even `*` would
  // be refused: `authenticated` has no SELECT grant on that column (0002 §5).
  // The count is the database's: the rows stop at PostgREST's 1,000-row cap.
  const {
    data: questions,
    count,
    error: questionsError,
  } = await supabase
    .from('questions')
    .select(
      `id, status, tags, difficulty, external_ref, current_version_id,
       question_versions!question_versions_question_id_fkey (
         id, version, type, stem_rich, payload_jsonb, default_marks, negative_marks
       )`,
      { count: 'exact' },
    )
    .eq('bank_id', bankId)
    .order('created_at');

  const mayEdit = canAuthor(profile);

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
          {/* An empty bank has nothing to export and the route refuses it. */}
          {count ? (
            <a className="btn outline" href={`/api/v1/banks/${bankId}/qti-export`}>
              Export (QTI)
            </a>
          ) : null}
          {mayEdit ? (
            <>
              <Link className="btn outline" href="/examiner/import">
                Import questions
              </Link>
              <Link className="btn primary" href={`/examiner/banks/${bankId}/new`}>
                Add question
              </Link>
            </>
          ) : null}
        </>
      }
    >
      {/*
        Pass 13's export is a plain link in the header, because the response IS
        the file: the route authorises (a package contains the mark scheme) and
        reads every answer key through get_answer_key(), which audits each one.
      */}
      <p className="muted">
        {count === null ? '— questions' : plural(count, 'question')} ·{' '}
        {bank.owner_id === profile.id ? 'owned by you' : 'owned by a colleague'}. Exported files
        contain the answers, so keep them safe.
      </p>
      <LearnMore>
        <p>
          The export is a QTI 2.1 package that other assessment systems can read. Coding questions
          are not included; the README inside lists anything else that was left out.
        </p>
      </LearnMore>

      <section className="panel">
        <h2>Questions</h2>
        {questions && count !== null && count > questions.length ? (
          <p className="small">Only the first {questions.length} are listed here.</p>
        ) : null}
        {questionsError ? (
          <p className="alert" role="alert">
            The questions could not be loaded. Reload the page to try again.
          </p>
        ) : questions && questions.length > 0 ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Ref</th>
                  <th>Type</th>
                  <th>Question</th>
                  <th>Options</th>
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
                      ? `${plural(payload.prompts.length, 'prompt')} → ${plural(payload.targets.length, 'target')}`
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
                        {(QUESTION_TYPE_LABELS as Record<string, string>)[
                          current?.type ?? ''
                        ]?.split(' — ')[0] ??
                          current?.type ??
                          '—'}
                      </td>
                      <td className="cell-text">{current?.stem_rich ?? '—'}</td>
                      <td className="muted cell-text">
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
                      <td className={question.tags.length > 0 ? 'muted cell-text' : 'muted'}>
                        {question.tags.join(', ') || '—'}
                      </td>
                      <td className="cell-text">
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
            {mayEdit ? (
              <>
                <Link href={`/examiner/banks/${bankId}/new`}>Write one →</Link> or{' '}
                <Link href="/examiner/import">import some from a file →</Link>
              </>
            ) : null}
          </p>
        )}
      </section>

    </AppShell>
  );
}
