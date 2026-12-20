import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { serviceClient, signInAs } from './helpers';
import { commitImport, dryRunImport } from '@/lib/services/imports';
import {
  addFixedQuestions,
  createAssignment,
  createExam,
  createSchedule,
  createSection,
  publishExamVersion,
} from '@/lib/services/exams';
import { sampleWorkbook } from '@/tests/fixtures/workbooks';

/**
 * Builds a complete, scheduled, assigned exam so the delivery tests have
 * something real to sit. Reuses the Pass 1 and Pass 2 services end to end rather
 * than inserting rows directly — if the builder breaks, these tests should notice.
 */

export interface DeliveryFixture {
  orgId: string;
  examId: string;
  examVersionId: string;
  bankId: string;
  scheduleId: string;
  sectionId: string;
  /** Pass 10. Every section of the paper, in authored order. */
  sectionIds: string[];
  studentId: string;
  /** Pass 9. Seeded locals named in `extraCandidates`, mapped to their user ids. */
  extraCandidateIds: Record<string, string>;
  closesAt: string;
  cleanup: () => Promise<void>;
}

export async function buildDeliveryFixture(options?: {
  /** Exam duration. Short values are how the timeout tests work. */
  durationSec?: number;
  graceSec?: number;
  /** Window offsets relative to now, in ms. */
  opensInMs?: number;
  closesInMs?: number;
  questionCount?: number;
  label?: string;
  /**
   * Pass 4. Defaults match the spec's defaults: hold until the window closes,
   * and do not publish correct answers.
   */
  releasePolicy?: 'after_close' | 'immediate' | 'manual' | 'hold_until_close' | 'instant';
  showCorrectAnswers?: boolean;
  showScore?: boolean;
  partialCredit?: 'none' | 'partial' | 'partial_with_penalty';
  /** Pass 5. T0 (the default) records integrity signals but never acts on them. */
  integrityTier?: 'T0' | 'T1';
  maxWarnings?: number;
  fullscreenRequired?: boolean;
  onExceed?: 'suspend_and_submit' | 'warn_only';
  /**
   * Pass 7. With shuffling ON, matching's two columns and ordering's sequence
   * are presented in an order derived from the attempt's seed — which is the
   * thing the Pass 7 suite has to be able to observe.
   */
  shuffleOptions?: boolean;
  shuffleQuestions?: boolean;
  /** Question versions to use instead of the first N of the sample bank. */
  pickVersions?: (rows: Array<{ externalRef: string | null; versionId: string }>) => string[];
  /**
   * Pass 8. Question versions from ANOTHER bank to put on the paper, appended
   * to whatever the sample bank contributed.
   *
   * Added BEFORE publish, deliberately: Pass 2's freeze trigger refuses to
   * change a published version's sections or rules, for service_role too, and
   * that refusal is the whole point of publishing. A test that needs a bespoke
   * paper composes it before the freeze, like an examiner would.
   */
  extraVersionIds?: string[];
  /**
   * Pass 9. Additional seeded candidates to assign to this schedule.
   *
   * Exists so "a candidate cannot reach another candidate's captures" can be
   * asserted with two real student sessions. Asserting it with a staff session
   * would test staff reach — a different predicate, which would pass even if
   * candidate-to-candidate isolation were broken.
   */
  extraCandidates?: string[];
  /**
   * Pass 9. `settings_jsonb.proctoring` (BUILD-SPEC §15.1).
   *
   * Absent means absent: the fixture writes NO proctoring block unless asked,
   * so the Pass 3-8 suites keep exercising the "a frozen version carries no such
   * key" path that every `resolveProctoring()` call has to survive.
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
   * Pass 10. The ExamMode: `settings_jsonb.navigation` and `.timing.mode`.
   *
   * Defaults are the Pass 3 ones — free navigation on one exam clock — so every
   * earlier suite keeps exercising the path where no section state exists at
   * all, which is what every exam published before this pass looks like.
   */
  navigation?: {
    mode: 'free' | 'linear' | 'sectional';
    allowBackward?: boolean;
    allowSectionReentry?: boolean;
  };
  /** 'section' (or 'per_section') gives each section its own clock. */
  timingMode?: 'exam' | 'section' | 'global' | 'per_section';
  /**
   * Pass 10. More than one section, each with its own clock and its own slice of
   * the paper.
   *
   * The question versions are dealt out across the sections in order, so a
   * fixture asking for three sections of two questions needs six in the bank.
   */
  sections?: Array<{ title: string; durationSec?: number | null; questionCount: number }>;
  /**
   * Pass 11. `settings_jsonb.seb` (BUILD-SPEC §14).
   *
   * Set BEFORE publish, like every other frozen settings block, because Pass 2's
   * freeze trigger refuses to change a published version's settings — for
   * `service_role` too, which is the whole point of publishing. A fixture that
   * needed Safe Exam Browser switched on afterwards would be asking the system to
   * do the thing it exists to prevent.
   */
  seb?: {
    require_seb?: boolean;
    accept_keys?: Array<'config_key' | 'browser_exam_key'>;
    allow_js_api?: boolean;
    download_note?: string;
    quit_password_set?: boolean;
  };
  /**
   * Pass 11. The exam's Safe Exam Browser KEYS, written before publish.
   *
   * Required whenever `seb.require_seb` is on, because `sebPublishReadiness()`
   * refuses to publish an exam that would refuse every candidate — which is the
   * rule working, and which this fixture discovered the first time it tried to
   * build a locked-down exam without one.
   */
  sebKeys?: { configKey?: string | null; browserExamKeys?: string[] };
  /** Pass 8. `settings_jsonb.grading` — double marking and blind marking. */
  grading?: {
    doubleMarking?: {
      enabled: boolean;
      requiredMarks?: number;
      toleranceMarks?: number;
      resolution?: 'average' | 'highest' | 'third_marker';
    };
    blindMarking?: boolean;
  };
}): Promise<DeliveryFixture> {
  const run = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const label = options?.label ?? 'delivery';
  const durationSec = options?.durationSec ?? 3600;
  const graceSec = options?.graceSec ?? 60;
  const opensInMs = options?.opensInMs ?? -60_000; // already open
  const closesInMs = options?.closesInMs ?? 4 * 3_600_000;

  /** Pass 10. Both spellings reach the same stored mode (see `TimingModeInput`). */
  const sectionTimed =
    options?.timingMode === 'section' || options?.timingMode === 'per_section';

  const examiner = await signInAs('examiner');
  const student = await signInAs('student');
  const service = serviceClient();

  const {
    data: { user: examinerUser },
  } = await examiner.auth.getUser();
  const {
    data: { user: studentUser },
  } = await student.auth.getUser();

  const { data: profile } = await examiner
    .from('profiles')
    .select('org_id')
    .eq('id', examinerUser!.id)
    .single();
  const orgId = profile!.org_id!;

  // --- bank, filled from the Pass 1 sample sheet ---------------------------
  const { data: bank, error: bankError } = await examiner
    .from('question_banks')
    .insert({ org_id: orgId, name: `${label} bank ${run}`, owner_id: examinerUser!.id, status: 'active' })
    .select('id')
    .single();
  if (bankError) throw new Error(`bank: ${bankError.message}`);

  const bytes = sampleWorkbook();
  const dry = await dryRunImport(examiner, { bankId: bank.id, file: { name: 'b.xlsx', bytes } });
  if ('error' in dry) throw new Error(`dry run: ${dry.error}`);
  const commit = await commitImport(examiner, {
    bankId: bank.id,
    file: { name: 'b.xlsx', bytes },
    fingerprint: dry.result.fingerprint,
  });
  if ('error' in commit) throw new Error(`commit: ${commit.error}`);

  const { data: questions } = await examiner
    .from('questions')
    .select('current_version_id, external_ref')
    .eq('bank_id', bank.id)
    .order('external_ref');

  const available = (questions ?? [])
    .filter((question) => question.current_version_id !== null)
    .map((question) => ({
      externalRef: question.external_ref,
      versionId: question.current_version_id as string,
    }));

  const versionIds = [
    ...(options?.pickVersions
      ? options.pickVersions(available)
      : available.map((row) => row.versionId).slice(0, options?.questionCount ?? 4)),
    ...(options?.extraVersionIds ?? []),
  ];

  // --- exam with one fixed section -----------------------------------------
  const exam = await createExam(examiner, orgId, examinerUser!.id, {
    title: `${label} exam ${run}`,
    description: 'delivery fixture',
    settings: {
      timing: {
        /**
         * Pass 10. A section-timed exam carries NO total duration: the attempt's
         * is the sum of the section clocks, which `loadScheduleContext()`
         * computes, and publish validation refuses an exam-timed paper with no
         * total.
         */
        totalDurationSec: sectionTimed ? null : durationSec,
        mode: options?.timingMode ?? 'exam',
        graceSec,
      },
      navigation: {
        mode: options?.navigation?.mode ?? 'free',
        allowBackward:
          options?.navigation?.allowBackward ??
          (options?.navigation?.mode === 'linear' ? false : true),
        allowSectionReentry: options?.navigation?.allowSectionReentry ?? false,
      },
      feedback: {
        releasePolicy: options?.releasePolicy ?? 'after_close',
        showScore: options?.showScore ?? true,
        showCorrectAnswers: options?.showCorrectAnswers ?? false,
        showSectionBreakdown: true,
      },
      shuffle: {
        questions: options?.shuffleQuestions ?? false,
        options: options?.shuffleOptions ?? false,
      },
      // Pass 8. Absent means the engine's defaults: single, blind marking.
      ...(options?.grading ? { grading: options.grading } : {}),
      // Pass 9. Absent means "capture nothing", which is what every version
      // published before this pass says by saying nothing.
      ...(options?.proctoring ? { proctoring: options.proctoring } : {}),
      // Pass 11. Absent means "Safe Exam Browser is not required".
      ...(options?.seb ? { seb: options.seb } : {}),
      integrityTier: options?.integrityTier ?? 'T0',
      integrity: {
        fullscreen_required: options?.fullscreenRequired ?? false,
        max_warnings: options?.maxWarnings ?? 3,
        on_exceed: options?.onExceed ?? 'suspend_and_submit',
      },
    },
  });
  if ('error' in exam) throw new Error(`exam: ${exam.error}`);

  /**
   * Pass 10. One section by default — the Pass 3 shape — or as many as the test
   * asked for, with the paper dealt out across them in order.
   */
  const sectionSpecs = options?.sections ?? [
    { title: 'Part A', durationSec: sectionTimed ? durationSec : null, questionCount: versionIds.length },
  ];

  const sectionIds: string[] = [];
  let cursor = 0;

  for (const spec of sectionSpecs) {
    const created = await createSection(examiner, exam.examVersionId, {
      title: spec.title,
      durationSec:
        spec.durationSec !== undefined
          ? spec.durationSec
          : sectionTimed
            ? durationSec
            : null,
      scoringPolicy: {
        partialCredit: options?.partialCredit ?? 'none',
        negativeMarking: { enabled: true, override: null },
        marksOverride: null,
      },
    });
    if ('error' in created) throw new Error(`section(${spec.title}): ${created.error}`);

    const slice = versionIds.slice(cursor, cursor + spec.questionCount);
    cursor += spec.questionCount;

    if (slice.length !== spec.questionCount) {
      throw new Error(
        `section(${spec.title}) wanted ${spec.questionCount} questions but the bank had ${slice.length} left`,
      );
    }

    const addedToSection = await addFixedQuestions(examiner, created.sectionId, {
      questionVersionIds: slice,
      marksOverride: null,
    });
    if ('error' in addedToSection) throw new Error(`questions(${spec.title}): ${addedToSection.error}`);

    sectionIds.push(created.sectionId);
  }

  const section = { sectionId: sectionIds[0] as string };

  /**
   * Pass 11. The keys go in BEFORE publish.
   *
   * Written with the service-role client rather than through
   * `set_exam_seb_config()`, because the fixture is not always acting as somebody
   * who may configure the exam — several Pass 11 tests are about what happens
   * when a candidate tries.
   */
  if (options?.sebKeys) {
    const { error: keyError } = await service.from('exam_seb_configs').upsert(
      {
        exam_version_id: exam.examVersionId,
        config_key: options.sebKeys.configKey ?? null,
        browser_exam_keys: options.sebKeys.browserExamKeys ?? [],
        start_url: 'http://127.0.0.1:3000/student',
      },
      { onConflict: 'exam_version_id' },
    );
    if (keyError) throw new Error(`seb keys: ${keyError.message}`);
  }

  const published = await publishExamVersion(examiner, exam.examVersionId);
  if ('error' in published) throw new Error(`publish: ${JSON.stringify(published.details ?? published.error)}`);

  // --- schedule and assignment ---------------------------------------------
  const closesAt = new Date(Date.now() + closesInMs).toISOString();
  const schedule = await createSchedule(examiner, orgId, examinerUser!.id, {
    examVersionId: exam.examVersionId,
    name: `${label} session ${run}`,
    opensAt: new Date(Date.now() + opensInMs).toISOString(),
    closesAt,
    timezone: 'Asia/Kolkata',
    centreId: null,
    lateStartLimitSec: 0,
  });
  if ('error' in schedule) throw new Error(`schedule: ${schedule.error}`);

  const assignment = await createAssignment(examiner, schedule.scheduleId, examinerUser!.id, {
    cohortId: null,
    userId: studentUser!.id,
  });
  if ('error' in assignment) throw new Error(`assignment: ${assignment.error}`);

  const extraCandidateIds: Record<string, string> = {};
  for (const local of options?.extraCandidates ?? []) {
    const extra = await signInAs(local);
    const {
      data: { user: extraUser },
    } = await extra.auth.getUser();
    await extra.auth.signOut({ scope: 'local' });

    if (!extraUser) throw new Error(`extra candidate ${local} has no auth user`);
    extraCandidateIds[local] = extraUser.id;

    const extraAssignment = await createAssignment(
      examiner,
      schedule.scheduleId,
      examinerUser!.id,
      { cohortId: null, userId: extraUser.id },
    );
    if ('error' in extraAssignment) throw new Error(`assignment(${local}): ${extraAssignment.error}`);
  }

  await examiner.auth.signOut({ scope: 'local' });
  await student.auth.signOut({ scope: 'local' });

  return {
    orgId,
    extraCandidateIds,
    examId: exam.examId,
    examVersionId: exam.examVersionId,
    bankId: bank.id,
    scheduleId: schedule.scheduleId,
    sectionId: section.sectionId,
    sectionIds,
    studentId: studentUser!.id,
    closesAt,
    cleanup: async () => {
      /**
       * SCHEDULES FIRST, and the schedule is what actually matters.
       *
       * Deleting it cascades to the attempts, responses, grades and results —
       * every row tied to the shared demo candidate. Leaving those behind is
       * what made an unrelated spec's "no results yet" assertion fail, so this
       * is the part that has to work. (It only became possible at all once
       * migration 0007 §18 fixed the finalise guard, which used to abort the
       * cascade onto `responses`.)
       *
       * The exam and its bank are then deliberately NOT deleted when the version
       * has been published: `app.reject_published_version_change()` refuses, and
       * rightly — a published version is the definition of a paper candidates
       * sat, and the point of Pass 2's freeze is that it cannot be removed out
       * from under them. A little accumulated exam metadata in a local database
       * is the price of that guarantee.
       */
      const { error: scheduleError } = await service
        .from('schedules')
        .delete()
        .eq('id', schedule.scheduleId);
      if (scheduleError) {
        console.error('[fixture] schedule cleanup failed', scheduleError.message);
      }

      const { error: examError } = await service.from('exams').delete().eq('id', exam.examId);
      if (examError && !/published and cannot be deleted/i.test(examError.message)) {
        console.error('[fixture] exam cleanup failed', examError.message);
      }

      const { error: bankError } = await service
        .from('question_banks')
        .delete()
        .eq('id', bank.id);
      // The bank's questions are pinned by the published exam's section_rules.
      if (bankError && !/violates foreign key/i.test(bankError.message)) {
        console.error('[fixture] bank cleanup failed', bankError.message);
      }
    },
  };
}

/** Counts an attempt's rows with the service client, bypassing RLS deliberately. */
export async function attemptRow(
  service: SupabaseClient<Database>,
  attemptId: string,
) {
  const { data } = await service
    .from('attempts')
    .select('id, status, started_at, deadline_at, submitted_at, submit_reason, total_items')
    .eq('id', attemptId)
    .maybeSingle();
  return data;
}
