import { describe, expect, it } from 'vitest';
import { CreateSectionInput, CreateSectionRuleInput, ExamSettingsInput } from '@/lib/contracts';
import { validateSettings } from '@/lib/engine';
import {
  advancedChanges,
  DEFAULT_MARKING,
  DEFAULT_SETTINGS,
  draftIssues,
  fromSettings,
  newSection,
  nextSection,
  poolKey,
  toPoolFilter,
  toScoringPolicy,
  toSectionInput,
  toSettingsInput,
  totalMarks,
  type ExamDraft,
} from '@/app/_screens/exam-draft';

const NOW = new Date('2027-01-01T09:00').getTime();
const BANK = '6f1b2a4e-9d0c-4b7a-8f3e-1a2b3c4d5e6f';

function ready(change: Partial<ExamDraft> = {}): ExamDraft {
  return {
    title: 'Networks',
    description: '',
    sections: [
      { ...newSection(0, 0), bankId: BANK, picks: [{ versionId: 'v1', bankId: BANK, marks: 4 }] },
    ],
    marking: DEFAULT_MARKING,
    settings: DEFAULT_SETTINGS,
    schedule: {
      opensAt: '2027-01-02T09:00',
      closesAt: '2027-01-02T12:00',
      cohortId: 'c1',
      lateStartMin: '',
    },
    ...change,
  };
}
const messages = (draft: ExamDraft, pools = {}) =>
  draftIssues(draft, pools, NOW).map((issue) => issue.message);

describe('the defaults', () => {
  it('publish as they are, with nothing optional switched on', () => {
    const settings = toSettingsInput(DEFAULT_SETTINGS);
    expect(ExamSettingsInput.parse(settings)).toEqual(settings);
    expect(validateSettings(settings as never).ok).toBe(true);
    expect(settings.integrityTier).toBe('T0');
    expect(settings.seb).toBeUndefined();
    expect(settings.proctoring).toBeUndefined();
    expect(advancedChanges(ready())).toEqual([]);
    expect(messages(ready())).toEqual([]);
  });

  it('negative marking is off, and a leftover penalty is not sent with it', () => {
    expect(toScoringPolicy(DEFAULT_MARKING).negativeMarking).toEqual({
      enabled: false,
      override: null,
    });
    expect(toScoringPolicy({ ...DEFAULT_MARKING, penalty: '1' }).negativeMarking.override).toBeNull();
    expect(toScoringPolicy({ ...DEFAULT_MARKING, negative: true, penalty: '0.5' })).toMatchObject({
      negativeMarking: { enabled: true, override: 0.5 },
    });
  });
});

describe('editing a stored draft', () => {
  const stored = ExamSettingsInput.parse({
    timing: { totalDurationSec: 5400, graceSec: 15 },
    navigation: { mode: 'sectional', allowBackward: false, allowSectionReentry: true },
    feedback: {},
    shuffle: { questions: true },
    integrity: { fullscreen_required: false, max_warnings: 5, on_exceed: 'warn_only' },
    grading: { blindMarking: true, doubleMarking: { enabled: true, requiredMarks: 2 } },
    seb: { require_seb: true, download_note: 'Desktop icon' },
    proctoring: { identity_check: true, require_id_card: false, retention_days: 7 },
  });

  it('an untouched form changes nothing that matters', () => {
    const { draft, base } = fromSettings(stored);
    const saved = ExamSettingsInput.parse(toSettingsInput(draft, base));
    for (const key of ['timing', 'navigation', 'feedback', 'shuffle', 'integrity', 'grading'] as const) {
      expect(saved[key], key).toEqual(stored[key]);
    }
    expect(saved.seb).toMatchObject(stored.seb!);
    expect(saved.proctoring).toMatchObject(stored.proctoring!);
  });

  it('switching a feature off does not leave it on', () => {
    const { draft, base } = fromSettings(stored);
    const saved = toSettingsInput({ ...draft, requireSeb: false, identityCheck: false }, base);
    expect(saved.seb?.require_seb).toBe(false);
    expect(saved.proctoring).toMatchObject({ identity_check: false, live_snapshots: false });
  });

  it('a linear paper cannot go back', () => {
    const { draft, base } = fromSettings(stored);
    expect(toSettingsInput({ ...draft, navigation: 'linear' }, base).navigation).toEqual({
      mode: 'linear',
      allowBackward: false,
      allowSectionReentry: false,
    });
  });
});

describe('what the endpoints accept', () => {
  it('a section and a random rule parse', () => {
    const draft = ready({
      settings: { ...DEFAULT_SETTINGS, timing: 'section' },
      sections: [{ ...newSection(0, 0), bankId: BANK, mode: 'random', durationMin: '20' }],
    });
    expect(CreateSectionInput.parse(toSectionInput(draft, 0)).durationSec).toBe(1200);
    const rule = { kind: 'draw', drawCount: 5, poolFilter: toPoolFilter(draft.sections[0]!) };
    expect(CreateSectionRuleInput.safeParse(rule).success).toBe(true);
  });
});

describe('what stands between a draft and publishing', () => {
  const random = (count: string) =>
    ready({
      sections: [{ ...newSection(0, 0), bankId: BANK, mode: 'random', drawCount: count }],
    });

  it('names everything missing from an empty one', () => {
    const empty = ready({
      title: ' ',
      sections: [newSection(0, 0)],
      schedule: { opensAt: '', closesAt: '', cohortId: '', lateStartMin: '' },
    });
    expect(messages(empty)).toEqual([
      'Give the exam a name.',
      'tick at least one question.',
      'Choose when the exam opens and closes.',
      'Choose who sits the exam.',
    ]);
  });

  it('refuses a pool too small, and a draft carrying it', () => {
    const draft = random('10');
    const pools = { [poolKey(draft.sections[0]!)]: { size: 3, sampleMarks: [1] } };
    const [issue] = draftIssues(draft, pools, NOW);
    expect(issue).toMatchObject({ screen: 2, blocksDraft: true });
    expect(issue!.message).toContain('only 3 questions available');
  });

  it('asks for marks when a pool mixes them, and stops once they are set', () => {
    const draft = random('2');
    const pools = { [poolKey(draft.sections[0]!)]: { size: 9, sampleMarks: [1, 4] } };
    expect(messages(draft, pools)[0]).toContain('different marks');
    expect(totalMarks(draft, pools)).toBeNull();

    const fixed = { ...draft, marking: { ...DEFAULT_MARKING, marksEach: '2' } };
    expect(messages(fixed, pools)).toEqual([]);
    expect(totalMarks(fixed, pools)).toBe(4);
  });

  it('refuses a window that is backwards or already over', () => {
    const at = (opensAt: string, closesAt: string) =>
      messages(ready({ schedule: { opensAt, closesAt, cohortId: 'c1', lateStartMin: '' } }));
    expect(at('2027-01-02T12:00', '2027-01-02T09:00')[0]).toContain('after the opening time');
    expect(at('2026-12-01T09:00', '2026-12-01T12:00')[0]).toContain('already passed');
  });

  it('agrees with the engine about the combinations it refuses', () => {
    for (const change of [
      { showCorrect: true, release: 'immediate' as const },
      { showCorrect: true, showScore: false },
      { snapshots: true, identityCheck: false },
      { identityCheck: true, declineAlternative: '' },
      { identityCheck: true, retentionDays: '91' },
      { identityCheck: true, snapshots: true, snapshotMin: '31' },
    ]) {
      const settings = { ...DEFAULT_SETTINGS, ...change };
      expect(messages(ready({ settings })).length, JSON.stringify(change)).toBeGreaterThan(0);
      expect(validateSettings(toSettingsInput(settings) as never).ok, JSON.stringify(change)).toBe(false);
    }
  });
});

describe('a random section', () => {
  const random = (filter: { difficultyMin: string; difficultyMax: string }) =>
    messages(
      ready({
        sections: [
          {
            ...newSection(0, 0),
            mode: 'random',
            bankId: BANK,
            filter: { tags: '', type: '', ...filter },
          },
        ],
      }),
    );

  it('needs a difficulty from 1 to 5, the easiest first', () => {
    expect(random({ difficultyMin: '', difficultyMax: '' })).toEqual([]);
    expect(random({ difficultyMin: '1', difficultyMax: '5' })).toEqual([]);
    for (const text of ['0', '6', '2.5']) {
      expect(random({ difficultyMin: text, difficultyMax: '' })).toEqual([
        'difficulty must be a whole number from 1 to 5.',
      ]);
    }
    expect(random({ difficultyMin: '4', difficultyMax: '2' })).toEqual([
      'the easiest difficulty cannot be above the hardest.',
    ]);
  });
});

describe('naming a new section', () => {
  it('skips a letter that is still in use after a removal', () => {
    const left = [newSection(0, 0), newSection(2, 2)]; // A and C: B was removed.
    expect(nextSection(left)).toMatchObject({ uid: 3, title: 'Section D' });
    expect(nextSection([newSection(0, 0)])).toMatchObject({ uid: 1, title: 'Section B' });
  });
});
