import 'server-only';
import type { SessionProfile, BankRow } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { importColumnHelp } from '@/lib/services/imports';
import { listImportDrafts } from '@/lib/services/imports/drafts';
import { ImportWizard } from '@/app/(examiner)/examiner/import/import-wizard';
import { DocumentUpload } from '@/app/(examiner)/examiner/import/document-upload';
import { ButtonLink, Card, DataTable, InfoNote, Stack } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { CONSOLE_BASE, consoleCrumb, type ConsoleKind } from './console';

/**
 * Import questions — the prototype's `importQuestions()`.
 *
 * `head()` with a template download, then the upload panels side by side, then
 * the validation preview. The reference's own shape, with THREE routes in
 * rather than two, because this portal takes a QTI 2.1 content package as well
 * as a spreadsheet and a document.
 *
 * ## Nothing publishes automatically
 *
 * That is the reference's own subtitle and it is literally true here: all three
 * routes end at the same mandatory review screen and commit through the same
 * `import_questions_batch()` transaction. A spreadsheet is previewed row by row
 * and refuses unless every row is clean; a document and a package are parsed in
 * the worker into draft questions a person checks one at a time.
 *
 * Shared by the Administrator and Faculty workspaces; RLS decides which banks
 * can be imported into.
 */
export async function ImportScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const base = CONSOLE_BASE[kind];

  // Read as the signed-in user: RLS returns only the banks they may import into.
  const supabase = await createClient();
  const { data: banks } = await supabase
    .from('question_banks')
    .select('id, name, description, owner_id, status, created_at')
    .eq('status', 'active')
    .order('name');

  const columns = importColumnHelp();

  /* RLS limits this to the caller's own drafts (or their org's, if they are an
     admin), so there is nothing to filter here. */
  const drafts = await listImportDrafts(supabase, { limit: 10 });

  return (
    <AppShell
      title="Import questions"
      subtitle="Structured import, document-assisted review and QTI packages. Nothing publishes automatically."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
      actions={
        <>
          {/*
            Both formats, from one definition. `importTemplateBytes()` and
            `importTemplateCsvBytes()` are generated from the same
            TEMPLATE_HEADERS and TEMPLATE_EXAMPLES, so an admin who fills the
            sheet in as text and one who fills it in in Excel are filling in the
            same columns.
          */}
          <ButtonLink
            href="/api/v1/imports/template"
            variant="secondary"
            icon={(p) => <Icon {...p} name="download" />}
            prefetch={false}
          >
            XLSX template
          </ButtonLink>
          <ButtonLink
            href="/api/v1/imports/template?format=csv"
            variant="secondary"
            icon={(p) => <Icon {...p} name="download" />}
            prefetch={false}
          >
            CSV template
          </ButtonLink>
        </>
      }
    >
      {/*
        Two panels, named for what they take.

        They used to be headed "1 · Upload" and "Import from a document or a QTI
        package", which reads as one numbered flow with an aside under it — and
        a tester looking for the spreadsheet upload went to the second, found a
        picker offering PDFs, and reported that Excel could not be chosen. The
        headings now say which file each one is for, in the words somebody has
        in mind when they arrive.
      */}
      <InfoNote icon={(p) => <Icon {...p} name="shield" />}>
        <b>Two ways in, and both end in a review before anything is written.</b>{' '}
        <b>Structured spreadsheet</b> is the reliable default and takes <b>CSV or Excel</b>{' '}
        (<code>.csv</code> or <code>.xlsx</code>) — the same columns, the same checks, the same
        commit, because the two formats differ only in how the file is turned into a grid. Columns
        are matched by header text, never by position, and nothing imports unless every row is
        clean. Macro-enabled (<code>.xlsm</code>) and legacy (<code>.xls</code>) workbooks are
        refused: a macro is never run here, and a <code>.xls</code> is not an archive, so none of
        the size and expansion limits that protect the <code>.xlsx</code> path can apply to it.{' '}
        <b>PDF-assisted</b> takes a <b>PDF or Q&amp;A document</b> and reads it in the background
        into draft questions you then check one by one — useful when all you have is last
        year&apos;s paper, and it needs a PDF whose pages are text rather than a scan. The same
        panel takes a <b>QTI 2.1 content package</b> from another assessment system, with its own
        types and answer keys; anything it contains that this platform cannot represent is flagged
        for you rather than guessed at.
      </InfoNote>

      <div className="spaced">
        <ImportWizard banks={(banks ?? []) as BankRow[]} />
      </div>

      <div className="spaced">
        <DocumentUpload
          banks={(banks ?? []) as BankRow[]}
          drafts={'error' in drafts ? [] : drafts.drafts}
        />
      </div>

      <div className="spaced">
        <DataTable
          title="Accepted columns"
          head={['Field', 'Accepted headers', 'Required']}
          empty="No columns declared."
        >
          {columns.map((column) => (
            <tr key={column.column}>
              <td>
                <code>{column.column}</code>
              </td>
              <td className="muted">{column.accepts}</td>
              <td>{column.required ? 'yes' : 'no'}</td>
            </tr>
          ))}
        </DataTable>
      </div>

      <div className="spaced">
        <Card title="How a value is written">
          <Stack>
            <p>
              <code>correct</code> takes an option letter (<code>A</code>), several for{' '}
              <code>mcq_multi</code> (<code>B,D</code> or <code>BD</code>), <code>TRUE</code>/
              <code>FALSE</code> for <code>true_false</code>, or a number for <code>numeric</code>.
              Numeric rows also use <code>tolerance</code> and <code>toleranceMode</code>. The
              types a person marks — <code>essay</code>, <code>file_upload</code>,{' '}
              <code>photo_upload</code> — take a stem and a mark and leave <code>correct</code>{' '}
              empty.
            </p>
            <p>
              For <code>matching</code>, the option columns are the <b>targets</b> and{' '}
              <code>prompts</code> holds the left-hand column, separated by <code>|</code> or a
              line break — never by a comma, because a prompt may contain one.{' '}
              <code>correct</code> is then one target letter per prompt, in prompt order (
              <code>A,C,B</code>). For <code>ordering</code>, the option columns are the{' '}
              <b>items</b> and <code>correct</code> is those letters in the correct sequence (
              <code>C,A,D,B</code>), each exactly once. <code>stemImage</code> takes the id or
              sha256 of an image already uploaded to this organisation; leave it blank for no
              image.
            </p>
            <p style={{ marginBottom: 0 }}>
              A fill-in-the-blank stem carries <code>[[1]]</code>, <code>[[2]]</code> … markers and
              its accepted answers go in the option columns, one column per blank, alternatives
              separated by <code>|</code>. An EMPTY position is a missing answer, not a shift: the
              importer refuses it rather than quietly moving the next one up.
            </p>
          </Stack>
        </Card>
      </div>

      <div className="spaced">
        <ButtonLink href={`${base}/banks`} variant="secondary">
          Back to the question bank
        </ButtonLink>
      </div>
    </AppShell>
  );
}
