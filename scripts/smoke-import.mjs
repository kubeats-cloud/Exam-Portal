/**
 * Pass 1 exit check, executed against a running app over real HTTP.
 *
 *   npm run dev           # terminal 1
 *   npm run smoke:import  # terminal 2
 *
 * It asserts, as the seeded examiner:
 *   1. the XLSX template downloads,
 *   2. a bank can be created,
 *   3. a SAMPLE bank imports end to end (dry-run clean → commit → rows present),
 *   4. a MALFORMED sheet is rejected at dry-run with per-row errors and the
 *      commit refuses it, with nothing written,
 *   5. answer keys are readable by the examiner and refused to the student,
 *   6. the student cannot reach the bank's questions at all,
 *   7. audit_log recorded both import.dry_run and import.commit.
 *
 * Exits non-zero on the first failure.
 */
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
import * as XLSX from '@e965/xlsx';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

const BASE = process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:3000';
const DOMAIN = process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test';
const PASSWORD = process.env.SEED_PASSWORD ?? 'DemoExam2026';
const RUN = Date.now();

let failures = 0;
const pass = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg) => {
  console.error(`  ✗ ${msg}`);
  failures += 1;
};
const check = (cond, msg) => (cond ? pass(msg) : fail(msg));

const HEADERS = [
  'type', 'stem', 'optionA', 'optionB', 'optionC', 'optionD', 'correct',
  'marks', 'negative', 'tolerance', 'toleranceMode', 'unit', 'section', 'tags',
  'difficulty', 'externalRef',
];

const GOOD_ROWS = [
  ['mcq_single', 'What is the capital of India?', 'Delhi', 'Mumbai', 'Kolkata', 'Chennai', 'A', 4, 1, '', '', '', 'GK', 'geography', 2, `S-${RUN}-1`],
  ['mcq_multi', 'Which of these are noble gases?', 'Hydrogen', 'Helium', 'Lithium', 'Neon', 'B,D', 4, 2, '', '', '', 'Chemistry', 'periodic', 3, `S-${RUN}-2`],
  ['true_false', 'Water boils at 100 °C at sea level.', '', '', '', '', 'TRUE', 1, 0, '', '', '', 'Physics', 'thermo', 1, `S-${RUN}-3`],
  ['numeric', 'Acceleration due to gravity in m/s²?', '', '', '', '', 9.8, 4, 1, 0.1, 'absolute', 'm/s²', 'Physics', 'mechanics', 2, `S-${RUN}-4`],
];

const BAD_ROWS = [
  ['essay', 'Discuss inflation.', 'a', 'b', '', '', 'A', 10, 0, '', '', '', '', '', '', `B-${RUN}-1`],
  ['mcq_single', '', 'Delhi', 'Mumbai', '', '', 'A', 4, 1, '', '', '', '', '', '', `B-${RUN}-2`],
  ['mcq_single', 'Pick one', 'Delhi', 'Mumbai', '', '', 'Z', 4, 1, '', '', '', '', '', '', `B-${RUN}-3`],
  ['mcq_single', 'Pick one', 'Delhi', 'Mumbai', '', '', 'A', 'four', 1, '', '', '', '', '', '', `B-${RUN}-4`],
];

function workbook(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...rows]), 'Questions');
  return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));
}

function jarFrom(response) {
  const jar = new Map();
  for (const cookie of response.headers.getSetCookie?.() ?? []) {
    const [pair] = cookie.split(';');
    const idx = pair.indexOf('=');
    if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function login(local) {
  const response = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `${local}@${DOMAIN}`, password: PASSWORD }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(`login as ${local} failed (${response.status}): ${body.error ?? ''}`);
  }
  return jarFrom(response);
}

function upload(bytes, name, fields) {
  const body = new FormData();
  body.set('file', new File([bytes], name, {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }));
  for (const [key, value] of Object.entries(fields)) body.set(key, String(value));
  return body;
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.error('✗ Missing Supabase env. See .env.example.');
    process.exit(1);
  }
  // Read-only verification of what the app wrote. The app never uses this.
  const db = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`Smoke-testing the question-bank import at ${BASE}\n`);

  const examiner = await login('examiner');
  const student = await login('student');
  let bankId = null;

  try {
    // --- 1. template -------------------------------------------------------
    console.log('template');
    const template = await fetch(`${BASE}/api/v1/imports/template`, {
      headers: { cookie: examiner },
    });
    const templateBytes = new Uint8Array(await template.arrayBuffer());
    check(template.ok, `downloads (${template.status})`);
    check(templateBytes.byteLength > 1000, `is a real workbook (${templateBytes.byteLength} bytes)`);
    check(
      (template.headers.get('content-type') ?? '').includes('spreadsheetml'),
      'is served as xlsx',
    );
    const templateSheet = XLSX.read(templateBytes, { type: 'array' });
    const templateHeaders = XLSX.utils.sheet_to_json(
      templateSheet.Sheets[templateSheet.SheetNames[0]],
      { header: 1 },
    )[0];
    check(
      HEADERS.every((h) => templateHeaders.includes(h)),
      'carries every documented column',
    );

    // --- 2. create a bank ---------------------------------------------------
    console.log('\nbank');
    const created = await fetch(`${BASE}/api/v1/banks`, {
      method: 'POST',
      headers: { cookie: examiner, 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Smoke bank ${RUN}`, description: 'smoke:import' }),
    });
    const createdBody = await created.json();
    check(created.status === 201, `examiner creates a bank (${created.status})`);
    bankId = createdBody.bank?.id ?? null;
    check(Boolean(bankId), 'bank has an id');

    const studentBank = await fetch(`${BASE}/api/v1/banks`, {
      method: 'POST',
      headers: { cookie: student, 'content-type': 'application/json' },
      body: JSON.stringify({ name: `Student bank ${RUN}` }),
    });
    check(studentBank.status === 403, `student is refused a bank (${studentBank.status})`);

    // --- 3. malformed sheet, dry run ---------------------------------------
    console.log('\nmalformed sheet');
    const badBytes = workbook(BAD_ROWS);
    const badDry = await fetch(`${BASE}/api/v1/imports/dry-run`, {
      method: 'POST',
      headers: { cookie: examiner },
      body: upload(badBytes, 'malformed.xlsx', { bankId }),
    });
    const badPreview = await badDry.json();
    check(badDry.ok, `dry-run returns a preview (${badDry.status})`);
    check(badPreview.clean === false, 'is reported as not clean');
    check(badPreview.invalidRows === BAD_ROWS.length, `flags all ${BAD_ROWS.length} rows`);
    check(
      badPreview.rows.every((row) => row.issues.length > 0),
      'every bad row carries at least one error',
    );
    const badColumns = badPreview.rows.flatMap((r) => r.issues.map((i) => i.column));
    check(
      ['type', 'stem', 'correct', 'marks'].every((c) => badColumns.includes(c)),
      `errors are anchored to columns (${[...new Set(badColumns)].join(', ')})`,
    );
    check(
      badPreview.rows.every((r) => r.issues.every((i) => !/undefined|\[object/i.test(i.message))),
      'messages are human-readable',
    );

    const { count: afterBadDry } = await db
      .from('questions')
      .select('id', { count: 'exact', head: true })
      .eq('bank_id', bankId);
    check(afterBadDry === 0, `dry-run wrote nothing (${afterBadDry} rows)`);

    const badCommit = await fetch(`${BASE}/api/v1/imports/commit`, {
      method: 'POST',
      headers: { cookie: examiner },
      body: upload(badBytes, 'malformed.xlsx', { bankId, fingerprint: badPreview.fingerprint }),
    });
    const badCommitBody = await badCommit.json();
    check(badCommit.status === 400, `commit refuses it (${badCommit.status})`);
    check(
      String(badCommitBody.error).includes('nothing was imported'),
      'says nothing was imported',
    );

    const { count: afterBadCommit } = await db
      .from('questions')
      .select('id', { count: 'exact', head: true })
      .eq('bank_id', bankId);
    check(afterBadCommit === 0, `commit wrote nothing (${afterBadCommit} rows)`);

    // --- 4. clean sheet, dry run then commit --------------------------------
    console.log('\nsample bank');
    const goodBytes = workbook(GOOD_ROWS);
    const dry = await fetch(`${BASE}/api/v1/imports/dry-run`, {
      method: 'POST',
      headers: { cookie: examiner },
      body: upload(goodBytes, 'sample-bank.xlsx', { bankId }),
    });
    const preview = await dry.json();
    check(dry.ok, `dry-run returns a preview (${dry.status})`);
    check(preview.clean === true, 'is reported as clean');
    check(preview.validRows === GOOD_ROWS.length, `all ${GOOD_ROWS.length} rows are valid`);
    check(
      new Set(preview.rows.map((r) => r.type)).size === 4,
      'covers all four question types',
    );

    const staleCommit = await fetch(`${BASE}/api/v1/imports/commit`, {
      method: 'POST',
      headers: { cookie: examiner },
      body: upload(goodBytes, 'sample-bank.xlsx', { bankId, fingerprint: 'f'.repeat(64) }),
    });
    check(staleCommit.status === 409, `commit refuses a mismatched fingerprint (${staleCommit.status})`);

    const commit = await fetch(`${BASE}/api/v1/imports/commit`, {
      method: 'POST',
      headers: { cookie: examiner },
      body: upload(goodBytes, 'sample-bank.xlsx', { bankId, fingerprint: preview.fingerprint }),
    });
    const commitBody = await commit.json();
    check(commit.status === 201, `commit writes the bank (${commit.status})`);
    check(
      commitBody.questionsCreated === GOOD_ROWS.length,
      `created ${commitBody.questionsCreated} questions`,
    );
    check(
      commitBody.versionsCreated === GOOD_ROWS.length,
      `created ${commitBody.versionsCreated} versions`,
    );

    // --- 5. read the bank back ----------------------------------------------
    console.log('\nreading back');
    const list = await fetch(`${BASE}/api/v1/banks/${bankId}/questions`, {
      headers: { cookie: examiner },
    });
    const listBody = await list.json();
    check(list.ok, `examiner lists the questions (${list.status})`);
    check(listBody.questions.length === GOOD_ROWS.length, `sees ${listBody.questions.length} questions`);
    check(
      !JSON.stringify(listBody).includes('answer_key'),
      'the response carries no answer key',
    );
    check(
      listBody.questions.every((q) => q.current_version_id !== null),
      'every question points at a published version',
    );

    const studentList = await fetch(`${BASE}/api/v1/banks/${bankId}/questions`, {
      headers: { cookie: student },
    });
    const studentListBody = await studentList.json();
    check(
      studentList.ok && (studentListBody.questions ?? []).length === 0,
      `student sees none of them (${(studentListBody.questions ?? []).length})`,
    );

    // --- 6. answer keys ------------------------------------------------------
    console.log('\nanswer keys');
    const versionId = listBody.questions[0]?.current_version_id;
    const keyForExaminer = await fetch(
      `${BASE}/api/v1/question-versions/${versionId}/answer-key`,
      { headers: { cookie: examiner } },
    );
    const keyBody = await keyForExaminer.json();
    check(keyForExaminer.ok, `examiner reads a key (${keyForExaminer.status})`);
    check(keyBody.answerKey !== undefined && keyBody.answerKey !== null, `key is ${JSON.stringify(keyBody.answerKey)}`);

    const keyForStudent = await fetch(
      `${BASE}/api/v1/question-versions/${versionId}/answer-key`,
      { headers: { cookie: student } },
    );
    check(keyForStudent.status === 403, `student is refused the key (${keyForStudent.status})`);

    // --- 7. audit -------------------------------------------------------------
    console.log('\naudit');
    const { data: events } = await db
      .from('audit_log')
      .select('action')
      .eq('entity_id', bankId)
      .order('id');
    const actions = (events ?? []).map((e) => e.action);
    check(actions.includes('bank.create'), 'bank.create recorded');
    check(actions.includes('import.dry_run'), 'import.dry_run recorded');
    check(actions.includes('import.commit'), 'import.commit recorded');
    check(
      actions.filter((a) => a === 'import.commit').length === 1,
      'exactly one commit was recorded (the refused ones wrote nothing)',
    );
  } finally {
    // Clean up the smoke bank so repeated runs stay idempotent.
    if (bankId) await db.from('question_banks').delete().eq('id', bankId);
  }

  console.log(
    failures === 0
      ? '\n✓ Pass 1 exit check: a sample bank imports end to end; a malformed sheet is rejected with per-row errors and writes nothing.'
      : `\n✗ ${failures} check(s) failed.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error(`✗ smoke-import: ${cause?.message ?? cause}`);
  process.exit(1);
});
