import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { Uuid, type ImportDraftView } from '@/lib/contracts';
import { loadImportDraft } from '@/lib/services/imports/drafts';
import { AppShell } from '@/app/_components/app-shell';
import { DraftReview } from './draft-review';
import { DraftWaiting } from './draft-waiting';

export const metadata = {
  title: 'Review imported questions',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

/**
 * The MANDATORY review screen (docs/BUILD-SPEC.md §8 path 2).
 *
 * §8 is emphatic — "mandatory review/edit screen (admin confirms stem, options,
 * answer key) … **Never auto-publish**" — and this page is where that is true.
 * There is no other route from a parsed document into the question bank: the
 * worker writes draft rows and stops, and `commit_import_draft()` refuses a
 * draft that is not `ready`.
 *
 * A Server Component that reads through RLS as the signed-in examiner and
 * decides nothing. The rows arrive already validated by the pipeline the commit
 * will run, so the client component renders findings rather than computing them.
 */
export default async function DraftReviewPage({
  params,
}: {
  params: Promise<{ draftId: string }>;
}) {
  const profile = await requireGroup('examiner');
  const { draftId } = await params;

  if (!Uuid.safeParse(draftId).success) notFound();

  const supabase = await createClient();
  const outcome = await loadImportDraft(supabase, draftId);

  // RLS hides another examiner's draft, so "not found" is also "not yours".
  if ('error' in outcome) notFound();
  const draft = outcome.draft;

  const waiting = draft.status === 'queued' || draft.status === 'parsing';
  const dead = draft.status === 'unparseable' || draft.status === 'failed';

  return (
    <AppShell
      title="Review imported questions"
      subtitle="Nothing is written until you confirm. Check every question first."
      profile={profile}
      breadcrumb={[
        { label: 'Faculty overview', href: '/examiner' },
        { label: 'Import questions', href: '/examiner/import' },
      ]}
      pageLabel="Review draft"
    >

      <section className="panel">
          <p className="muted" style={{ marginBottom: '0.35rem' }}>
          Step 2 of 2 — the file is uploaded; this is where you check it.
        </p>
        <h2>{draft.sourceFilename}</h2>
        <p className="muted" style={{ marginBottom: 0 }}>
          {draft.bankName ? (
            <>
              Into <strong>{draft.bankName}</strong> ·{' '}
            </>
          ) : null}
          {(draft.sourceBytes / 1024).toFixed(0)} KB · uploaded{' '}
          {new Date(draft.createdAt).toLocaleString('en-GB')}
          {draft.notes.pageCount > 0 ? ` · ${draft.notes.pageCount} pages` : ''}
          {draft.sourceKind === 'qti' && draft.notes.qti ? (
            <>
              {' · QTI 2.1 package'}
              {draft.notes.qti.manifestFound ? ' with a manifest' : ' with no manifest'}
              {` · ${draft.notes.qti.mapped} question${draft.notes.qti.mapped === 1 ? '' : 's'} read`}
              {draft.notes.qti.skipped.length > 0
                ? ` · ${draft.notes.qti.skipped.length} file${draft.notes.qti.skipped.length === 1 ? '' : 's'} skipped`
                : ''}
            </>
          ) : null}
        </p>
      </section>

      {waiting ? <DraftWaiting draftId={draftId} status={draft.status} /> : null}

      {dead ? <Unparseable draft={draft} /> : null}

      {draft.status === 'committed' ? (
        <section className="panel" style={{ borderColor: 'var(--ok)' }}>
          <h2 style={{ color: 'var(--ok)' }}>Imported</h2>
          <p data-testid="draft-committed">
            <strong>{draft.committedQuestions}</strong> question
            {draft.committedQuestions === 1 ? '' : 's'} were added to{' '}
            {draft.bankName ?? 'the bank'} on{' '}
            {draft.committedAt ? new Date(draft.committedAt).toLocaleString('en-GB') : ''}.
          </p>
          <p>
            <Link href={`/examiner/banks/${draft.bankId}`}>Open the question bank →</Link>
          </p>
        </section>
      ) : null}

      {draft.status === 'cancelled' ? (
        <section className="panel">
          <h2>Cancelled</h2>
          <p className="muted" data-testid="draft-cancelled">
            This import was abandoned. Nothing was written to the question bank.
          </p>
        </section>
      ) : null}

      {draft.status === 'ready' ? <DraftReview draft={draft} /> : null}
    </AppShell>
  );
}

/**
 * The "couldn't parse — enter manually" state.
 *
 * Deliberately a full, calm explanation rather than an error banner. A reviewer
 * who uploaded a scanned paper has not done anything wrong, and the useful
 * response is to tell them exactly what is missing and offer the two routes that
 * do work.
 */
function Unparseable({ draft }: { draft: ImportDraftView }) {
  const issues =
    draft.notes.issues.length > 0
      ? draft.notes.issues.map((issue) => issue.message)
      : draft.error
        ? [draft.error]
        : ['This document could not be read.'];

  return (
    <section className="panel" style={{ borderColor: 'var(--warn)' }} data-testid="draft-unparseable">
      <h2>This document could not be read</h2>

      <ul>
        {issues.map((message) => (
          <li key={message}>{message}</li>
        ))}
      </ul>

      <p>
        <strong>Nothing was written to the question bank.</strong> Two things work from here:
      </p>

      <ul>
        <li>
          <a href="/api/v1/imports/sample" download>
            Download the sample question paper
          </a>{' '}
          and compare its layout with yours — questions numbered <code>1.</code>, options
          lettered <code>(A)</code> one per line, and the answers either beside each question or
          under an <b>Answer Key</b> heading at the end.
        </li>
        <li>
          <Link href="/examiner/import">Use the spreadsheet template</Link> — the reliable path,
          and the right one for a paper that exists only as a scan.
        </li>
        <li>
          <Link href={`/examiner/banks/${draft.bankId}`}>Add the questions by hand</Link> in the
          bank.
        </li>
      </ul>

      {draft.notes.looksScanned ? (
        <p className="muted" style={{ marginBottom: 0 }}>
          A scan is a picture of a page: there are no characters in it to read. Recognising text in
          images is not part of this import — if you have the original Word or LaTeX document,
          exporting that to PDF will import cleanly.
        </p>
      ) : null}
    </section>
  );
}
