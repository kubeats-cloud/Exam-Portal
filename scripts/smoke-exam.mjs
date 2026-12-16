/**
 * Pass 2 exit check, over real HTTP against a running app.
 *
 *   npm run dev         # terminal 1
 *   npm run smoke:exam  # terminal 2
 *
 * As the seeded examiner it:
 *   1. imports a sample bank (Pass 1, atomically via the batch RPC),
 *   2. builds an exam with a FIXED section and a POOL-DRAW section,
 *   3. checks the live publish verdict and the pool count endpoint,
 *   4. publishes — freezing the version — and proves the freeze holds,
 *   5. schedules a window and assigns a cohort,
 *   6. previews papers and proves determinism per seed,
 *   7. confirms a student sees the schedule but not the exam definition,
 *   8. confirms the audit trail recorded publish / schedule / assign.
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

/** Two mcq_single rows (fixed) plus six others (the draw pool) — disjoint sets. */
const ROWS = [
  ['mcq_single', 'Capital of India?', 'Delhi', 'Mumbai', 'Kolkata', 'Chennai', 'A', 4, 1, '', '', '', 'GK', 'geography', 2, `E-${RUN}-1`],
  ['mcq_single', 'Closest planet to the Sun?', 'Venus', 'Mercury', 'Mars', 'Earth', 'B', 4, 1, '', '', '', 'GK', 'planets', 1, `E-${RUN}-2`],
  ['mcq_multi', 'Which are noble gases?', 'Hydrogen', 'Helium', 'Lithium', 'Neon', 'B,D', 4, 2, '', '', '', 'Chem', 'periodic', 3, `E-${RUN}-3`],
  ['mcq_multi', 'Which are prime?', '2', '4', '7', '9', 'AC', 4, 2, '', '', '', 'Maths', 'primes', 2, `E-${RUN}-4`],
  ['true_false', 'Water boils at 100 C at sea level.', '', '', '', '', 'TRUE', 1, 0, '', '', '', 'Phys', 'thermo', 1, `E-${RUN}-5`],
  ['true_false', 'The Sun orbits the Earth.', '', '', '', '', 'FALSE', 1, 0, '', '', '', 'Phys', 'solar', 1, `E-${RUN}-6`],
  ['numeric', 'Gravity in m/s^2?', '', '', '', '', 9.8, 4, 1, 0.1, 'absolute', 'm/s^2', 'Phys', 'mechanics', 2, `E-${RUN}-7`],
  ['numeric', 'Speed of light in km/s?', '', '', '', '', 299792, 4, 1, 0.01, 'relative', 'km/s', 'Phys', 'optics', 4, `E-${RUN}-8`],
];

function workbook() {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...ROWS]), 'Questions');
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

function api(cookie) {
  return async (method, path, body) => {
    const init = { method, headers: { cookie } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${BASE}${path}`, init);
    const payload = await response.json().catch(() => ({}));
    return { status: response.status, ok: response.ok, body: payload };
  };
}

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.error('✗ Missing Supabase env. See .env.example.');
    process.exit(1);
  }
  const db = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  console.log(`Smoke-testing the exam builder at ${BASE}\n`);

  const examinerCookie = await login('examiner');
  const studentCookie = await login('student');
  const examiner = api(examinerCookie);
  const student = api(studentCookie);

  let bankId = null;
  let examId = null;

  try {
    // --- 1. bank + import --------------------------------------------------
    console.log('question bank');
    const bank = await examiner('POST', '/api/v1/banks', { name: `Exam smoke bank ${RUN}` });
    check(bank.status === 201, `bank created (${bank.status})`);
    bankId = bank.body.bank?.id ?? null;

    const bytes = workbook();
    const form = new FormData();
    form.set('file', new File([bytes], 'bank.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }));
    form.set('bankId', bankId);

    const dry = await fetch(`${BASE}/api/v1/imports/dry-run`, {
      method: 'POST',
      headers: { cookie: examinerCookie },
      body: form,
    });
    const preview = await dry.json();
    check(preview.clean === true, `dry-run clean (${preview.validRows}/${preview.totalRows} rows)`);

    const commitForm = new FormData();
    commitForm.set('file', new File([bytes], 'bank.xlsx', {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }));
    commitForm.set('bankId', bankId);
    commitForm.set('fingerprint', preview.fingerprint);

    const commit = await fetch(`${BASE}/api/v1/imports/commit`, {
      method: 'POST',
      headers: { cookie: examinerCookie },
      body: commitForm,
    });
    const committed = await commit.json();
    check(commit.status === 201, `import committed atomically (${commit.status})`);
    check(committed.questionsCreated === ROWS.length, `${committed.questionsCreated} questions written`);

    // --- 2. build the exam --------------------------------------------------
    console.log('\nexam');
    const exam = await examiner('POST', '/api/v1/exams', {
      title: `Smoke exam ${RUN}`,
      description: 'Pass 2 smoke test',
      settings: {
        timing: { totalDurationSec: 3600, mode: 'exam', graceSec: 60 },
        navigation: { mode: 'free', allowBackward: true, allowSectionReentry: false },
        feedback: { releasePolicy: 'after_close', showScore: true, showCorrectAnswers: false, showSectionBreakdown: true },
        shuffle: { questions: true, options: true },
        integrityTier: 'T0',
      },
    });
    check(exam.status === 201, `exam created (${exam.status})`);
    examId = exam.body.examId;
    const versionId = exam.body.examVersionId;
    check(Boolean(versionId), 'first draft version created');

    const studentExam = await student('POST', '/api/v1/exams', { title: `Student exam ${RUN}` });
    check(studentExam.status === 403, `student refused an exam (${studentExam.status})`);

    console.log('\nsections');
    const fixedSection = await examiner('POST', `/api/v1/exam-versions/${versionId}/sections`, {
      title: 'Part A — Core',
      durationSec: null,
      scoringPolicy: { partialCredit: 'none', negativeMarking: { enabled: true, override: null }, marksOverride: null },
    });
    check(fixedSection.status === 201, `fixed section added (${fixedSection.status})`);

    const drawSection = await examiner('POST', `/api/v1/exam-versions/${versionId}/sections`, {
      title: 'Part B — Drawn',
      durationSec: null,
      scoringPolicy: { partialCredit: 'partial_with_penalty', negativeMarking: { enabled: true, override: 1 }, marksOverride: 4 },
    });
    check(drawSection.status === 201, `draw section added (${drawSection.status})`);

    // --- 3. questions --------------------------------------------------------
    console.log('\nquestions');
    const { data: questions } = await db
      .from('questions')
      .select('current_version_id, question_versions!question_versions_question_id_fkey ( id, type )')
      .eq('bank_id', bankId);

    const byType = {};
    for (const question of questions ?? []) {
      const current = (question.question_versions ?? []).find((v) => v.id === question.current_version_id);
      if (current) (byType[current.type] ??= []).push(current.id);
    }

    const fixedIds = byType.mcq_single ?? [];
    const addFixed = await examiner('POST', `/api/v1/sections/${fixedSection.body.sectionId}/rules`, {
      questionVersionIds: fixedIds,
      marksOverride: null,
    });
    check(addFixed.status === 201, `${addFixed.body.added} fixed questions added (${addFixed.status})`);

    const poolFilter = {
      bankId,
      tags: [],
      tagsMode: 'any',
      difficultyMin: null,
      difficultyMax: null,
      types: ['mcq_multi', 'true_false', 'numeric'],
    };

    const count = await examiner('POST', '/api/v1/pools/count', poolFilter);
    check(count.status === 200, `pool count endpoint works (${count.status})`);
    check(count.body.size === 6, `filter matches ${count.body.size} questions`);
    check(
      !JSON.stringify(count.body).includes('answer'),
      'the pool sample carries no answer key',
    );

    const tooBig = await examiner('POST', `/api/v1/sections/${drawSection.body.sectionId}/rules`, {
      kind: 'draw',
      drawCount: 99,
      marksOverride: null,
      poolFilter,
    });
    check(tooBig.status === 400, `a draw bigger than its pool is refused (${tooBig.status})`);

    const addDraw = await examiner('POST', `/api/v1/sections/${drawSection.body.sectionId}/rules`, {
      kind: 'draw',
      drawCount: 3,
      marksOverride: null,
      poolFilter,
    });
    check(addDraw.status === 201, `draw rule added, pool ${addDraw.body.poolSize} (${addDraw.status})`);

    // --- 4. validate and publish ----------------------------------------------
    console.log('\npublish');
    const validate = await examiner('GET', `/api/v1/exam-versions/${versionId}/validate`);
    check(validate.status === 200 && validate.body.publishable === true, `draft is publishable (${validate.status})`);
    check(validate.body.report?.totalItems === 5, `resolves to ${validate.body.report?.totalItems} questions (2 fixed + 3 drawn)`);
    check(validate.body.report?.totalMarks === 20, `worth ${validate.body.report?.totalMarks} marks`);

    const publish = await examiner('POST', `/api/v1/exam-versions/${versionId}/publish`);
    check(publish.status === 200, `published (${publish.status})`);
    check(publish.body.result?.version === 1, 'froze version 1');
    check(typeof publish.body.result?.auditEventId === 'number', 'publish was audited');

    const republish = await examiner('POST', `/api/v1/exam-versions/${versionId}/publish`);
    check(republish.status === 409, `refuses a second publish (${republish.status})`);

    const editFrozen = await examiner('PATCH', `/api/v1/sections/${fixedSection.body.sectionId}`, {
      title: 'Renamed after publish',
    });
    check(
      editFrozen.status === 409 || editFrozen.status === 400,
      `a published version's sections are frozen (${editFrozen.status})`,
    );

    // --- 5. preview determinism -------------------------------------------------
    console.log('\npaper composition');
    const first = await examiner('GET', `/api/v1/exam-versions/${versionId}/preview?seed=cand-1`);
    const again = await examiner('GET', `/api/v1/exam-versions/${versionId}/preview?seed=cand-1`);
    check(first.status === 200, `preview works (${first.status})`);

    const idsOf = (payload) =>
      payload.paper.sections.flatMap((s) => s.items.map((i) => i.questionVersionId)).join(',');

    check(idsOf(first.body) === idsOf(again.body), 'the same seed produces the same paper');
    check(first.body.paper.totalItems === 5, `paper has ${first.body.paper.totalItems} items`);
    check(!JSON.stringify(first.body).includes('answer'), 'the paper carries no answer key');

    const papers = new Set();
    for (const seed of ['a', 'b', 'c', 'd', 'e', 'f']) {
      const preview = await examiner('GET', `/api/v1/exam-versions/${versionId}/preview?seed=${seed}`);
      papers.add(idsOf(preview.body));
    }
    check(papers.size > 1, `different seeds draw different questions (${papers.size} distinct papers of 6)`);

    // Every candidate still sits the same number of items for the same marks.
    const totals = new Set();
    for (const seed of ['a', 'b', 'c']) {
      const preview = await examiner('GET', `/api/v1/exam-versions/${versionId}/preview?seed=${seed}`);
      totals.add(`${preview.body.paper.totalItems}/${preview.body.paper.totalMarks}`);
    }
    check(totals.size === 1, `every candidate sits the same total (${[...totals][0]})`);

    // --- 6. schedule and assign ---------------------------------------------------
    console.log('\nscheduling');
    const opensAt = new Date(Date.now() + 86_400_000).toISOString();
    const closesAt = new Date(Date.now() + 90_000_000).toISOString();

    const schedule = await examiner('POST', '/api/v1/schedules', {
      examVersionId: versionId,
      name: 'Morning session',
      opensAt,
      closesAt,
      timezone: 'Asia/Kolkata',
      centreId: null,
      lateStartLimitSec: 900,
    });
    check(schedule.status === 201, `window scheduled (${schedule.status})`);
    const scheduleId = schedule.body.scheduleId;

    const { data: stored } = await db
      .from('schedules')
      .select('opens_at, timezone')
      .eq('id', scheduleId)
      .single();
    check(
      new Date(stored.opens_at).toISOString() === opensAt,
      'the window is stored in UTC',
    );
    check(stored.timezone === 'Asia/Kolkata', `rendered in ${stored.timezone}`);

    const badZone = await examiner('POST', '/api/v1/schedules', {
      examVersionId: versionId, name: 'Bad', opensAt, closesAt,
      timezone: 'Mars/Olympus_Mons', centreId: null, lateStartLimitSec: 0,
    });
    check(badZone.status === 400, `an unknown time zone is refused (${badZone.status})`);

    const backwards = await examiner('POST', '/api/v1/schedules', {
      examVersionId: versionId, name: 'Backwards', opensAt: closesAt, closesAt: opensAt,
      timezone: 'Asia/Kolkata', centreId: null, lateStartLimitSec: 0,
    });
    check(backwards.status === 400, `a window that closes first is refused (${backwards.status})`);

    const { data: cohort } = await db.from('cohorts').select('id, name').limit(1).single();
    const assign = await examiner('POST', `/api/v1/schedules/${scheduleId}/assignments`, {
      cohortId: cohort.id,
      userId: null,
    });
    check(assign.status === 201, `cohort "${cohort.name}" assigned (${assign.status})`);

    const again2 = await examiner('POST', `/api/v1/schedules/${scheduleId}/assignments`, {
      cohortId: cohort.id,
      userId: null,
    });
    check(again2.status === 409, `the same cohort twice is refused (${again2.status})`);

    const assignments = await examiner('GET', `/api/v1/schedules/${scheduleId}/assignments`);
    check(assignments.body.candidateCount >= 1, `expands to ${assignments.body.candidateCount} candidate(s)`);

    const { data: studentProfile } = await db
      .from('profiles')
      .select('id')
      .eq('id', (await db.auth.admin.listUsers({ page: 1, perPage: 200 })).data.users.find(
        (u) => u.email === `student@${DOMAIN}`,
      ).id)
      .single();

    const accommodation = await examiner('PUT', `/api/v1/exams/${examId}/accommodations`, {
      userId: studentProfile.id,
      timeMultiplier: 1.5,
      note: 'Documented extra time',
    });
    check(accommodation.status === 200, `accommodation set (${accommodation.status})`);

    const tooMuch = await examiner('PUT', `/api/v1/exams/${examId}/accommodations`, {
      userId: studentProfile.id,
      timeMultiplier: 10,
      note: 'Typo',
    });
    check(tooMuch.status === 400, `a 10x multiplier is refused (${tooMuch.status})`);

    // --- 7. candidate visibility -------------------------------------------------
    console.log('\ncandidate visibility');
    const studentSchedules = await student('GET', '/api/v1/schedules');
    const sees = (studentSchedules.body.schedules ?? []).some((s) => s.id === scheduleId);
    check(sees, 'the assigned student sees the schedule');

    const studentExams = await student('GET', '/api/v1/exams');
    check(
      !(studentExams.body.exams ?? []).some((e) => e.id === examId),
      'the student cannot see the exam definition',
    );

    const studentPreview = await student('GET', `/api/v1/exam-versions/${versionId}/preview?seed=peek`);
    check(studentPreview.status === 404, `the student cannot preview the paper (${studentPreview.status})`);

    const studentPool = await student('POST', '/api/v1/pools/count', poolFilter);
    check(
      studentPool.status !== 200 || studentPool.body.size === 0,
      'the student resolves an empty pool',
    );

    // --- 8. audit -------------------------------------------------------------------
    console.log('\naudit');
    const { data: events } = await db
      .from('audit_log')
      .select('action')
      .in('entity_id', [examId, versionId, scheduleId, bankId])
      .order('id');
    const actions = (events ?? []).map((e) => e.action);
    for (const action of ['exam.create', 'exam.publish', 'schedule.create', 'import.commit']) {
      check(actions.includes(action), `${action} recorded`);
    }
  } finally {
    // Exams before banks: section_rules pin question_versions with ON DELETE RESTRICT.
    if (examId) await db.from('exams').delete().eq('id', examId);
    if (bankId) await db.from('question_banks').delete().eq('id', bankId);
  }

  console.log(
    failures === 0
      ? '\n✓ Pass 2 exit check: an exam was built from the sample bank with fixed and pool-draw sections, published, scheduled and assigned; composition is deterministic per seed.'
      : `\n✗ ${failures} check(s) failed.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((cause) => {
  console.error(`✗ smoke-exam: ${cause?.message ?? cause}`);
  process.exit(1);
});
