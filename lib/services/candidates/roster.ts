import 'server-only';

import { createHash } from 'node:crypto';
import {
  CANDIDATE_COLUMNS,
  CandidateEmail,
  CandidateName,
  CandidatePhone,
  MAX_CANDIDATE_FILE_BYTES,
  MAX_CANDIDATE_ROWS,
  type CandidateIssue,
  type CandidateRowPreview,
} from '@/lib/contracts';
import { readTabular } from '@/lib/services/imports/tabular';
import { buildTemplateCsv } from '@/lib/services/imports/csv-reader';
import { buildRosterWorkbook } from '@/lib/services/imports/xlsx-reader';

/**
 * Reading a candidate roster out of a spreadsheet (parity backlog §E #1).
 *
 * ## It reuses the question import's reader, not its own
 *
 * `readTabular()` is the whole of the difference between a CSV and an XLSX in
 * this codebase: it decides the format FROM THE BYTES, applies
 * `guardWorkbook()`'s archive limits to a workbook, and refuses `.xlsm`,
 * `.xls` and an encrypted container with a sentence naming what to do. Every
 * one of those protections was built for the question import in Pass 1 and
 * hardened in the §E backlog, and a roster is the same problem with different
 * columns — so it goes through the same door rather than beside it.
 *
 * Headers are matched by TEXT and never by position, with the same
 * normalisation (`normaliseHeader`) and the same refusal of a duplicated
 * header. A registry's sheet has a dozen columns in whatever order the office
 * keeps them.
 *
 * ## Pure
 *
 * Nothing here queries, creates or sends. It turns bytes into rows with a
 * decided status, which is what lets the DRY RUN and the COMMIT run the exact
 * same function over the exact same bytes — the Pass 1 rule that a clean
 * preview may not disagree with its commit.
 */

const issue = (message: string, column: string | null = null): CandidateIssue => ({
  column,
  message,
});

export function fingerprintOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 'Email Address ' → 'emailaddress'. Shared rule with the question import. */
function normaliseHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/gu, '');
}

export interface RosterFile {
  name: string;
  bytes: Uint8Array;
}

export interface ParsedRoster {
  fingerprint: string;
  sheetName: string;
  columnMap: Record<string, string>;
  rows: CandidateRowPreview[];
  fileIssues: CandidateIssue[];
}

/** Guards applied before a single cell is read. */
export function validateRosterUpload(file: RosterFile): CandidateIssue[] {
  const issues: CandidateIssue[] = [];

  if (file.bytes.byteLength === 0) {
    issues.push(issue('the uploaded file is empty'));
    return issues;
  }

  if (file.bytes.byteLength > MAX_CANDIDATE_FILE_BYTES) {
    issues.push(
      issue(
        `file is ${(file.bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${
          MAX_CANDIDATE_FILE_BYTES / 1024 / 1024
        } MB`,
      ),
    );
  }

  /*
    The same narrowing the question import made, for the same two reasons:
    `.xlsm` IS a macro-bearing archive (no macro is ever run here, but
    accepting the file means handing a payload to a parsing library), and
    `.xls` is not an archive at all, so none of the entry-count, expansion and
    inflate limits that protect the `.xlsx` path can apply to it.
  */
  if (/\.(xlsm|xlsb)$/iu.test(file.name)) {
    issues.push(
      issue(
        `"${file.name}" is a macro-enabled workbook. Macros are never run by this importer, but the format is not accepted — open it and save the sheet as .xlsx or CSV UTF-8`,
      ),
    );
  } else if (/\.xls$/iu.test(file.name)) {
    issues.push(
      issue(
        `"${file.name}" is a legacy Excel file (.xls). Open it and save the sheet as .xlsx or CSV UTF-8`,
      ),
    );
  } else if (!/\.(xlsx|csv)$/iu.test(file.name)) {
    issues.push(issue(`"${file.name}" is not an .xlsx or .csv file`));
  }

  return issues;
}

/** Header text → which of the three fields it is, with duplicates refused. */
function buildRosterColumnMap(headers: readonly string[]): {
  fields: Partial<Record<'email' | 'fullName' | 'phone', number>>;
  display: Record<string, string>;
  issues: CandidateIssue[];
} {
  const fields: Partial<Record<'email' | 'fullName' | 'phone', number>> = {};
  const display: Record<string, string> = {};
  const issues: CandidateIssue[] = [];

  const normalised = headers.map((header) => normaliseHeader(String(header ?? '')));

  for (const column of CANDIDATE_COLUMNS) {
    const matches: number[] = [];
    normalised.forEach((header, index) => {
      if (header.length > 0 && (column.headers as readonly string[]).includes(header)) {
        matches.push(index);
      }
    });

    if (matches.length > 1) {
      issues.push(
        issue(
          `two columns are both "${column.key}" (${matches
            .map((index) => headers[index])
            .join('" and "')}). Remove one — the importer will not guess which you meant`,
          column.key,
        ),
      );
      continue;
    }

    const index = matches[0];
    if (index === undefined) {
      if (column.required) {
        issues.push(
          issue(
            `no "${column.key}" column was found. Accepted headers: ${column.headers.join(', ')}`,
            column.key,
          ),
        );
      }
      continue;
    }

    fields[column.key] = index;
    display[String(headers[index])] = column.key;
  }

  return { fields, display, issues };
}

function cellText(row: readonly unknown[], index: number | undefined): string {
  if (index === undefined) return '';
  const value = row[index];
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/**
 * Reads a roster into rows, each already carrying the status it will act on.
 *
 * `existingEmails` is the one thing this cannot work out for itself — whether
 * an address already has a portal account is a query — so the caller resolves
 * it once (`candidate_emails_in_use`) and passes the answers in. Exactly the
 * shape `parseUpload()` uses for media references in the question import, and
 * for the same reason: a query in here would end the "the preview and the
 * commit run ONE code path" guarantee.
 */
export function parseRoster(
  file: RosterFile,
  existingEmails: ReadonlySet<string> = new Set(),
): ParsedRoster {
  const fingerprint = fingerprintOf(file.bytes);

  const sheet = readTabular(file.bytes, file.name);
  if (!sheet.ok) {
    return { fingerprint, sheetName: '', columnMap: {}, rows: [], fileIssues: sheet.issues };
  }

  const [headerRow = [], ...dataRows] = sheet.data.rows;
  const headers = headerRow.map((cell) => String(cell ?? '').trim());
  const columns = buildRosterColumnMap(headers);

  if (columns.issues.length > 0) {
    return {
      fingerprint,
      sheetName: sheet.data.sheetName,
      columnMap: columns.display,
      rows: [],
      fileIssues: columns.issues,
    };
  }

  const fileIssues: CandidateIssue[] = [];
  const rows: CandidateRowPreview[] = [];
  /** address → the row number that first used it, within this file. */
  const seen = new Map<string, number>();

  dataRows.forEach((raw, index) => {
    const row = [...raw];
    const rowNumber = index + 2; // row 1 is the header a human is looking at

    const isEmpty = row.every(
      (cell) => cell === null || cell === undefined || String(cell).trim() === '',
    );
    if (isEmpty) return; // a spacer row is skipped, not reported as an error

    if (rows.length >= MAX_CANDIDATE_ROWS) return;

    const rawEmail = cellText(row, columns.fields.email);
    const rawName = cellText(row, columns.fields.fullName);
    const rawPhone = cellText(row, columns.fields.phone);

    const issues: CandidateIssue[] = [];

    const email = CandidateEmail.safeParse(rawEmail);
    if (!email.success) {
      issues.push(
        issue(
          rawEmail === ''
            ? 'this row has no email address'
            : `"${rawEmail}" is not an email address`,
          'email',
        ),
      );
    }

    const fullName = CandidateName.safeParse(rawName);
    if (!fullName.success) {
      issues.push(issue('this row has no name', 'fullName'));
    }

    const phone = CandidatePhone.safeParse(rawPhone);
    if (!phone.success) {
      issues.push(
        issue(
          `"${rawPhone}" does not look like a phone number — digits, spaces and + ( ) - . only`,
          'phone',
        ),
      );
    }

    const address = email.success ? email.data : rawEmail.toLowerCase();

    let status: CandidateRowPreview['status'] = issues.length > 0 ? 'error' : 'create';

    if (status === 'create') {
      const first = seen.get(address);
      if (first !== undefined) {
        status = 'duplicate';
        issues.push(
          issue(`the same address is already on row ${first} of this file`, 'email'),
        );
      } else if (existingEmails.has(address)) {
        status = 'skip';
        issues.push(
          issue(
            'an account with this address already exists — it will be left exactly as it is',
            'email',
          ),
        );
      } else {
        seen.set(address, rowNumber);
      }
    }

    rows.push({
      rowNumber,
      email: address,
      fullName: fullName.success ? fullName.data : rawName,
      phone: phone.success ? phone.data : rawPhone,
      status,
      issues,
    });
  });

  if (rows.length === 0) {
    fileIssues.push(
      issue(
        'the sheet has headers but no candidate rows. Each row needs an email address and a name',
      ),
    );
  }

  if (dataRows.length > MAX_CANDIDATE_ROWS) {
    fileIssues.push(
      issue(
        `only the first ${MAX_CANDIDATE_ROWS} rows were read; split the sheet to enrol the rest`,
      ),
    );
  }

  return {
    fingerprint,
    sheetName: sheet.data.sheetName,
    columnMap: columns.display,
    rows,
    fileIssues,
  };
}

/** Every distinct address a parsed roster names, for the existence check. */
export function rosterAddresses(rows: readonly CandidateRowPreview[]): string[] {
  return [...new Set(rows.map((row) => row.email).filter((email) => email !== ''))];
}

/* ---------------------------------------------------------------------------
 * The blank roster template
 * ------------------------------------------------------------------------- */

/**
 * The columns, in the order a registry office reads them, with two examples.
 *
 * Generated rather than checked in as a binary, for the reason the question
 * import's template is: a template that can drift from the parser is worse
 * than no template. These headers come from `CANDIDATE_COLUMNS` — the same list
 * the reader matches against — so a column renamed in one place cannot keep
 * working in the other.
 */
export const ROSTER_TEMPLATE_HEADERS: readonly string[] = CANDIDATE_COLUMNS.map(
  (column) => column.key,
);

const ROSTER_TEMPLATE_EXAMPLES: readonly (readonly string[])[] = [
  ['asha.mehta@example.com', 'Asha Mehta', '+91 98765 43210'],
  ['ravi.kumar@example.com', 'Ravi Kumar', ''],
];

/** The blank roster, as CSV. */
export function rosterTemplateCsv(): Uint8Array {
  return buildTemplateCsv(ROSTER_TEMPLATE_HEADERS, ROSTER_TEMPLATE_EXAMPLES);
}

/** The blank roster, as XLSX. */
export function rosterTemplateWorkbook(): Uint8Array {
  return buildRosterWorkbook(ROSTER_TEMPLATE_HEADERS, ROSTER_TEMPLATE_EXAMPLES);
}
