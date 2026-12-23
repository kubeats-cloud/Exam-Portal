import { ExamSettingsInput } from '@/lib/contracts';
import { plural } from '@/app/_components/result-format';

/**
 * What the exam-creation screens collect, and how it becomes API input.
 *
 * Plain functions, no React and no network: the 4-screen flow and the draft
 * settings panel on the exam page share them, so the two cannot disagree about
 * what a switch means. Nothing here is a rule. Zod, `lib/engine` and the
 * database judge every value again; `draftIssues()` only says the same things
 * EARLIER and in plain words.
 *
 * Numbers are held as the TEXT somebody typed, so an emptied box is empty
 * rather than 0.
 */

export interface SettingsDraft {
  durationMin: string;
  timing: 'exam' | 'section';
  navigation: 'free' | 'linear' | 'sectional';
  shuffleQuestions: boolean;
  shuffleOptions: boolean;
  monitored: boolean;
  maxWarnings: string;
  fullscreen: boolean;
  identityCheck: boolean;
  snapshots: boolean;
  snapshotMin: string;
  retentionDays: string;
  declineAlternative: string;
  requireSeb: boolean;
  release: 'immediate' | 'after_close' | 'manual';
  showScore: boolean;
  showBreakdown: boolean;
  showCorrect: boolean;
}

export const DEFAULT_SETTINGS: SettingsDraft = {
  durationMin: '90',
  timing: 'exam',
  navigation: 'free',
  shuffleQuestions: true,
  shuffleOptions: true,
  monitored: false,
  maxWarnings: '3',
  fullscreen: true,
  identityCheck: false,
  snapshots: false,
  snapshotMin: '5',
  retentionDays: '30',
  declineAlternative:
    'Report to the examination hall and complete the check with an invigilator in person.',
  requireSeb: false,
  release: 'after_close',
  showScore: true,
  showBreakdown: true,
  showCorrect: false,
};

export type PartialCreditChoice = 'none' | 'partial' | 'partial_with_penalty';

export interface MarkingDraft {
  /** Empty: every question keeps the marks it has in the bank. */
  marksEach: string;
  negative: boolean;
  /** Empty: every question keeps its own deduction. */
  penalty: string;
  partialCredit: PartialCreditChoice;
}

/** Negative marking starts OFF: somebody has to choose it. */
export const DEFAULT_MARKING: MarkingDraft = {
  marksEach: '',
  negative: false,
  penalty: '',
  partialCredit: 'none',
};

export interface PickedQuestion {
  versionId: string;
  bankId: string;
  marks: number;
}

export interface PoolFilterDraft {
  tags: string;
  type: string;
  difficultyMin: string;
  difficultyMax: string;
}

export interface SectionDraft {
  /** Stable identity for list keys; never sent. */
  uid: number;
  title: string;
  mode: 'pick' | 'random';
  bankId: string;
  picks: PickedQuestion[];
  drawCount: string;
  filter: PoolFilterDraft;
  /** Used only when each section has its own clock. */
  durationMin: string;
}

export function newSection(uid: number, position: number): SectionDraft {
  return {
    uid,
    title: `Section ${String.fromCharCode(65 + (position % 26))}`,
    mode: 'pick',
    bankId: '',
    picks: [],
    drawCount: '10',
    filter: { tags: '', type: '', difficultyMin: '', difficultyMax: '' },
    durationMin: '',
  };
}

/** The next section, under a letter no other section still uses. */
export function nextSection(sections: SectionDraft[]): SectionDraft {
  const uid = Math.max(-1, ...sections.map((section) => section.uid)) + 1;
  const used = new Set(sections.map((section) => section.title.trim()));
  for (let step = 0; step < 26; step += 1) {
    const section = newSection(uid, sections.length + step);
    if (!used.has(section.title)) return section;
  }
  return newSection(uid, sections.length);
}

/** What one random pool resolved to, as `POST /pools/count` answered. */
export interface PoolInfo {
  size: number;
  /** Marks of a small sample: enough to spot a mixture, not to rule one out. */
  sampleMarks: number[];
}

export interface ScheduleDraft {
  opensAt: string;
  closesAt: string;
  cohortId: string;
  lateStartMin: string;
}

export interface ExamDraft {
  title: string;
  description: string;
  sections: SectionDraft[];
  marking: MarkingDraft;
  settings: SettingsDraft;
  schedule: ScheduleDraft;
}

/* ---------------------------------------------------------------------------
 * To and from settings_jsonb
 * ------------------------------------------------------------------------- */

function numberOf(text: string): number | null {
  if (text.trim() === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

function secondsOf(minutes: string): number | null {
  const value = numberOf(minutes);
  return value === null ? null : Math.round(value * 60);
}

/**
 * The settings block for the API.
 *
 * `base` is the stored block when an existing draft is being edited. Everything
 * these screens have no control for (double marking, the grace period, SEB's
 * download note, section re-entry) is carried through from it: PUT replaces the
 * whole block, so anything dropped here would be silently switched off.
 */
export function toSettingsInput(
  draft: SettingsDraft,
  base: ExamSettingsInput | null = null,
): ExamSettingsInput {
  const sameNavigation = base !== null && base.navigation.mode === draft.navigation;
  const capturing = draft.identityCheck || draft.snapshots;

  const settings: ExamSettingsInput = {
    ...(base ?? {}),
    timing: {
      totalDurationSec: draft.timing === 'exam' ? secondsOf(draft.durationMin) : null,
      mode: draft.timing,
      graceSec: base?.timing.graceSec ?? 60,
    },
    navigation: sameNavigation
      ? base.navigation
      : {
          mode: draft.navigation,
          allowBackward: draft.navigation !== 'linear',
          allowSectionReentry: false,
        },
    feedback: {
      releasePolicy: draft.release,
      showScore: draft.showScore,
      showCorrectAnswers: draft.showCorrect,
      showSectionBreakdown: draft.showBreakdown,
    },
    shuffle: { questions: draft.shuffleQuestions, options: draft.shuffleOptions },
    integrityTier: draft.monitored ? 'T1' : 'T0',
    integrity: {
      ...(base?.integrity ?? { on_exceed: 'suspend_and_submit' as const }),
      fullscreen_required: draft.fullscreen,
      max_warnings: numberOf(draft.maxWarnings) ?? 3,
    },
  };

  if (draft.requireSeb) {
    settings.seb = {
      accept_keys: ['config_key', 'browser_exam_key'],
      allow_js_api: true,
      ...base?.seb,
      require_seb: true,
    };
  } else if (base?.seb) {
    settings.seb = { ...base.seb, require_seb: false };
  }

  if (capturing) {
    const had = base?.proctoring?.identity_check === true ? base.proctoring : null;
    settings.proctoring = {
      ...base?.proctoring,
      identity_check: draft.identityCheck,
      require_id_card: had?.require_id_card ?? true,
      require_face: had?.require_face ?? true,
      live_snapshots: draft.snapshots,
      snapshot_interval_sec: secondsOf(draft.snapshotMin) ?? 300,
      retention_days: numberOf(draft.retentionDays) ?? 30,
      decline_alternative: draft.declineAlternative,
    };
  } else if (base?.proctoring) {
    settings.proctoring = { ...base.proctoring, identity_check: false, live_snapshots: false };
  }

  return settings;
}

/** A stored settings block as form state, with the parsed block to edit over. */
export function fromSettings(stored: unknown): {
  draft: SettingsDraft;
  base: ExamSettingsInput | null;
} {
  const parsed = ExamSettingsInput.safeParse(stored);
  if (!parsed.success) return { draft: DEFAULT_SETTINGS, base: null };
  const base = parsed.data;
  const minutes = (seconds: number) => String(Math.round((seconds / 60) * 100) / 100);

  return {
    base,
    draft: {
      durationMin:
        base.timing.totalDurationSec === null ? '' : minutes(base.timing.totalDurationSec),
      timing: base.timing.mode,
      navigation: base.navigation.mode,
      shuffleQuestions: base.shuffle.questions,
      shuffleOptions: base.shuffle.options,
      monitored: base.integrityTier === 'T1',
      maxWarnings: String(base.integrity.max_warnings),
      fullscreen: base.integrity.fullscreen_required,
      identityCheck: base.proctoring?.identity_check === true,
      snapshots: base.proctoring?.live_snapshots === true,
      snapshotMin:
        base.proctoring?.snapshot_interval_sec === undefined
          ? DEFAULT_SETTINGS.snapshotMin
          : minutes(base.proctoring.snapshot_interval_sec),
      retentionDays: String(base.proctoring?.retention_days ?? DEFAULT_SETTINGS.retentionDays),
      declineAlternative:
        base.proctoring?.decline_alternative ?? DEFAULT_SETTINGS.declineAlternative,
      requireSeb: base.seb?.require_seb === true,
      release: base.feedback.releasePolicy,
      showScore: base.feedback.showScore,
      showBreakdown: base.feedback.showSectionBreakdown,
      showCorrect: base.feedback.showCorrectAnswers,
    },
  };
}

export function toScoringPolicy(marking: MarkingDraft) {
  return {
    partialCredit: marking.partialCredit,
    negativeMarking: {
      enabled: marking.negative,
      override: marking.negative ? numberOf(marking.penalty) : null,
    },
    marksOverride: numberOf(marking.marksEach),
  };
}

type PoolSource = { bankId: string; filter: PoolFilterDraft };

export function toPoolFilter(section: PoolSource) {
  const { filter, bankId } = section;
  return {
    bankId,
    tags: filter.tags
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
    tagsMode: 'any' as const,
    difficultyMin: numberOf(filter.difficultyMin),
    difficultyMax: numberOf(filter.difficultyMax),
    types: filter.type === '' ? [] : [filter.type],
  };
}

/** The cache key for a pool's size: the question the server was asked. */
export function poolKey(section: PoolSource): string {
  return JSON.stringify(toPoolFilter(section));
}

export function toSectionInput(draft: ExamDraft, index: number) {
  const section = draft.sections[index]!;
  return {
    title: section.title.trim() || `Section ${index + 1}`,
    ord: index + 1,
    durationSec: draft.settings.timing === 'section' ? secondsOf(section.durationMin) : null,
    scoringPolicy: toScoringPolicy(draft.marking),
  };
}

/** The zone to render the window in: the one the times were typed in. */
export function browserZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  // Chrome still reports India's zone by its pre-2008 name.
  return zone === 'Asia/Calcutta' ? 'Asia/Kolkata' : zone || 'Asia/Kolkata';
}

export function toScheduleInput(schedule: ScheduleDraft, examVersionId: string) {
  return {
    examVersionId,
    opensAt: new Date(schedule.opensAt).toISOString(),
    closesAt: new Date(schedule.closesAt).toISOString(),
    timezone: browserZone(),
    lateStartLimitSec: secondsOf(schedule.lateStartMin) ?? 0,
  };
}

/* ---------------------------------------------------------------------------
 * Counting, checking, describing
 * ------------------------------------------------------------------------- */

export function questionCount(section: SectionDraft): number {
  return section.mode === 'pick' ? section.picks.length : (numberOf(section.drawCount) ?? 0);
}

/** Total marks, or null when it cannot be known before the server draws. */
export function totalMarks(
  draft: { sections: SectionDraft[]; marking: MarkingDraft },
  pools: Record<string, PoolInfo | undefined>,
): number | null {
  const each = numberOf(draft.marking.marksEach);
  let total = 0;
  for (const section of draft.sections) {
    const count = questionCount(section);
    if (count === 0) continue;
    if (each !== null) {
      total += each * count;
    } else if (section.mode === 'pick') {
      total += section.picks.reduce((sum, pick) => sum + pick.marks, 0);
    } else {
      const marks = new Set(pools[poolKey(section)]?.sampleMarks ?? []);
      if (marks.size !== 1) return null;
      total += [...marks][0]! * count;
    }
  }
  return Math.round(total * 1000) / 1000;
}

export interface DraftIssue {
  /** The screen that fixes it, 1-based. */
  screen: 1 | 2 | 3;
  /** True when it is inside the collapsed Advanced options. */
  advanced?: boolean;
  message: string;
  /** The server would refuse even an unfinished draft carrying this. */
  blocksDraft?: boolean;
}

function outside(text: string, min: number, max: number, whole = false): boolean {
  const value = Number(text);
  return !Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value));
}

/** The settings half, shared with the draft settings panel on the exam page. */
export function settingsIssues(settings: SettingsDraft): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const bad = (message: string, advanced = true) =>
    issues.push({ screen: 3, message, blocksDraft: true, ...(advanced ? { advanced } : {}) });

  if (settings.timing === 'exam') {
    if (settings.durationMin.trim() === '') {
      issues.push({ screen: 3, message: 'Enter how long the exam lasts.' });
    } else if (outside(settings.durationMin, 1, 1440)) {
      bad('Duration must be between 1 and 1440 minutes.', false);
    }
  }
  if (settings.monitored && outside(settings.maxWarnings, 1, 50, true)) {
    bad('Warnings must be a whole number from 1 to 50.');
  }
  if (settings.snapshots && !settings.identityCheck) {
    issues.push({
      screen: 3,
      advanced: true,
      message: 'Photographs during the exam also need the identity check, which asks for consent.',
    });
  }
  if (settings.snapshots && outside(settings.snapshotMin, 1, 30)) {
    bad('Minutes between photographs must be from 1 to 30.');
  }
  if (settings.identityCheck || settings.snapshots) {
    if (outside(settings.retentionDays, 1, 90, true)) {
      bad('Days to keep photographs must be a whole number from 1 to 90.');
    }
    if (settings.declineAlternative.trim() === '') {
      issues.push({
        screen: 3,
        advanced: true,
        message: 'Say what a candidate who declines photographs should do instead.',
      });
    }
  }
  if (settings.showCorrect && settings.release === 'immediate') {
    issues.push({
      screen: 3,
      advanced: true,
      message:
        'Answer review cannot be combined with immediate results: candidates still sitting would see the answers.',
    });
  }
  if (settings.showCorrect && !settings.showScore) {
    issues.push({
      screen: 3,
      advanced: true,
      message: 'Answer review also needs "Show the score" switched on.',
    });
  }
  return issues;
}

export function markingIssues(marking: MarkingDraft): string[] {
  const issues: string[] = [];
  if (marking.marksEach.trim() !== '' && outside(marking.marksEach, 0.001, 999)) {
    issues.push('Marks per question must be more than 0 and at most 999.');
  }
  if (marking.negative && marking.penalty.trim() !== '' && outside(marking.penalty, 0, 999)) {
    issues.push('Marks deducted must be between 0 and 999.');
  }
  return issues;
}

export function scheduleIssues(schedule: ScheduleDraft, nowMs: number): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const say = (message: string, advanced = false) =>
    issues.push({ screen: 3, message, ...(advanced ? { advanced } : {}) });

  if (schedule.opensAt === '' || schedule.closesAt === '') {
    say('Choose when the exam opens and closes.');
  } else {
    const opens = new Date(schedule.opensAt).getTime();
    const closes = new Date(schedule.closesAt).getTime();
    if (!(closes > opens)) say('The closing time must be after the opening time.');
    else if (closes <= nowMs) say('The closing time has already passed.');
  }
  if (schedule.cohortId === '') say('Choose who sits the exam.');
  if (schedule.lateStartMin.trim() !== '' && outside(schedule.lateStartMin, 0, 1440)) {
    say('Late start must be between 0 and 1440 minutes.', true);
  }
  return issues;
}

/** Everything standing between this draft and "Publish & schedule". */
export function draftIssues(
  draft: ExamDraft,
  pools: Record<string, PoolInfo | undefined>,
  nowMs: number,
): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (draft.title.trim() === '') {
    issues.push({ screen: 1, message: 'Give the exam a name.', blocksDraft: true });
  }

  const several = draft.sections.length > 1;
  const picked = new Set<string>();
  const pickedBanks = new Set<string>();
  let repeated = false;

  for (const [index, section] of draft.sections.entries()) {
    // The first section is screen 2; the rest live under Advanced.
    const where = index === 0 ? { screen: 2 as const } : { screen: 3 as const, advanced: true };
    const name = several ? `${section.title.trim() || `Section ${index + 1}`}: ` : '';
    const count = questionCount(section);

    if (section.mode === 'pick') {
      if (count === 0) issues.push({ ...where, message: `${name}tick at least one question.` });
      for (const pick of section.picks) {
        if (picked.has(pick.versionId)) repeated = true;
        picked.add(pick.versionId);
        pickedBanks.add(pick.bankId);
      }
    } else if (section.bankId === '') {
      issues.push({ ...where, message: `${name}choose a question bank.` });
    } else if (count === 0) {
      issues.push({ ...where, message: `${name}enter how many random questions to use.` });
    } else if (outside(section.drawCount, 1, 500, true)) {
      issues.push({
        ...where,
        message: `${name}the number of questions must be a whole number from 1 to 500.`,
        blocksDraft: true,
      });
    } else {
      const pool = pools[poolKey(section)];
      if (pool && count > pool.size) {
        issues.push({
          ...where,
          message: `${name}only ${pool.size} question${pool.size === 1 ? '' : 's'} available, so ${count} cannot be chosen.`,
          blocksDraft: true,
        });
      }
      if (pool && draft.marking.marksEach.trim() === '' && new Set(pool.sampleMarks).size > 1) {
        issues.push({
          screen: 3,
          message: `${name}these questions carry different marks. Set "Marks per question" so every candidate's paper has the same total.`,
        });
      }
    }

    if (section.mode === 'random') {
      const { difficultyMin: min, difficultyMax: max } = section.filter;
      const wrong = [min, max].some((text) => text.trim() !== '' && outside(text, 1, 5, true));
      const reversed = min.trim() !== '' && max.trim() !== '' && Number(min) > Number(max);
      if (wrong || reversed) {
        issues.push({
          screen: 3,
          advanced: true,
          message: wrong
            ? `${name}difficulty must be a whole number from 1 to 5.`
            : `${name}the easiest difficulty cannot be above the hardest.`,
          blocksDraft: true,
        });
      }
    }

    if (draft.settings.timing === 'section') {
      if (section.durationMin.trim() === '') {
        issues.push({ screen: 3, advanced: true, message: `${name}enter its time limit.` });
      } else if (outside(section.durationMin, 1, 1440)) {
        issues.push({
          screen: 3,
          advanced: true,
          message: `${name}time limit must be between 1 and 1440 minutes.`,
          blocksDraft: true,
        });
      }
    }
  }

  if (repeated) {
    issues.push({ screen: 3, advanced: true, message: 'A question is ticked in two sections.' });
  }
  const clash = draft.sections.some(
    (section) =>
      section.mode === 'random' &&
      pickedBanks.has(section.bankId) &&
      Object.values(section.filter).every((value) => value.trim() === ''),
  );
  if (clash) {
    issues.push({
      screen: 3,
      advanced: true,
      message:
        'One section picks at random from a bank whose questions are ticked in another, so a candidate could get the same question twice.',
    });
  }
  if (draft.settings.navigation === 'sectional' && !several) {
    issues.push({
      screen: 3,
      advanced: true,
      message: '"One section at a time" needs at least two sections.',
    });
  }

  for (const message of markingIssues(draft.marking)) {
    issues.push({ screen: 3, message, blocksDraft: true });
  }
  issues.push(...settingsIssues(draft.settings));
  if (draft.settings.requireSeb) {
    issues.push({
      screen: 3,
      advanced: true,
      message:
        'Safe Exam Browser needs your centre’s keys before publishing. Save as draft, then add them on the exam page.',
    });
  }
  issues.push(...scheduleIssues(draft.schedule, nowMs));
  return issues;
}

/** The window is legal but cuts everybody short. Said, not enforced. */
export function shortWindowWarning(draft: ExamDraft): string | null {
  const { opensAt, closesAt } = draft.schedule;
  if (opensAt === '' || closesAt === '') return null;
  const open = (new Date(closesAt).getTime() - new Date(opensAt).getTime()) / 60_000;
  const lasts =
    draft.settings.timing === 'exam'
      ? numberOf(draft.settings.durationMin)
      : draft.sections.reduce((sum, section) => sum + (numberOf(section.durationMin) ?? 0), 0);
  if (lasts === null || open <= 0 || open >= lasts) return null;
  return `The exam is open for ${plural(Math.round(open), 'minute')} but lasts ${lasts}, so nobody gets the full time.`;
}

const RELEASE_WORDS: Record<SettingsDraft['release'], string> = {
  immediate: 'Results shown as soon as a candidate submits',
  after_close: 'Results released when the exam closes',
  manual: 'Results released by staff',
};

export function releaseWords(release: SettingsDraft['release']): string {
  return RELEASE_WORDS[release];
}

/** Every advanced option that differs from its default, for the review. */
export function advancedChanges(draft: ExamDraft): string[] {
  const s = draft.settings;
  const d = DEFAULT_SETTINGS;
  const out: string[] = [];
  if (draft.sections.length > 1) out.push(`${draft.sections.length} sections`);
  if (
    draft.sections.some(
      (x) => x.mode === 'random' && Object.values(x.filter).some((v) => v.trim() !== ''),
    )
  ) {
    out.push('Random questions narrowed by tag, type or difficulty');
  }
  if (draft.marking.partialCredit === 'partial') out.push('Part marks');
  if (draft.marking.partialCredit === 'partial_with_penalty') out.push('Part marks, with a penalty');
  if (s.timing === 'section') out.push('A time limit for each section');
  if (s.navigation === 'linear') out.push('No going back to earlier questions');
  if (s.navigation === 'sectional') out.push('One section at a time');
  if (s.shuffleQuestions !== d.shuffleQuestions) out.push('Questions in the same order for everyone');
  if (s.shuffleOptions !== d.shuffleOptions) out.push('Options in the same order for everyone');
  if (draft.schedule.lateStartMin.trim() !== '' && Number(draft.schedule.lateStartMin) > 0) {
    out.push(`No starting later than ${plural(Number(draft.schedule.lateStartMin), 'minute')} after opening`);
  }
  if (s.monitored) {
    out.push(
      `Monitored: stopped after ${plural(Number(s.maxWarnings), 'warning')}${s.fullscreen ? ', in full screen' : ''}`,
    );
  }
  if (s.identityCheck) out.push('Identity check before starting');
  if (s.snapshots) out.push(`A photograph every ${plural(Number(s.snapshotMin), 'minute')}`);
  if (s.requireSeb) out.push('Safe Exam Browser required');
  if (s.release !== d.release) out.push(RELEASE_WORDS[s.release]);
  if (!s.showScore) out.push('Score hidden from candidates');
  if (!s.showBreakdown) out.push('Section marks hidden from candidates');
  if (s.showCorrect) out.push('Candidates can review the correct answers');
  return out;
}
