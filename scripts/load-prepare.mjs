/**
 * Prepares the synchronized-start load test (docs/BUILD-SPEC.md §13).
 *
 *   node scripts/load-prepare.mjs --candidates 1200 [--base http://127.0.0.1:3100]
 *
 * It creates, idempotently:
 *   * N load-test candidates in Auth, all in the demo org
 *   * a question bank, an exam, a published version and an open schedule
 *   * one assignment per candidate, then PRE-CREATES every attempt
 *   * a signed-in session cookie per candidate
 *
 * and writes `tests/load/.load-candidates.json` for k6 to read.
 *
 * Pre-creating here is the point: the load test measures the START, which must
 * stay O(1) because the paper already exists. Composing 1,200 papers is itself a
 * useful measurement and is reported below.
 *
 * Clean up afterwards with `node scripts/load-prepare.mjs --clean`.
 */
import { writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
import * as XLSX from '@e965/xlsx';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};

const CANDIDATES = Number(flag('candidates', 1200));
const BASE = flag('base', process.env.LOAD_BASE_URL ?? 'http://127.0.0.1:3100');
const CLEAN = args.includes('--clean');
const CONCURRENCY = Number(flag('concurrency', 24));

const DOMAIN = 'load.exam-portal.test';
const PASSWORD = 'LoadTest2026';
const OUTPUT = join(process.cwd(), 'tests', 'load', '.load-candidates.json');
const STATE = join(process.cwd(), 'tests', 'load', '.load-state.json');

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error('✗ Missing Supabase env. See .env.example.');
  process.exit(1);
}

const db = createClient(url, serviceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

/** Runs `worker` over `items` with bounded concurrency. */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index], index);
      }
    }),
  );

  return results;
}

const tick = (label, done, total) => {
  if (done % 100 === 0 || done === total) {
    process.stdout.write(`\r  ${label}: ${done}/${total}   `);
    if (done === total) process.stdout.write('\n');
  }
};

async function clean() {
  console.log('Cleaning up load-test data…');

  if (existsSync(STATE)) {
    const state = JSON.parse(readFileSync(STATE, 'utf8'));
    if (state.examId) await db.from('exams').delete().eq('id', state.examId);
    if (state.bankId) await db.from('question_banks').delete().eq('id', state.bankId);
    rmSync(STATE, { force: true });
  }

  // Remove the load candidates. Qualified predicate, as the rule requires.
  let removed = 0;
  for (let page = 1; page <= 60; page += 1) {
    const { data } = await db.auth.admin.listUsers({ page, perPage: 200 });
    const batch = (data?.users ?? []).filter((user) => user.email?.endsWith(`@${DOMAIN}`));
    if (batch.length === 0) break;
    await pool(batch, CONCURRENCY, async (user) => {
      await db.auth.admin.deleteUser(user.id);
      removed += 1;
    });
  }

  rmSync(OUTPUT, { force: true });
  console.log(`✓ removed ${removed} load candidates`);
}

async function main() {
  if (CLEAN) {
    await clean();
    return;
  }

  console.log(`Preparing a synchronized start for ${CANDIDATES} candidates against ${BASE}\n`);
  const startedAt = Date.now();

  // --- org ------------------------------------------------------------------
  const { data: org } = await db.from('orgs').select('id').eq('slug', 'demo-institute').single();
  if (!org) throw new Error('demo org not found — run `npm run db:seed` first');

  // --- examiner session (the exam is built through the real API) --------------
  const examinerLogin = await fetch(`${BASE}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `examiner@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`,
      password: process.env.SEED_PASSWORD ?? 'DemoExam2026',
    }),
  });
  if (!examinerLogin.ok) throw new Error(`examiner login failed: ${examinerLogin.status}`);
  const examinerCookie = cookieFrom(examinerLogin);

  const api = async (method, path, body) => {
    const init = { method, headers: { cookie: examinerCookie } };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${BASE}${path}`, init);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${JSON.stringify(payload)}`);
    return payload;
  };

  // --- bank + exam + schedule ---------------------------------------------------
  const run = Date.now().toString(36);
  console.log('→ building the exam');

  const bank = await api('POST', '/api/v1/banks', { name: `Load bank ${run}` });
  const bankId = bank.bank.id;

  const headers = ['type', 'stem', 'optionA', 'optionB', 'optionC', 'optionD', 'correct', 'marks', 'negative', 'externalRef'];
  const rows = Array.from({ length: 6 }, (_, index) => [
    'mcq_single',
    `Load question ${index + 1}: which option is marked A?`,
    'Option A', 'Option B', 'Option C', 'Option D',
    'A', 4, 1, `L-${run}-${index}`,
  ]);

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'Questions');
  const bytes = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  const file = new File([bytes], 'load.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });

  const dryForm = new FormData();
  dryForm.set('file', file);
  dryForm.set('bankId', bankId);
  const dry = await fetch(`${BASE}/api/v1/imports/dry-run`, {
    method: 'POST',
    headers: { cookie: examinerCookie },
    body: dryForm,
  });
  const preview = await dry.json();
  if (!preview.clean) throw new Error('load fixture sheet is not clean');

  const commitForm = new FormData();
  commitForm.set('file', file);
  commitForm.set('bankId', bankId);
  commitForm.set('fingerprint', preview.fingerprint);
  const commit = await fetch(`${BASE}/api/v1/imports/commit`, {
    method: 'POST',
    headers: { cookie: examinerCookie },
    body: commitForm,
  });
  if (!commit.ok) throw new Error(`import failed: ${commit.status}`);

  const questions = await api('GET', `/api/v1/banks/${bankId}/questions`);
  const versionIds = questions.questions.map((q) => q.current_version_id).filter(Boolean);

  const exam = await api('POST', '/api/v1/exams', {
    title: `Load exam ${run}`,
    description: 'synchronized-start load test',
    settings: {
      timing: { totalDurationSec: 7200, mode: 'exam', graceSec: 120 },
      navigation: { mode: 'free', allowBackward: true, allowSectionReentry: false },
      feedback: { releasePolicy: 'after_close', showScore: true, showCorrectAnswers: false, showSectionBreakdown: true },
      shuffle: { questions: true, options: true },
      integrityTier: 'T0',
    },
  });

  const section = await api('POST', `/api/v1/exam-versions/${exam.examVersionId}/sections`, {
    title: 'Part A',
    durationSec: null,
    scoringPolicy: { partialCredit: 'none', negativeMarking: { enabled: true, override: null }, marksOverride: null },
  });

  await api('POST', `/api/v1/sections/${section.sectionId}/rules`, {
    questionVersionIds: versionIds,
    marksOverride: null,
  });

  await api('POST', `/api/v1/exam-versions/${exam.examVersionId}/publish`);

  const schedule = await api('POST', '/api/v1/schedules', {
    examVersionId: exam.examVersionId,
    name: `Load session ${run}`,
    opensAt: new Date(Date.now() - 60_000).toISOString(),
    closesAt: new Date(Date.now() + 8 * 3_600_000).toISOString(),
    timezone: 'Asia/Kolkata',
    centreId: null,
    lateStartLimitSec: 0,
  });

  writeFileSync(
    STATE,
    JSON.stringify({ bankId, examId: exam.examId, examVersionId: exam.examVersionId, scheduleId: schedule.scheduleId }, null, 2),
  );

  // --- candidates ---------------------------------------------------------------
  console.log(`→ creating ${CANDIDATES} candidates`);

  const existing = new Map();
  for (let page = 1; page <= 60; page += 1) {
    const { data } = await db.auth.admin.listUsers({ page, perPage: 200 });
    const users = data?.users ?? [];
    for (const user of users) {
      if (user.email?.endsWith(`@${DOMAIN}`)) existing.set(user.email, user.id);
    }
    if (users.length < 200) break;
  }

  const indices = Array.from({ length: CANDIDATES }, (_, index) => index);
  let created = 0;

  const userIds = await pool(indices, CONCURRENCY, async (index) => {
    const email = `load${String(index).padStart(5, '0')}@${DOMAIN}`;
    const known = existing.get(email);
    if (known) {
      created += 1;
      tick('candidates', created, CANDIDATES);
      return known;
    }

    const { data, error } = await db.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      user_metadata: { full_name: `Load Candidate ${index}`, org_id: org.id },
    });
    if (error) throw new Error(`createUser ${email}: ${error.message}`);

    created += 1;
    tick('candidates', created, CANDIDATES);
    return data.user.id;
  });

  // The auth trigger makes the profile; make sure the org is attached.
  await pool(userIds, CONCURRENCY, async (id) => {
    await db.from('profiles').update({ org_id: org.id, status: 'active' }).eq('id', id);
  });

  // --- assignments ---------------------------------------------------------------
  console.log('→ assigning candidates');
  const assignRows = userIds.map((id) => ({
    schedule_id: schedule.scheduleId,
    cohort_id: null,
    user_id: id,
  }));

  for (let offset = 0; offset < assignRows.length; offset += 500) {
    const { error } = await db
      .from('assignments')
      .upsert(assignRows.slice(offset, offset + 500), {
        onConflict: 'schedule_id,cohort_id,user_id',
        ignoreDuplicates: true,
      });
    if (error) throw new Error(`assignments: ${error.message}`);
  }

  // --- pre-create -------------------------------------------------------------------
  console.log('→ pre-creating attempts (this is the T−30min job, measured)');
  const precreateStart = Date.now();

  const { precreateForSchedule } = await import('../worker/processors/precreate.ts');
  const result = await precreateForSchedule(db, schedule.scheduleId);
  const precreateMs = Date.now() - precreateStart;

  if (result.errors.length > 0) {
    console.error(`  ⚠ ${result.failed} failures, first: ${result.errors[0]}`);
  }
  console.log(
    `  ✓ ${result.created} created, ${result.existing} existing in ${(precreateMs / 1000).toFixed(1)}s ` +
      `(${Math.round(precreateMs / Math.max(1, result.created + result.existing))}ms per candidate)`,
  );

  // --- sessions ---------------------------------------------------------------------
  console.log('→ signing candidates in');
  let signedIn = 0;

  // Paged: PostgREST caps every response at api.max_rows (1000) and does so
  // silently. The same trap that hid 200 missing attempts the first time this
  // script ran — see resolveAssignedCandidates().
  const attemptByUser = new Map();
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await db
      .from('attempts')
      .select('id, user_id')
      .eq('schedule_id', schedule.scheduleId)
      .order('id')
      .range(offset, offset + 999);
    if (error) throw new Error(`attempts page: ${error.message}`);
    for (const attempt of data ?? []) attemptByUser.set(attempt.user_id, attempt.id);
    if (!data || data.length < 1000) break;
  }

  const sessions = await pool(indices, CONCURRENCY, async (index) => {
    const email = `load${String(index).padStart(5, '0')}@${DOMAIN}`;
    const userId = userIds[index];
    const attemptId = attemptByUser.get(userId);
    if (!attemptId) return null;

    const response = await fetch(`${BASE}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    if (!response.ok) return null;

    signedIn += 1;
    tick('sessions', signedIn, CANDIDATES);
    return { email, attemptId, cookie: cookieFrom(response) };
  });

  const usable = sessions.filter(Boolean);
  writeFileSync(OUTPUT, JSON.stringify(usable, null, 2));

  console.log(
    `\n✓ ready: ${usable.length} candidates with pre-created attempts and sessions ` +
      `(${((Date.now() - startedAt) / 1000).toFixed(0)}s)`,
  );
  console.log(`  schedule ${schedule.scheduleId}`);
  console.log(`  wrote ${OUTPUT}`);
  console.log('\nNow run:');
  console.log(`  docker run --rm -i -v "$PWD:/work" -w /work --add-host=host.docker.internal:host-gateway \\`);
  console.log(`    -e BASE_URL=http://host.docker.internal:${new URL(BASE).port} -e CANDIDATES=${usable.length} \\`);
  console.log('    grafana/k6 run tests/load/synchronized-start.js');
}

function cookieFrom(response) {
  const jar = new Map();
  for (const cookie of response.headers.getSetCookie?.() ?? []) {
    const pair = cookie.split(';')[0] ?? '';
    const index = pair.indexOf('=');
    if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

main().catch((cause) => {
  console.error(`\n✗ ${cause?.message ?? cause}`);
  process.exit(1);
});
