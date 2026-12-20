import * as XLSX from '@e965/xlsx';

/**
 * Test workbooks, built in memory rather than committed as binaries so the
 * fixtures stay readable and reviewable in a diff.
 */

export function sheetToBytes(
  rows: (string | number | null)[][],
  sheetName = 'Questions',
  extraSheets: Record<string, (string | number | null)[][]> = {},
): Uint8Array {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), sheetName);
  for (const [name, data] of Object.entries(extraSheets)) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(data), name);
  }
  return new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

export const SAMPLE_HEADERS = [
  'type',
  'stem',
  'optionA',
  'optionB',
  'optionC',
  'optionD',
  'correct',
  'marks',
  'negative',
  'tolerance',
  'toleranceMode',
  'unit',
  // Pass 7
  'prompts',
  'stemImage',
  // Pass 15 — fill in the blank
  'blankLabels',
  'blankWeights',
  'blankCase',
  'blankTrim',
  'blankSpaces',
  'blankPatterns',
  'section',
  'tags',
  'difficulty',
  'externalRef',
];

/**
 * Builds a row in SAMPLE_HEADERS order from a partial record.
 *
 * Shared by the fixture rows below and by the unit suites, so adding a template
 * column is one edit rather than a hunt through every positional array.
 */
export function sampleRow(
  overrides: Partial<Record<string, string | number>>,
): (string | number)[] {
  const base: Record<string, string | number> = {
    type: 'mcq_single',
    stem: 'What is the capital of India?',
    optionA: 'Delhi',
    optionB: 'Mumbai',
    optionC: 'Kolkata',
    optionD: 'Chennai',
    correct: 'A',
    marks: 4,
    negative: 1,
    ...overrides,
  };
  return SAMPLE_HEADERS.map((header) => base[header] ?? '');
}

/** Ten valid rows covering every question type and both tolerance modes. */
export const SAMPLE_ROWS: (string | number | null)[][] = [
  sampleRow({ section: 'GK', tags: 'geography,capitals', difficulty: 2, externalRef: 'GK-001' }),
  sampleRow({
    stem: 'Which planet is closest to the Sun?',
    optionA: 'Venus',
    optionB: 'Mercury',
    optionC: 'Mars',
    optionD: 'Earth',
    correct: 'B',
    section: 'Astronomy',
    tags: 'planets',
    difficulty: 1,
    externalRef: 'AS-001',
  }),
  sampleRow({
    type: 'mcq_multi',
    stem: 'Which of these are noble gases?',
    optionA: 'Hydrogen',
    optionB: 'Helium',
    optionC: 'Lithium',
    optionD: 'Neon',
    correct: 'B,D',
    negative: 2,
    section: 'Chemistry',
    tags: 'periodic-table',
    difficulty: 3,
    externalRef: 'CH-001',
  }),
  sampleRow({
    type: 'mcq_multi',
    stem: 'Which are prime numbers?',
    optionA: '2',
    optionB: '4',
    optionC: '7',
    optionD: '9',
    correct: 'AC',
    negative: 2,
    section: 'Maths',
    tags: 'primes',
    difficulty: 2,
    externalRef: 'MA-001',
  }),
  sampleRow({
    type: 'true_false',
    stem: 'Water boils at 100 °C at sea level.',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 'TRUE',
    marks: 1,
    negative: 0,
    section: 'Physics',
    tags: 'thermo',
    difficulty: 1,
    externalRef: 'PH-001',
  }),
  sampleRow({
    type: 'true_false',
    stem: 'The Sun orbits the Earth.',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 'FALSE',
    marks: 1,
    negative: 0.25,
    section: 'Astronomy',
    tags: 'solar-system',
    difficulty: 1,
    externalRef: 'AS-002',
  }),
  sampleRow({
    type: 'numeric',
    stem: 'Acceleration due to gravity in m/s²?',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 9.8,
    tolerance: 0.1,
    toleranceMode: 'absolute',
    unit: 'm/s²',
    section: 'Physics',
    tags: 'mechanics',
    difficulty: 2,
    externalRef: 'PH-002',
  }),
  sampleRow({
    type: 'numeric',
    stem: 'Speed of light in km/s (to 1%)?',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 299792,
    tolerance: 0.01,
    toleranceMode: 'relative',
    unit: 'km/s',
    section: 'Physics',
    tags: 'optics',
    difficulty: 4,
    externalRef: 'PH-003',
  }),
  // Pass 7 — matching: the option columns are the targets, `prompts` the
  // left-hand column, `correct` one target letter per prompt in prompt order.
  sampleRow({
    type: 'matching',
    stem: 'Match each country to its capital city.',
    optionA: 'New Delhi',
    optionB: 'Tokyo',
    optionC: 'Nairobi',
    optionD: 'Lima',
    correct: 'A,B,C',
    prompts: 'India|Japan|Kenya',
    marks: 3,
    negative: 0,
    section: 'GK',
    tags: 'geography,capitals',
    difficulty: 2,
    externalRef: 'GK-002',
  }),
  // Pass 7 — ordering: the option columns are the items, `correct` the sequence.
  sampleRow({
    type: 'ordering',
    stem: 'Put the stages of mitosis into the correct order.',
    optionA: 'Anaphase',
    optionB: 'Metaphase',
    optionC: 'Telophase',
    optionD: 'Prophase',
    correct: 'D,B,A,C',
    marks: 4,
    negative: 0,
    section: 'Biology',
    tags: 'cell-division',
    difficulty: 3,
    externalRef: 'BI-001',
  }),
];

export function sampleWorkbook(): Uint8Array {
  return sheetToBytes([SAMPLE_HEADERS, ...SAMPLE_ROWS]);
}

/**
 * A malformed workbook. Every row is broken in a different, specific way so the
 * per-row error reporting can be asserted precisely.
 */
export const MALFORMED_ROWS: (string | number | null)[][] = [
  // 2: unknown type. Pass 8 made 'essay' a real type, so the broken row now uses
  // a name nothing will ever add — a placeholder a later pass can overtake is a
  // test that quietly stops testing.
  sampleRow({
    type: 'not_a_type',
    stem: 'Discuss the causes of inflation.',
    optionA: 'a',
    optionB: 'b',
    optionC: '',
    optionD: '',
    marks: 10,
    negative: 0,
    externalRef: 'BAD-001',
  }),
  // 3: no stem
  sampleRow({ stem: '', optionC: '', optionD: '', externalRef: 'BAD-002' }),
  // 4: answer key not among the options
  sampleRow({
    stem: 'Pick one',
    optionC: '',
    optionD: '',
    correct: 'Z',
    externalRef: 'BAD-003',
  }),
  // 5: only one option
  sampleRow({
    stem: 'Pick one',
    optionB: '',
    optionC: '',
    optionD: '',
    externalRef: 'BAD-004',
  }),
  // 6: marks not a number
  sampleRow({
    stem: 'Pick one',
    optionC: '',
    optionD: '',
    marks: 'four',
    externalRef: 'BAD-005',
  }),
  // 7: negative marks below zero
  sampleRow({
    stem: 'Pick one',
    optionC: '',
    optionD: '',
    negative: -2,
    externalRef: 'BAD-006',
  }),
  // 8: two answers for a single-choice item
  sampleRow({ stem: 'Pick one', optionD: '', correct: 'A,B', externalRef: 'BAD-007' }),
  // 9: numeric with a non-numeric answer
  sampleRow({
    type: 'numeric',
    stem: 'How fast?',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 'quite fast',
    tolerance: 0.1,
    toleranceMode: 'absolute',
    externalRef: 'BAD-008',
  }),
  // 10: relative tolerance around zero
  sampleRow({
    type: 'numeric',
    stem: 'Net force at equilibrium?',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 0,
    tolerance: 0.1,
    toleranceMode: 'relative',
    unit: 'N',
    externalRef: 'BAD-009',
  }),
  // 11: difficulty out of range
  sampleRow({
    stem: 'Pick one',
    optionC: '',
    optionD: '',
    difficulty: 9,
    externalRef: 'BAD-010',
  }),
  // 12: every option marked correct
  sampleRow({
    type: 'mcq_multi',
    stem: 'Which are numbers?',
    optionA: '1',
    optionB: '2',
    optionC: '3',
    optionD: '4',
    correct: 'A,B,C,D',
    negative: 2,
    externalRef: 'BAD-011',
  }),
  // 13: duplicate externalRef (collides with row 2)
  sampleRow({ stem: 'Pick one', optionC: '', optionD: '', externalRef: 'BAD-001' }),
  // 14: Pass 7 — a matching row whose key has the wrong number of answers
  sampleRow({
    type: 'matching',
    stem: 'Match each country to its capital.',
    optionA: 'New Delhi',
    optionB: 'Tokyo',
    optionC: 'Nairobi',
    optionD: 'Lima',
    correct: 'A,B',
    prompts: 'India|Japan|Kenya',
    marks: 3,
    negative: 0,
    externalRef: 'BAD-012',
  }),
  // 15: Pass 7 — an ordering row whose key leaves an item out
  sampleRow({
    type: 'ordering',
    stem: 'Put these in order.',
    optionA: 'First',
    optionB: 'Second',
    optionC: 'Third',
    optionD: 'Fourth',
    correct: 'A,B,C',
    marks: 4,
    negative: 0,
    externalRef: 'BAD-013',
  }),
  // 16: Pass 7 — an image reference that resolves to nothing
  sampleRow({
    stem: 'What does the figure show?',
    optionC: '',
    optionD: '',
    stemImage: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    externalRef: 'BAD-014',
  }),
  // 17: valid row — proves a good row among bad ones still imports nothing
  sampleRow({
    stem: 'A perfectly fine question',
    optionC: '',
    optionD: '',
    section: 'GK',
    tags: 'ok',
    difficulty: 1,
    externalRef: 'GOOD-001',
  }),
];

export function malformedWorkbook(): Uint8Array {
  return sheetToBytes([SAMPLE_HEADERS, ...MALFORMED_ROWS]);
}

/** Headers reordered, renamed to accepted aliases, and padded with extra columns. */
export function aliasedWorkbook(): Uint8Array {
  return sheetToBytes([
    ['Sr. No.', 'Answer Key', 'Question Text', 'B', 'A', 'Question Type', 'Positive Marks', 'Notes'],
    [1, 'A', 'Which is a mammal?', 'Shark', 'Whale', 'MCQ Single', 4, 'reviewed'],
    [2, 'B', 'Which is a bird?', 'Eagle', 'Bat', 'single choice', 4, ''],
  ]);
}

/** Headers but no data rows. */
export function emptyWorkbook(): Uint8Array {
  return sheetToBytes([SAMPLE_HEADERS]);
}

/** Two columns that both map to `marks`. */
export function duplicateHeaderWorkbook(): Uint8Array {
  return sheetToBytes([
    ['type', 'stem', 'optionA', 'optionB', 'correct', 'marks', 'score'],
    ['mcq_single', 'Pick one', 'Delhi', 'Mumbai', 'A', 4, 5],
  ]);
}

/** No `correct` column at all. */
export function missingColumnWorkbook(): Uint8Array {
  return sheetToBytes([
    ['type', 'stem', 'optionA', 'optionB', 'marks'],
    ['mcq_single', 'Pick one', 'Delhi', 'Mumbai', 4],
  ]);
}
