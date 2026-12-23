'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  ButtonLink,
  Divider,
  FactRow,
  FormField,
  FormGrid,
  InfoNote,
  Stack,
  StatusBadge,
  StepLayout,
  WizardProgress,
  WizardRail,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';
import {
  advancedChanges,
  DEFAULT_MARKING,
  DEFAULT_SETTINGS,
  draftIssues,
  newSection,
  nextSection,
  questionCount,
  releaseWords,
  scheduleIssues,
  shortWindowWarning,
  totalMarks,
  type DraftIssue,
  type ExamDraft,
  type SectionDraft,
} from './exam-draft';
import {
  NOTHING_SAVED,
  publishAndSchedule,
  saveDraft,
  scheduleExam,
  SaveError,
  type SaveProgress,
} from './exam-save';
import {
  DurationField,
  MarksEachField,
  NegativeMarkingFields,
  PartialCreditField,
  ResultFields,
  ScheduleFields,
  SecurityFields,
  TimingFields,
} from './exam-fields';
import { plural } from '@/app/_components/result-format';
import { PoolFilters, QuestionSource, useQuestionData, type BankOption } from './question-source';

/**
 * Create examination, in four screens: Name, Questions, Basics, Review.
 *
 * Everything most examiners never touch is in ONE collapsed "Advanced options"
 * on Basics, off by default, and anything changed there is listed again on the
 * review so it cannot be switched on and forgotten.
 *
 * It decides nothing. `draftIssues()` says early and plainly what the server
 * would refuse later; Zod, `lib/engine` and the database still judge the lot.
 *
 * Publishing freezes the version, so it sits behind a confirmation, and the
 * three stages (save, publish, schedule) are resumable: see `exam-save.ts`.
 */

/** `EDITOR_BASE` in `console.ts`, which is server-only: the exam's own page lives here. */
const EXAM_PAGE = '/examiner/exams';

const STEPS = ['Name', 'Questions', 'Basics', 'Review and publish'];

const EMPTY: ExamDraft = {
  title: '',
  description: '',
  sections: [newSection(0, 0)],
  marking: DEFAULT_MARKING,
  settings: DEFAULT_SETTINGS,
  schedule: { opensAt: '', closesAt: '', cohortId: '', lateStartMin: '' },
};

export function ExamWizard({
  banks,
  cohorts,
  basePath,
}: {
  banks: BankOption[];
  cohorts: Array<{ id: string; name: string }>;
  /** The console this was opened from, so its links stay in it. */
  basePath: string;
}) {
  const router = useRouter();
  const data = useQuestionData();
  const [draft, setDraft] = useState<ExamDraft>(EMPTY);
  const [step, setStep] = useState(1);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  /** When the review was opened; "has this time passed?" is asked against it. */
  const [reviewedAt, setReviewedAt] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [progress, setProgress] = useState<SaveProgress>(NOTHING_SAVED);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const patch = (change: Partial<ExamDraft>) => setDraft((now) => ({ ...now, ...change }));
  const patchSettings = (change: Partial<ExamDraft['settings']>) =>
    setDraft((now) => ({ ...now, settings: { ...now.settings, ...change } }));
  const patchMarking = (change: Partial<ExamDraft['marking']>) =>
    setDraft((now) => ({ ...now, marking: { ...now.marking, ...change } }));
  const patchSchedule = (change: Partial<ExamDraft['schedule']>) =>
    setDraft((now) => ({ ...now, schedule: { ...now.schedule, ...change } }));
  const patchSection = (uid: number, change: Partial<SectionDraft>) =>
    setDraft((now) => ({
      ...now,
      sections: now.sections.map((section) =>
        section.uid === uid ? { ...section, ...change } : section,
      ),
    }));

  const issues = draftIssues(draft, data.pools, reviewedAt);
  const count = draft.sections.reduce((sum, section) => sum + questionCount(section), 0);
  const total = totalMarks(draft, data.pools);
  const marksText = total === null ? 'marks counted when you publish' : plural(total, 'mark');
  const cohortName = cohorts.find((cohort) => cohort.id === draft.schedule.cohortId)?.name;

  function goTo(next: number) {
    setError(null);
    if (next === 4) {
      setReviewedAt(currentTime());
      // A size may have been left uncounted, or have changed since.
      for (const section of draft.sections) {
        if (section.mode === 'random') void data.loadPool(section);
      }
    }
    setStep(next);
    // Basics can be long; the next screen starts at its top.
    window.scrollTo(0, 0);
  }

  function fix(issue: DraftIssue) {
    if (issue.advanced) setAdvancedOpen(true);
    goTo(issue.screen);
  }

  /** Runs one stage, keeping whatever it managed to do even when it fails. */
  async function run(work: (at: SaveProgress) => Promise<void>): Promise<SaveProgress | null> {
    const at = { ...progress };
    setError(null);
    setBusy('Working…');
    try {
      await work(at);
      return at;
    } catch (cause) {
      setError(cause instanceof SaveError ? cause.message : 'Something went wrong. Try again.');
      return null;
    } finally {
      setProgress(at);
      setBusy(null);
    }
  }

  async function onSaveDraft() {
    const blocked = issues.find((issue) => issue.blocksDraft);
    if (blocked) {
      fix(blocked);
      setError(blocked.message);
      return;
    }
    const at = await run((state) => saveDraft(draft, state, setBusy));
    if (at) router.push(`${EXAM_PAGE}/${at.examId}`);
  }

  async function onPublish() {
    setConfirming(false);
    if (await run((state) => publishAndSchedule(draft, state, setBusy))) setDone(true);
  }

  async function onRetrySchedule() {
    const problem = scheduleIssues(draft.schedule, currentTime())[0];
    if (problem && progress.scheduleId === null) {
      setError(problem.message);
      return;
    }
    if (await run((state) => scheduleExam(draft.schedule, state, setBusy))) setDone(true);
  }

  const alert = error ? (
    <p className="alert" role="alert" data-testid="wizard-error">
      {error}
    </p>
  ) : null;
  const status = busy ? (
    <p className="small spaced" role="status">
      {busy}
    </p>
  ) : null;
  const facts = (
    <>
      <FactRow label="Exam">{draft.title}</FactRow>
      <FactRow label="Opens">{showLocal(draft.schedule.opensAt)}</FactRow>
      <FactRow label="Closes">{showLocal(draft.schedule.closesAt)}</FactRow>
      <FactRow label="Who sits it">{cohortName ?? 'Not chosen'}</FactRow>
    </>
  );

  if (done) {
    return (
      <section className="panel" data-testid="wizard-done">
        <h2>Published and scheduled</h2>
        <p>Candidates can see the exam now and start it when it opens.</p>
        {facts}
        <div className="btn-row spaced">
          <ButtonLink href={`${basePath}/schedules`}>View schedules</ButtonLink>
          <ButtonLink href={`${EXAM_PAGE}/${progress.examId}`} variant="secondary">
            Open the exam
          </ButtonLink>
        </div>
      </section>
    );
  }

  /*
    Published but not scheduled. The paper is frozen, so going back to the
    earlier screens would offer edits that can no longer happen.
  */
  if (progress.published) {
    return (
      <section className="panel" data-testid="wizard-unscheduled">
        <h2>Published, but not scheduled yet</h2>
        {alert}
        <p>
          {progress.scheduleId === null
            ? 'The exam is saved and published. Check the dates and schedule it again.'
            : 'The dates are set, but nobody has been added yet. Choose who sits it and try again.'}
        </p>
        <ScheduleFields
          id="w"
          schedule={draft.schedule}
          cohorts={cohorts}
          windowLocked={progress.scheduleId !== null}
          onChange={patchSchedule}
        />
        {status}
        <div className="btn-row spaced">
          <button
            className="btn primary"
            type="button"
            disabled={busy !== null || draft.schedule.cohortId === ''}
            data-testid="wizard-retry-schedule"
            onClick={() => void onRetrySchedule()}
          >
            Schedule it
          </button>
          <ButtonLink href={`${basePath}/schedules`} variant="secondary">
            Do it later
          </ButtonLink>
        </div>
      </section>
    );
  }

  const [first, ...others] = draft.sections as [SectionDraft, ...SectionDraft[]];
  const warning = shortWindowWarning(draft);
  const changes = advancedChanges(draft);

  return (
    <StepLayout>
      <WizardRail steps={STEPS} current={step} onSelect={goTo} />

      <div className="panel">
        <WizardProgress
          current={step}
          total={STEPS.length}
          aside={<StatusBadge>{progress.versionId ? 'Draft saved' : 'Not saved yet'}</StatusBadge>}
        />
        {alert}

        <div className="spaced">
          {step === 1 ? (
            <>
              <h2>Name your exam</h2>
              <p>Candidates see both of these.</p>
              <FormGrid>
                <FormField
                  label="Exam name"
                  htmlFor="w-title"
                  hint={progress.examId ? 'The name is fixed once the draft is saved.' : undefined}
                >
                  <input
                    id="w-title"
                    type="text"
                    required
                    maxLength={300}
                    disabled={progress.examId !== null}
                    value={draft.title}
                    placeholder="e.g. Computer Networks — End semester"
                    onChange={(event) => patch({ title: event.target.value })}
                  />
                </FormField>
                <FormField label="Course code or description (optional)" htmlFor="w-description">
                  <input
                    id="w-description"
                    type="text"
                    maxLength={2000}
                    disabled={progress.examId !== null}
                    value={draft.description}
                    placeholder="CSE-305 · Semester V"
                    onChange={(event) => patch({ description: event.target.value })}
                  />
                </FormField>
              </FormGrid>
            </>
          ) : null}

          {step === 2 ? (
            <>
              <h2>Choose the questions</h2>
              {banks.length === 0 ? (
                <InfoNote tone="warn">
                  You need a question bank with questions in it first. Create one on the Question
                  bank page.
                </InfoNote>
              ) : (
                <QuestionSource
                  id="q"
                  section={first}
                  banks={banks}
                  data={data}
                  onChange={(change) => patchSection(first.uid, change)}
                />
              )}
              <p className="spaced" data-testid="wizard-total">
                <b>
                  {count} {count === 1 ? 'question' : 'questions'}
                </b>
                {count > 0 ? ` · ${marksText}` : ''}
                {others.length > 0 ? `, across ${draft.sections.length} sections` : ''}
              </p>
            </>
          ) : null}

          {step === 3 ? (
            <>
              <h2>Set the basics</h2>
              <FormGrid>
                <DurationField
                  id="w-duration"
                  settings={draft.settings}
                  onChange={patchSettings}
                />
                <MarksEachField id="w-marks" marking={draft.marking} onChange={patchMarking} />
              </FormGrid>
              <NegativeMarkingFields id="w" marking={draft.marking} onChange={patchMarking} />
              <h3 className="spaced">When and who</h3>
              <ScheduleFields
                id="w"
                schedule={draft.schedule}
                cohorts={cohorts}
                onChange={patchSchedule}
              />

              <details
                className="advanced"
                data-testid="advanced-options"
                open={advancedOpen}
                onToggle={(event) => setAdvancedOpen(event.currentTarget.open)}
              >
                <summary>
                  Advanced options
                  <small>
                    {changes.length === 0 ? 'Most exams do not need these' : `${changes.length} changed`}
                  </small>
                </summary>

                <h3>Time and order</h3>
                <TimingFields id="w" settings={draft.settings} onChange={patchSettings}>
                  <FormField
                    label="Latest start (minutes after opening)"
                    htmlFor="w-late"
                    hint="Leave blank to allow a start until it closes."
                  >
                    <input
                      id="w-late"
                      type="number"
                      min={0}
                      max={1440}
                      value={draft.schedule.lateStartMin}
                      onChange={(event) => patchSchedule({ lateStartMin: event.target.value })}
                    />
                  </FormField>
                </TimingFields>

                <h3>Sections and marking</h3>
                <FormGrid>
                  <PartialCreditField
                    id="w-partial"
                    marking={draft.marking}
                    onChange={patchMarking}
                  />
                </FormGrid>
                <Stack>
                  {draft.sections.map((section, index) => (
                    <SectionPanel
                      key={section.uid}
                      section={section}
                      index={index}
                      alone={others.length === 0}
                      timed={draft.settings.timing === 'section'}
                      banks={banks}
                      data={data}
                      onChange={(change) => patchSection(section.uid, change)}
                      onRemove={() =>
                        patch({ sections: draft.sections.filter((x) => x.uid !== section.uid) })
                      }
                    />
                  ))}
                  <div>
                    <button
                      className="btn outline"
                      type="button"
                      data-testid="add-section"
                      onClick={() =>
                        patch({
                          sections: [
                            ...draft.sections,
                            nextSection(draft.sections),
                          ],
                        })
                      }
                    >
                      <Icon name="plus" size={17} />
                      Add another section
                    </button>
                  </div>
                </Stack>

                <h3>Exam security</h3>
                <SecurityFields id="w" settings={draft.settings} onChange={patchSettings} />

                <h3>Results</h3>
                <ResultFields id="w" settings={draft.settings} onChange={patchSettings} />
              </details>
            </>
          ) : null}

          {step === 4 ? (
            <>
              <h2>Review and publish</h2>
              {issues.length > 0 ? (
                <div className="notice warn" data-testid="wizard-issues">
                  <Icon name="alert" />
                  <div>
                    <b>Before you can publish</b>
                    <ul className="plain-list">
                      {issues.map((issue) => (
                        <li key={issue.message}>
                          {issue.message}{' '}
                          <button className="link-button" type="button" onClick={() => fix(issue)}>
                            Fix
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : null}
              {warning ? <InfoNote tone="warn">{warning}</InfoNote> : null}

              {facts}
              <FactRow label="Questions">
                {count} · {marksText}
              </FactRow>
              <FactRow label="Duration">
                {draft.settings.timing === 'exam'
                  ? draft.settings.durationMin.trim() === ''
                    ? '— minutes'
                    : plural(Number(draft.settings.durationMin), 'minute')
                  : 'Set for each section'}
              </FactRow>
              <FactRow label="Negative marking">
                {!draft.marking.negative
                  ? 'Off'
                  : draft.marking.penalty.trim() === ''
                    ? "On, each question's own deduction"
                    : `On, −${draft.marking.penalty} for each wrong answer`}
              </FactRow>
              <FactRow label="Results">{releaseWords(draft.settings.release)}</FactRow>
              <FactRow label="Advanced options">
                {changes.length === 0 ? 'None changed' : `${changes.length} changed`}
              </FactRow>
              {changes.length > 0 ? (
                <ul className="plain-list" data-testid="advanced-changes">
                  {changes.map((change) => (
                    <li key={change}>{change}</li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}
        </div>

        {status}
        <Divider />
        <div className="row between wrap">
          <button
            className="btn outline"
            type="button"
            disabled={step === 1 || busy !== null}
            onClick={() => goTo(step - 1)}
          >
            Back
          </button>
          <div className="btn-row">
            <button
              className="btn outline"
              type="button"
              disabled={busy !== null || draft.title.trim() === ''}
              data-testid="wizard-create"
              onClick={() => void onSaveDraft()}
            >
              Save as draft
            </button>
            {step === 4 ? (
              <button
                className="btn primary"
                type="button"
                disabled={busy !== null || issues.length > 0}
                aria-busy={busy !== null}
                data-testid="wizard-publish"
                onClick={() => setConfirming(true)}
              >
                <Icon name="check" size={17} />
                Publish &amp; schedule
              </button>
            ) : (
              <button
                className="btn primary"
                type="button"
                disabled={busy !== null || (step === 1 && draft.title.trim() === '')}
                data-testid="wizard-next"
                onClick={() => goTo(step + 1)}
              >
                Continue
              </button>
            )}
          </div>
        </div>
        {step === 4 ? (
          <p className="small">
            A draft keeps the questions and settings. You choose the dates and group again when you
            schedule it.
          </p>
        ) : null}
      </div>

      <Modal
        title="Publish and schedule this exam?"
        open={confirming}
        onClose={() => setConfirming(false)}
        footer={
          <>
            <button className="btn outline" type="button" onClick={() => setConfirming(false)}>
              Not yet
            </button>
            <button
              className="btn primary"
              type="button"
              data-testid="wizard-publish-confirm"
              onClick={() => void onPublish()}
            >
              Publish &amp; schedule
            </button>
          </>
        }
      >
        <p>
          <b>This cannot be undone.</b> After publishing, the questions, marks and settings can no
          longer be changed. You can still move or cancel the dates.
        </p>
        {facts}
        <FactRow label="Questions">
          {count} · {marksText}
        </FactRow>
      </Modal>
    </StepLayout>
  );
}

/** One section under Advanced. The first one's questions are on screen 2. */
function SectionPanel({
  section,
  index,
  alone,
  timed,
  banks,
  data,
  onChange,
  onRemove,
}: {
  section: SectionDraft;
  index: number;
  alone: boolean;
  timed: boolean;
  banks: BankOption[];
  data: ReturnType<typeof useQuestionData>;
  onChange: (patch: Partial<SectionDraft>) => void;
  onRemove: () => void;
}) {
  const id = `s${index + 1}`;
  const filters = section.mode === 'random' && section.bankId !== '';

  return (
    <div className="panel">
      <FormGrid>
        <FormField
          label={alone ? 'Section name' : `Section ${index + 1} name`}
          htmlFor={`${id}-title`}
          hint={index === 0 ? 'Holds the questions you chose on the Questions screen.' : undefined}
        >
          <input
            id={`${id}-title`}
            type="text"
            maxLength={200}
            value={section.title}
            onChange={(event) => onChange({ title: event.target.value })}
          />
        </FormField>
        {timed ? (
          <FormField label="Time limit (minutes)" htmlFor={`${id}-minutes`}>
            <input
              id={`${id}-minutes`}
              data-testid={`${id}-minutes`}
              type="number"
              min={1}
              max={1440}
              value={section.durationMin}
              onChange={(event) => onChange({ durationMin: event.target.value })}
            />
          </FormField>
        ) : null}
      </FormGrid>
      {index > 0 ? (
        <QuestionSource id={id} section={section} banks={banks} data={data} onChange={onChange} />
      ) : null}
      {filters ? (
        <PoolFilters
          id={id}
          section={section}
          data={data}
          onChange={onChange}
          showError={index === 0}
        />
      ) : null}
      {index > 0 ? (
        <button className="btn ghost" type="button" onClick={onRemove}>
          <Icon name="trash" size={17} />
          Remove section
        </button>
      ) : null}
    </div>
  );
}

/** Read only in event handlers, never while rendering. */
function currentTime(): number {
  return Date.now();
}

function showLocal(value: string): string {
  if (value === '') return 'Not chosen';
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(value),
  );
}
