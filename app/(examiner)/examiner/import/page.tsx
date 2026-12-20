import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { importColumnHelp } from '@/lib/services/imports';
import type { BankRow } from '@/lib/contracts';
import { listImportDrafts } from '@/lib/services/imports/drafts';
import { ImportWizard } from './import-wizard';
import { DocumentUpload } from './document-upload';

export const metadata = { title: 'Import questions · KU Exam360' };
export const dynamic = 'force-dynamic';

export default async function ImportPage() {
  const profile = await requireGroup('examiner');

  // Read as the signed-in user: RLS returns only the banks they may import into.
  const supabase = await createClient();
  const { data: banks } = await supabase
    .from('question_banks')
    .select('id, name, description, owner_id, status, created_at')
    .eq('status', 'active')
    .order('name');

  const columns = importColumnHelp();

  // Pass 6. RLS limits this to the caller's own drafts (or their org's, if they
  // are an admin), so there is nothing to filter here.
  const drafts = await listImportDrafts(supabase, { limit: 10 });

  return (
    <ConsoleShell title="Import questions" profile={profile}>
      <p className="muted">
        Three routes in, and <strong>all of them end in a review before anything is written</strong>
        . The <strong>XLSX template</strong> is the reliable default: columns are matched by header
        text, never by position, and nothing imports unless every row is clean. A{' '}
        <strong>PDF or Q&amp;A document</strong> is read in the background into draft questions
        which you then check one by one — useful when all you have is last year&apos;s paper. A{' '}
        <strong>QTI 2.1 content package</strong> comes from another assessment system and carries
        its own types and answer keys; anything it contains that this platform cannot represent is
        flagged for you rather than guessed at.
      </p>

      <ImportWizard banks={(banks ?? []) as BankRow[]} />

      <DocumentUpload
        banks={(banks ?? []) as BankRow[]}
        drafts={'error' in drafts ? [] : drafts.drafts}
      />

      <section className="card">
        <h2>Accepted columns</h2>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Field</th>
                <th>Accepted headers</th>
                <th>Required</th>
              </tr>
            </thead>
            <tbody>
              {columns.map((column) => (
                <tr key={column.column}>
                  <td>
                    <code>{column.column}</code>
                  </td>
                  <td className="muted">{column.accepts}</td>
                  <td>{column.required ? 'yes' : 'no'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted">
          <code>correct</code> takes an option letter (<code>A</code>), several for{' '}
          <code>mcq_multi</code> (<code>B,D</code> or <code>BD</code>), <code>TRUE</code>/
          <code>FALSE</code> for <code>true_false</code>, or a number for <code>numeric</code>.
          Numeric rows also use <code>tolerance</code> and <code>toleranceMode</code>. The types a
          person marks — <code>essay</code>, <code>file_upload</code>, <code>photo_upload</code> —
          take a stem and a mark and leave <code>correct</code> empty.
        </p>
        <p className="muted" style={{ marginBottom: 0 }}>
          For <code>matching</code>, the option columns are the <strong>targets</strong> and{' '}
          <code>prompts</code> holds the left-hand column, separated by <code>|</code> or a line
          break — never by a comma, because a prompt may contain one. <code>correct</code> is then
          one target letter per prompt, in prompt order (<code>A,C,B</code>). For{' '}
          <code>ordering</code>, the option columns are the <strong>items</strong> and{' '}
          <code>correct</code> is those letters in the correct sequence (<code>C,A,D,B</code>), each
          exactly once. <code>stemImage</code> takes the id or sha256 of an image already uploaded
          to this organisation; leave it blank for no image.
        </p>
      </section>

      <p>
        <Link href="/examiner/banks">← Question banks</Link>
      </p>
    </ConsoleShell>
  );
}
