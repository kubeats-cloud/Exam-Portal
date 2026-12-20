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
  /** Pass 10. Every section of the paper, in authored order. */
  sectionIds: string[];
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
   * Pass 12. Adds a coding question — two allowed languages, starter code, two
   * worked examples and two hidden tests — so the runner spec has a code editor
   * to type into and example tests to run.
   */
  withPass12Questions?: boolean;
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
  /**
   * Pass 10. The ExamMode (BUILD-SPEC §14).
   *
   * Absent means the Pass 3 shape — free navigation on one exam clock — so every
   * earlier spec keeps exercising the paper that has no section state at all.
   */
  navigation?: {
    mode: 'free' | 'linear' | 'sectional';
    allowBackward?: boolean;
    allowSectionReentry?: boolean;
  };
  timingMode?: 'exam' | 'section' | 'global' | 'per_section';
  /**
   * Pass 10. Several sections, each with its own clock and its own slice of the
   * imported questions, dealt out in order.
   */
  sections?: Array<{ title: string; durationSec?: number | null; questionCount: number }>;
  /**
   * Pass 11. `settings_jsonb.seb` and the exam's keys (BUILD-SPEC §14).
   *
   * The policy is frozen with the version, so it is set before publish; the KEYS
   * must be in place by then too, because `sebPublishReadiness()` refuses to
   * publish an exam that requires Safe Exam Browser and holds no key — such an
   * exam would refuse every candidate, including a correctly configured client.
   */
  seb?: {
    require_seb?: boolean;
    allow_js_api?: boolean;
    download_note?: string;
    accept_keys?: Array<'config_key' | 'browser_exam_key'>;
  };
  sebKeys?: { configKey?: string; browserExamKeys?: string[] };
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
  /** Pass 10. Both spellings reach the same stored mode (see `TimingModeInput`). */
  const sectionTimed = options.timingMode === 'section' || options.timingMode === 'per_section';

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

  if (options.withPass12Questions) {
    await api('POST', `/api/v1/banks/${bankId}/questions`, {
      definition: {
        type: 'coding',
        stemRich: 'Read one line of integers separated by spaces and print their sum.',
        payload: {
          languages: ['python3', 'javascript'],
          starterCode: {
            python3: '# read the line, print the sum\n',
            javascript: '// read the line, print the sum\n',
          },
          limits: { timeSec: 2, memoryKb: 131072, outputKb: 256 },
          visibleTests: [
            { id: 'example-1', name: 'Two numbers', stdin: '2 3\n', expectedStdout: '5\n' },
            { id: 'example-2', name: 'Negatives', stdin: '-4 9\n', expectedStdout: '5\n' },
          ],
        },
        /**
         * The hidden tests travel to `answer_key_jsonb`, which no session can
         * select — and the spec asserts they are nowhere in what the browser
         * received.
         */
        answerKey: {
          /**
           * Distinctive numbers, deliberately.
           *
           * The spec searches every response the browser received for these, so
           * a hidden test's input and expected output have to be strings that
           * could only have come from the answer key — `600` matched a font
           * weight in the stylesheet, which is a check passing or failing for
           * reasons that have nothing to do with the claim.
           */
          hiddenTests: [
            { id: 'hidden-1', stdin: '424242 100000 7\n', expectedStdout: '524249\n' },
            { id: 'hidden-2', stdin: '999777 1\n', expectedStdout: '999778\n' },
          ],
          referenceSolution: {
            language: 'python3',
            /**
             * Deliberately NOT the program a candidate would write.
             *
             * The spec searches every response the browser received for this
             * marker, so the reference solution has to be distinguishable from a
             * correct answer — otherwise the candidate's own code, echoed back by
             * the save path, would satisfy the search and the check would pass
             * for the wrong reason.
             */
            source: '# REFERENCE-SOLUTION-E2E-MARKER\nimport sys\nprint(sum(map(int, sys.stdin.read().split())))\n',
          },
        },
        defaultMarks: 10,
        negativeMarks: 0,
      },
      meta: { tags: ['e2e'], difficulty: 3, section: null, externalRef: `${run}-coding` },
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
      timing: {
        /**
         * Pass 10. A section-timed paper carries NO total: the attempt's
         * duration is the sum of its section clocks, and publish validation
         * refuses an exam-timed paper with no total.
         */
        totalDurationSec: sectionTimed ? null : options.durationSec,
        mode: options.timingMode ?? 'exam',
        graceSec: options.graceSec,
      },
      navigation: {
        mode: options.navigation?.mode ?? 'free',
        allowBackward:
          options.navigation?.allowBackward ?? (options.navigation?.mode === 'linear' ? false : true),
        allowSectionReentry: options.navigation?.allowSectionReentry ?? false,
      },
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
      // Pass 11. Absent means "Safe Exam Browser is not required".
      ...(options.seb ? { seb: options.seb } : {}),
      integrityTier: options.integrityTier ?? 'T0',
      integrity: {
        fullscreen_required: options.fullscreenRequired ?? false,
        max_warnings: options.maxWarnings ?? 3,
        on_exceed: 'suspend_and_submit',
      },
    },
  })) as { examId: string; examVersionId: string };

  /**
   * Pass 10. One section by default — the Pass 3 shape — or as many as the spec
   * asked for, with the imported questions dealt out across them in order.
   */
  const sectionSpecs = options.sections ?? [
    {
      title: 'Part A',
      durationSec: sectionTimed ? options.durationSec : null,
      questionCount: versionIds.length,
    },
  ];

  const sectionIds: string[] = [];
  let cursor = 0;

  for (const spec of sectionSpecs) {
    const created = (await api('POST', `/api/v1/exam-versions/${exam.examVersionId}/sections`, {
      title: spec.title,
      durationSec:
        spec.durationSec !== undefined ? spec.durationSec : sectionTimed ? options.durationSec : null,
      scoringPolicy: {
        partialCredit: 'none',
        negativeMarking: { enabled: true, override: null },
        marksOverride: null,
      },
    })) as { sectionId: string };

    const slice = versionIds.slice(cursor, cursor + spec.questionCount);
    cursor += spec.questionCount;
    if (slice.length !== spec.questionCount) {
      throw new Error(
        `section(${spec.title}) wanted ${spec.questionCount} questions but ${slice.length} were left`,
      );
    }

    await api('POST', `/api/v1/sections/${created.sectionId}/rules`, {
      questionVersionIds: slice,
      marksOverride: null,
    });

    sectionIds.push(created.sectionId);
  }

  /**
   * Pass 11. The keys go in before publish, through the audited staff endpoint —
   * the same path an examiner uses, so the fixture exercises it rather than
   * reaching past it into the table.
   */
  if (options.sebKeys) {
    await api('PUT', `/api/v1/exam-versions/${exam.examVersionId}/seb-config`, {
      ...(options.sebKeys.configKey ? { configKey: options.sebKeys.configKey } : {}),
      browserExamKeys: options.sebKeys.browserExamKeys ?? [],
      startUrl: `${options.baseUrl}/student`,
      regenerateConfig: true,
    });
  }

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
    sectionIds,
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
