import {
  IMPORT_COLUMNS,
  OPTION_LETTERS,
  type ImportColumnKey,
  type ImportIssue,
  type OptionLetter,
} from '@/lib/contracts';

/**
 * Header-based column detection (docs/BUILD-SPEC.md §8, the KUbeats sheet-picker
 * lesson): never pick data by position. A sheet may reorder columns, add extra
 * ones, or spell a header differently — only the normalised header text decides.
 *
 * Pure and dependency-free so it is unit-testable without a spreadsheet.
 */

/** 'Option A ' → 'optiona'; 'Negative-Marks' → 'negativemarks'. */
export function normaliseHeader(header: string): string {
  return header.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export interface ColumnMap {
  /** Internal field → zero-based column index in the sheet. */
  fields: Partial<Record<ImportColumnKey, number>>;
  /** Option letter → zero-based column index. */
  options: Partial<Record<OptionLetter, number>>;
  /** Header text → internal field name, for display in the preview. */
  display: Record<string, string>;
  issues: ImportIssue[];
}

const OPTION_PATTERNS = (letter: string) => [
  `option${letter}`,
  `options${letter}`,
  `choice${letter}`,
  `opt${letter}`,
  letter,
];

/**
 * Maps a header row to internal fields.
 *
 * A duplicated header is an error rather than a silent last-one-wins: two
 * columns called "marks" means the author does not know which one is used, and
 * neither do we.
 */
export function buildColumnMap(headerRow: readonly string[]): ColumnMap {
  const map: ColumnMap = { fields: {}, options: {}, display: {}, issues: [] };

  const normalised = headerRow.map((h) => normaliseHeader(String(h ?? '')));

  for (const column of IMPORT_COLUMNS) {
    const matches: number[] = [];
    normalised.forEach((header, index) => {
      if (header.length > 0 && (column.headers as readonly string[]).includes(header)) {
        matches.push(index);
      }
    });

    if (matches.length > 1) {
      map.issues.push({
        column: column.key,
        message: `column "${column.key}" matches ${matches.length} headers (${matches
          .map((i) => headerRow[i])
          .join(', ')}); remove the duplicate`,
      });
      continue;
    }

    const index = matches[0];
    if (index === undefined) {
      if (column.required) {
        map.issues.push({
          column: column.key,
          message: `required column "${column.key}" not found; accepted headers: ${column.headers.join(', ')}`,
        });
      }
      continue;
    }

    map.fields[column.key] = index;
    const header = headerRow[index];
    if (header !== undefined) map.display[header] = column.key;
  }

  for (const letter of OPTION_LETTERS) {
    const patterns = OPTION_PATTERNS(letter.toLowerCase());
    const matches: number[] = [];
    normalised.forEach((header, index) => {
      // A bare single letter only counts if it is not already a known field.
      if (header.length > 0 && patterns.includes(header) && !Object.values(map.fields).includes(index)) {
        matches.push(index);
      }
    });

    if (matches.length > 1) {
      map.issues.push({
        column: `option${letter}`,
        message: `option ${letter} matches ${matches.length} headers; remove the duplicate`,
      });
      continue;
    }

    const index = matches[0];
    if (index === undefined) continue;

    map.options[letter] = index;
    const header = headerRow[index];
    if (header !== undefined) map.display[header] = `option${letter}`;
  }

  if (Object.keys(map.options).length === 0) {
    map.issues.push({
      column: null,
      message:
        'no option columns found; add optionA, optionB … (choice questions need at least two)',
    });
  }

  return map;
}

/** Reads one cell as trimmed text. Blank, null and undefined all become ''. */
export function cellText(row: readonly unknown[], index: number | undefined): string {
  if (index === undefined) return '';
  const value = row[index];
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    // Avoid 9.800000000000001 creeping in from a float cell.
    return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(15)));
  }
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (value instanceof Date) return value.toISOString();
  return String(value).trim();
}

/** True when every mapped cell in the row is empty — a spacer row, not an error. */
export function isBlankRow(row: readonly unknown[]): boolean {
  return row.every((cell) => cellText([cell], 0) === '');
}
