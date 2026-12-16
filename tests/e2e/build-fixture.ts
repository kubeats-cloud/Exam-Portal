import * as XLSX from '@e965/xlsx';

/**
 * Builds a complete, scheduled, assigned exam over HTTP, as the examiner.
 *
 * Deliberately not importing lib/services: Playwright's setup runs in plain Node,
 * where the `server-only` guard throws — and going through the real API means
 * the E2E fixtures exercise the same endpoints a human would use, rather than a
 * privileged side door.
 */

const HEADERS = [
  'type', 'stem', 'optionA', 'optionB', 'optionC', 'optionD', 'correct',
  'marks', 'negative', 'tolerance', 'toleranceMode', 'unit', 'section', 'tags',
  'difficulty', 'externalRef',
];

function rows(count: number, run: string): (string | number)[][] {
  const bank = [
    ['mcq_single', 'Which planet is closest to the Sun?', 'Venus', 'Mercury', 'Mars', 'Earth', 'B'],
    ['mcq_single', 'What is the capital of India?', 'Delhi', 'Mumbai', 'Kolkata', 'Chennai', 'A'],
    ['mcq_single', 'Which gas do plants absorb?', 'Oxygen', 'Nitrogen', 'Carbon dioxide', 'Helium', 'C'],
    ['mcq_single', 'How many continents are there?', 'Five', 'Six', 'Seven', 'Eight', 'C'],
    ['mcq_single', 'Which is the largest ocean?', 'Atlantic', 'Indian', 'Arctic', 'Pacific', 'D'],
    ['mcq_single', 'What is H2O commonly called?', 'Salt', 'Water', 'Acid', 'Sugar', 'B'],
  ];

  return bank.slice(0, count).map((row, index) => [
    ...row,
    4, 1, '', '', '', 'General', 'e2e', 1, `${run}-${index + 1}`,
  ]);
}

function workbook(count: number, run: string): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...rows(count, run)]), 'Questions');
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

function jarFrom(response: Response): string {
  const jar = new Map<string, string>();
  for (const cookie of response.headers.getSetCookie?.() ?? []) {
    const pair = cookie.split(';')[0] ?? '';
    const index = pair.indexOf('=');
    if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
  return [...jar.entries()].map(([key, value]) => `${key}=${value}`).join('; ');
}

export interface BuiltFixture {
  scheduleId: string;
  examId: string;
  bankId: string;
  examVersionId: string;
  closesAt: string;
  /** Pass 7. The image the authored matching question carries, when one was asked for. */
  assetId: string | null;
}

/**
 * A 1×1 PNG, as a File ready to upload.
 *
 * Written out as base64 rather than committed as a binary, the same decision
 * `tests/fixtures/workbooks.ts` makes for XLSX and `tests/fixtures/pdfs.ts` for
 * PDF: the fixture stays readable in a diff.
 */
function pngFile(label: string): File {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  // Trailing bytes after IEND keep it a valid PNG while making the hash unique:
  // media assets are content-addressed per org, so two runs must not collide.
  const bytes = Buffer.concat([png, Buffer.from(`#${label}`, 'utf8')]);
  return new File([bytes], 'figure.png', { type: 'image/png' });
}

export async function buildFixtureOverHttp(options: {
  baseUrl: string;
  domain: string;
  password: string;
  label: string;
  durationSec: number;
  graceSec: number;
  questionCount: number;
  studentEmail: string;
  /** Pass 4. Defaults to the spec's default: hold until the window closes. */
  releasePolicy?: 'after_close' | 'immediate' | 'manual' | 'hold_until_close' | 'instant';
  /** How long from now the window closes. Default: well beyond any test. */
  closesInMs?: number;
  /**
   * Pass 5. T0 (the default) records integrity signals but never acts on them;
   * T1 is where the warnings and the suspension live.
   */
  integrityTier?: 'T0' | 'T1';
  maxWarnings?: number;
  /**
   * Off in the specs. A headless browser cannot be put into real full screen
   * from a script, so requiring it would mean testing a request the runner is
   * never granted — the counting, the overlay and the suspension are what this
   * pass has to prove, and they are driven by tab-switching either way.
   */
  fullscreenRequired?: boolean;
  /**
   * Pass 7. Adds an authored matching question carrying an uploaded figure, and
   * an authored ordering question, to the imported MCQs — so the runner spec has
   * all three kinds of control and a real image on one of them.
   */
  withPass7Questions?: boolean;
  /**
   * Pass 8. Adds an essay (with a rubric), a photo answer and a file answer —
   * the three manually marked types — to the imported MCQs, so one sitting
   * exercises every capture method and the whole marking queue.
   */
  withPass8Questions?: boolean;
  /**
   * Pass 9. `settings_jsonb.proctoring` (BUILD-SPEC §15.1).
   *
   * Absent means absent, so every other spec keeps exercising the "a frozen
   * version carries no proctoring block" path.
   */
  proctoring?: {
    identity_check?: boolean;
    live_snapshots?: boolean;
    snapshot_interval_sec?: number;
    retention_days?: number;
    decline_alternative?: string;
    require_id_card?: boolean;
    require_face?: boolean;
  };
  /** Pass 8. `settings_jsonb.grading`. Absent means single, blind marking. */
  grading?: {
    doubleMarking?: {
      enabled: boolean;
      requiredMarks?: number;
      toleranceMarks?: number;
      resolution?: 'average' | 'highest' | 'third_marker';
    };
    blindMarking?: boolean;
  };
}): Promise<BuiltFixture> {
  const run = `${options.label}-${Date.now().toString(36)}`;

  // --- sign in as the examiner --------------------------------------------
  const login = await fetch(`${options.baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `examiner@${options.domain}`, password: options.password }),
  });
  if (!login.ok) throw new Error(`examiner login failed: ${login.status}`);
  const cookie = jarFrom(login);

  const api = async (method: string, path: string, body?: unknown) => {
    const init: RequestInit = { method, headers: { cookie } };
    if (body !== undefined) {
      init.headers = { ...init.headers, 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${options.baseUrl}${path}`, init);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(`${method} ${path} → ${response.status}: ${JSON.stringify(payload)}`);
    }
    return payload as unknown;
  };

  // --- bank + questions -----------------------------------------------------
  const bank = (await api('POST', '/api/v1/banks', { name: `E2E ${run} bank` })) as {
    bank: { id: string };
  };
  const bankId = bank.bank.id;

  const bytes = workbook(options.questionCount, run);
  const file = new File([bytes], 'e2e.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });

  const dryForm = new FormData();
  dryForm.set('file', file);
  dryForm.set('bankId', bankId);
  const dry = await fetch(`${options.baseUrl}/api/v1/imports/dry-run`, {
    method: 'POST',
    headers: { cookie },
    body: dryForm,
  });
  const preview = (await dry.json()) as { clean: boolean; fingerprint: string; rows: unknown[] };
  if (!preview.clean) throw new Error(`fixture sheet is not clean: ${JSON.stringify(preview.rows)}`);

  const commitForm = new FormData();
  commitForm.set('file', file);
  commitForm.set('bankId', bankId);
  commitForm.set('fingerprint', preview.fingerprint);
  const commit = await fetch(`${options.baseUrl}/api/v1/imports/commit`, {
    method: 'POST',
    headers: { cookie },
    body: commitForm,
  });
  if (!commit.ok) throw new Error(`import commit failed: ${commit.status}`);

  /**
   * Pass 7 — an authored matching question with a figure, and an ordering one.
   *
   * Authored through `POST /api/v1/banks/:id/questions`, which is the third
   * source of questions and writes through the same `import_questions_batch()`
   * RPC the import above just used. The image goes up through the real media
   * endpoint, with the alternative text it requires.
   */
  let assetId: string | null = null;

  if (options.withPass7Questions) {
    const mediaForm = new FormData();
    mediaForm.set('bankId', bankId);
    mediaForm.set('altText', 'A political map of Asia with three countries shaded.');
    mediaForm.set('file', pngFile(run));

    const uploaded = await fetch(`${options.baseUrl}/api/v1/media`, {
      method: 'POST',
      headers: { cookie },
      body: mediaForm,
    });
    const uploadedBody = (await uploaded.json()) as {
      asset?: { id: string; altText: string };
      error?: string;
    };
    if (!uploaded.ok || !uploadedBody.asset) {
      throw new Error(`media upload failed: ${uploaded.status} ${uploadedBody.error ?? ''}`);
    }
    assetId = uploadedBody.asset.id;

    await api('POST', `/api/v1/banks/${bankId}/questions`, {
      definition: {
        type: 'matching',
        stemRich: 'Match each country on the map to its capital city.',
        payload: {
          prompts: [
            { id: 'P1', text: 'India' },
            { id: 'P2', text: 'Japan' },
            { id: 'P3', text: 'Kenya' },
          ],
          targets: [
            { id: 'A', text: 'New Delhi' },
            { id: 'B', text: 'Tokyo' },
            { id: 'C', text: 'Nairobi' },
            { id: 'D', text: 'Lima' },
          ],
          media: { stem: { assetId, alt: uploadedBody.asset.altText } },
        },
        answerKey: {
          pairs: [
            { promptId: 'P1', targetId: 'A' },
            { promptId: 'P2', targetId: 'B' },
            { promptId: 'P3', targetId: 'C' },
          ],
        },
        defaultMarks: 3,
        negativeMarks: 0,
      },
      meta: { tags: ['e2e'], difficulty: 2, section: null, externalRef: `${run}-matching` },
    });

    await api('POST', `/api/v1/banks/${bankId}/questions`, {
      definition: {
        type: 'ordering',
        stemRich: 'Put the stages of mitosis into the correct order.',
        payload: {
          items: [
            { id: 'A', text: 'Prophase' },
            { id: 'B', text: 'Metaphase' },
            { id: 'C', text: 'Anaphase' },
            { id: 'D', text: 'Telophase' },
          ],
        },
        answerKey: { order: ['A', 'B', 'C', 'D'] },
        defaultMarks: 4,
        negativeMarks: 0,
      },
      meta: { tags: ['e2e'], difficulty: 3, section: null, externalRef: `${run}-ordering` },
    });
  }

  /**
   * Pass 8 — the three manually marked types, authored through the real API.
   *
   * The essay carries a RUBRIC, which goes into `question_versions.rubric_jsonb`
   * — a column no session can select — so the spec can prove a marker is handed
   * one and a candidate never is.
   */
  if (options.withPass8Questions) {
    await api('POST', `/api/v1/banks/${bankId}/questions`, {
      definition: {
        type: 'essay',
        stemRich: 'Explain, in your own words, why a lab exam needs a server-authoritative clock.',
        payload: { wordLimit: 120, rows: 8 },
        answerKey: {},
        defaultMarks: 10,
        negativeMarks: 0,
      },
      meta: { tags: ['e2e'], difficulty: 3, section: null, externalRef: `${run}-essay` },
      rubric: {
        criteria: [
          { id: 'clock', label: 'Names the device clock as untrustworthy', maxPoints: 4 },
          { id: 'fairness', label: 'Connects it to fairness between candidates', maxPoints: 4 },
          { id: 'expression', label: 'Expression', maxPoints: 2 },
        ],
        notes: 'Full marks need both the mechanism and its consequence.',
      },
    });

    await api('POST', `/api/v1/banks/${bankId}/questions`, {
      definition: {
        type: 'photo_upload',
        stemRich: 'Photograph your working for the timing calculation.',
        payload: { maxImages: 4 },
        answerKey: {},
        defaultMarks: 6,
        negativeMarks: 0,
      },
      meta: { tags: ['e2e'], difficulty: 2, section: null, externalRef: `${run}-photo` },
    });

    await api('POST', `/api/v1/banks/${bankId}/questions`, {
      definition: {
        type: 'file_upload',
        stemRich: 'Upload your workings as a PDF.',
        payload: { accept: ['.pdf'], maxFiles: 1 },
        answerKey: {},
        defaultMarks: 4,
        negativeMarks: 0,
      },
      meta: { tags: ['e2e'], difficulty: 2, section: null, externalRef: `${run}-file` },
    });
  }

  const questions = (await api('GET', `/api/v1/banks/${bankId}/questions`)) as {
    questions: Array<{ current_version_id: string | null }>;
  };
  const versionIds = questions.questions
    .map((question) => question.current_version_id)
    .filter((id): id is string => id !== null);

  // --- exam -----------------------------------------------------------------
  const exam = (await api('POST', '/api/v1/exams', {
    title: `E2E ${run} exam`,
    description: 'playwright fixture',
    settings: {
      timing: { totalDurationSec: options.durationSec, mode: 'exam', graceSec: options.graceSec },
      navigation: { mode: 'free', allowBackward: true, allowSectionReentry: false },
      feedback: {
        releasePolicy: options.releasePolicy ?? 'after_close',
        showScore: true,
        showCorrectAnswers: false,
        showSectionBreakdown: true,
      },
      // Deterministic order keeps the specs readable; shuffling is tested in the
      // engine suite, exhaustively.
      shuffle: { questions: false, options: false },
      // Pass 8. Absent means the engine's defaults: single, blind marking.
      ...(options.grading ? { grading: options.grading } : {}),
      // Pass 9. Absent means "capture nothing".
      ...(options.proctoring ? { proctoring: options.proctoring } : {}),
      integrityTier: options.integrityTier ?? 'T0',
      integrity: {
        fullscreen_required: options.fullscreenRequired ?? false,
        max_warnings: options.maxWarnings ?? 3,
        on_exceed: 'suspend_and_submit',
      },
    },
  })) as { examId: string; examVersionId: string };

  const section = (await api('POST', `/api/v1/exam-versions/${exam.examVersionId}/sections`, {
    title: 'Part A',
    durationSec: null,
    scoringPolicy: {
      partialCredit: 'none',
      negativeMarking: { enabled: true, override: null },
      marksOverride: null,
    },
  })) as { sectionId: string };

  await api('POST', `/api/v1/sections/${section.sectionId}/rules`, {
    questionVersionIds: versionIds,
    marksOverride: null,
  });

  await api('POST', `/api/v1/exam-versions/${exam.examVersionId}/publish`);

  // --- schedule + assignment -------------------------------------------------
  const closesAt = new Date(Date.now() + (options.closesInMs ?? 6 * 3_600_000)).toISOString();
  const schedule = (await api('POST', '/api/v1/schedules', {
    examVersionId: exam.examVersionId,
    name: `E2E ${options.label}`,
    // Already open; closing well beyond the test unless a spec wants otherwise.
    opensAt: new Date(Date.now() - 60_000).toISOString(),
    closesAt,
    timezone: 'Asia/Kolkata',
    centreId: null,
    lateStartLimitSec: 0,
  })) as { scheduleId: string };

  // Assign the candidate individually, so the fixture does not depend on cohorts.
  const studentId = await resolveStudentId(options);
  await api('POST', `/api/v1/schedules/${schedule.scheduleId}/assignments`, {
    cohortId: null,
    userId: studentId,
  });

  await fetch(`${options.baseUrl}/api/v1/auth/logout`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: '{}',
  });

  return {
    scheduleId: schedule.scheduleId,
    examId: exam.examId,
    bankId,
    examVersionId: exam.examVersionId,
    closesAt,
    assetId,
  };
}

/** The seeded candidate's profile id, read with the service key. */
async function resolveStudentId(options: { studentEmail: string }): Promise<string> {
  const { createClient } = await import('@supabase/supabase-js');
  const service = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );

  const { data, error } = await service.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (error) throw new Error(`could not list users: ${error.message}`);

  const student = data.users.find((user) => user.email === options.studentEmail);
  if (!student) throw new Error(`seeded candidate ${options.studentEmail} not found`);
  return student.id;
}
