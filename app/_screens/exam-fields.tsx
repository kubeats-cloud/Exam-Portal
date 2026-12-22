'use client';

import { CheckRow, FormField, FormGrid, Toggle } from '@/app/_components/kit';
import {
  type MarkingDraft,
  type PartialCreditChoice,
  type ScheduleDraft,
  type SettingsDraft,
} from './exam-draft';

/**
 * The exam's fields, in the groups both screens use: the creation flow, and the
 * draft settings and section editors on the exam page. Controlled, no state.
 */

type Change<T> = (patch: Partial<T>) => void;

export function SwitchRow({
  title,
  detail,
  on,
  onChange,
  testId,
}: {
  title: string;
  detail: string;
  on: boolean;
  onChange: (on: boolean) => void;
  testId?: string;
}) {
  return (
    <CheckRow>
      <div>
        <b>{title}</b>
        <p className="small">{detail}</p>
      </div>
      <Toggle on={on} label={title} data-testid={testId} onClick={() => onChange(!on)} />
    </CheckRow>
  );
}

function NumberField({
  id,
  label,
  hint,
  value,
  min,
  max,
  step = 1,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  hint?: string;
  value: string;
  min: number;
  max: number;
  step?: number | 'any';
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <FormField label={label} htmlFor={id} hint={hint}>
      <input
        id={id}
        data-testid={id}
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={value}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormField>
  );
}

export function DurationField({
  id,
  settings,
  onChange,
}: {
  id: string;
  settings: SettingsDraft;
  onChange: Change<SettingsDraft>;
}) {
  if (settings.timing === 'section') {
    return (
      <div className="field">
        Duration
        <span className="field-hint">Each section has its own time limit.</span>
      </div>
    );
  }
  return (
    <NumberField
      id={id}
      label="Duration (minutes)"
      min={1}
      max={1440}
      step="any"
      value={settings.durationMin}
      onChange={(durationMin) => onChange({ durationMin })}
    />
  );
}

export function MarksEachField({
  id,
  marking,
  onChange,
}: {
  id: string;
  marking: MarkingDraft;
  onChange: Change<MarkingDraft>;
}) {
  return (
    <NumberField
      id={id}
      label="Marks per question"
      hint="Leave blank to use each question's own marks."
      placeholder="Question's own"
      min={0}
      max={999}
      step="any"
      value={marking.marksEach}
      onChange={(marksEach) => onChange({ marksEach })}
    />
  );
}

export function NegativeMarkingFields({
  id,
  marking,
  onChange,
}: {
  id: string;
  marking: MarkingDraft;
  onChange: Change<MarkingDraft>;
}) {
  return (
    <>
      <SwitchRow
        title="Negative marking"
        detail="Take marks away for wrong answers. Unanswered questions lose nothing."
        on={marking.negative}
        testId={`${id}-negative`}
        onChange={(negative) => onChange({ negative })}
      />
      {marking.negative ? (
        <FormGrid>
          <NumberField
            id={`${id}-penalty`}
            label="Marks taken away per wrong answer"
            hint="Leave blank to use each question's own deduction."
            placeholder="Question's own"
            min={0}
            max={999}
            step="any"
            value={marking.penalty}
            onChange={(penalty) => onChange({ penalty })}
          />
        </FormGrid>
      ) : null}
    </>
  );
}

export function PartialCreditField({
  id,
  marking,
  onChange,
}: {
  id: string;
  marking: MarkingDraft;
  onChange: Change<MarkingDraft>;
}) {
  return (
    <FormField label="Partly correct answers" htmlFor={id}>
      <select
        id={id}
        value={marking.partialCredit}
        onChange={(event) => onChange({ partialCredit: event.target.value as PartialCreditChoice })}
      >
        <option value="none">No marks</option>
        <option value="partial">Part marks</option>
        <option value="partial_with_penalty">Part marks, less a penalty for wrong parts</option>
      </select>
    </FormField>
  );
}

export function ScheduleFields({
  id,
  schedule,
  cohorts,
  windowLocked = false,
  onChange,
}: {
  id: string;
  schedule: ScheduleDraft;
  cohorts: Array<{ id: string; name: string }>;
  /** The sitting exists already; only who sits it is still open. */
  windowLocked?: boolean;
  onChange: Change<ScheduleDraft>;
}) {
  return (
    <FormGrid>
      <FormField label="Opens" htmlFor={`${id}-opens`} hint="In your computer's time zone.">
        <input
          id={`${id}-opens`}
          data-testid={`${id}-opens`}
          type="datetime-local"
          disabled={windowLocked}
          value={schedule.opensAt}
          onChange={(event) => onChange({ opensAt: event.target.value })}
        />
      </FormField>
      <FormField label="Closes" htmlFor={`${id}-closes`}>
        <input
          id={`${id}-closes`}
          data-testid={`${id}-closes`}
          type="datetime-local"
          disabled={windowLocked}
          value={schedule.closesAt}
          onChange={(event) => onChange({ closesAt: event.target.value })}
        />
      </FormField>
      <FormField
        label="Who sits it"
        htmlFor={`${id}-cohort`}
        hint={cohorts.length === 0 ? 'No groups yet. Create one on the Cohorts page.' : undefined}
      >
        <select
          id={`${id}-cohort`}
          data-testid={`${id}-cohort`}
          value={schedule.cohortId}
          onChange={(event) => onChange({ cohortId: event.target.value })}
        >
          <option value="">Choose a group…</option>
          {cohorts.map((cohort) => (
            <option key={cohort.id} value={cohort.id}>
              {cohort.name}
            </option>
          ))}
        </select>
      </FormField>
    </FormGrid>
  );
}

export function TimingFields({
  id,
  settings,
  onChange,
  children,
}: {
  id: string;
  settings: SettingsDraft;
  onChange: Change<SettingsDraft>;
  /** Extra fields for the same grid. */
  children?: React.ReactNode;
}) {
  return (
    <>
      <FormGrid>
        <FormField label="Time limit" htmlFor={`${id}-timing`}>
          <select
            id={`${id}-timing`}
            data-testid={`${id}-timing`}
            value={settings.timing}
            onChange={(event) =>
              onChange({ timing: event.target.value as SettingsDraft['timing'] })
            }
          >
            <option value="exam">One time limit for the whole exam</option>
            <option value="section">A time limit for each section</option>
          </select>
        </FormField>
        <FormField label="Moving between questions" htmlFor={`${id}-navigation`}>
          <select
            id={`${id}-navigation`}
            data-testid={`${id}-navigation`}
            value={settings.navigation}
            onChange={(event) =>
              onChange({ navigation: event.target.value as SettingsDraft['navigation'] })
            }
          >
            <option value="free">Any question, any time</option>
            <option value="linear">Forward only, no going back</option>
            <option value="sectional">One section at a time</option>
          </select>
        </FormField>
        {children}
      </FormGrid>
      <SwitchRow
        title="Shuffle questions"
        detail="Each candidate sees the questions in a different order."
        on={settings.shuffleQuestions}
        onChange={(shuffleQuestions) => onChange({ shuffleQuestions })}
      />
      <SwitchRow
        title="Shuffle answer options"
        detail="For choice questions only."
        on={settings.shuffleOptions}
        onChange={(shuffleOptions) => onChange({ shuffleOptions })}
      />
    </>
  );
}

export function SecurityFields({
  id,
  settings,
  onChange,
}: {
  id: string;
  settings: SettingsDraft;
  onChange: Change<SettingsDraft>;
}) {
  return (
    <>
      <SwitchRow
        title="Warn candidates who leave the exam"
        detail="Too many warnings stops and submits their exam. An invigilator can reopen it."
        on={settings.monitored}
        testId={`${id}-monitored`}
        onChange={(monitored) => onChange({ monitored })}
      />
      {settings.monitored ? (
        <>
          <FormGrid>
            <NumberField
              id={`${id}-warnings`}
              label="Warnings before the exam is stopped"
              min={1}
              max={50}
              value={settings.maxWarnings}
              onChange={(maxWarnings) => onChange({ maxWarnings })}
            />
          </FormGrid>
          <SwitchRow
            title="Full screen"
            detail="Leaving full screen counts as a warning."
            on={settings.fullscreen}
            onChange={(fullscreen) => onChange({ fullscreen })}
          />
        </>
      ) : null}
      <SwitchRow
        title="Identity check"
        detail="Candidates photograph their ID card and themselves before starting, with consent."
        on={settings.identityCheck}
        testId={`${id}-identity`}
        onChange={(identityCheck) =>
          // Photographs during the exam rely on the consent this step asks for.
          onChange(identityCheck ? { identityCheck } : { identityCheck, snapshots: false })
        }
      />
      <SwitchRow
        title="Photographs during the exam"
        detail="An occasional photograph, never video. Turns on the identity check."
        on={settings.snapshots}
        onChange={(snapshots) =>
          onChange(snapshots ? { snapshots, identityCheck: true } : { snapshots })
        }
      />
      {settings.identityCheck || settings.snapshots ? (
        <>
          <FormGrid>
            {settings.snapshots ? (
              <NumberField
                id={`${id}-interval`}
                label="Minutes between photographs"
                min={1}
                max={30}
                step="any"
                value={settings.snapshotMin}
                onChange={(snapshotMin) => onChange({ snapshotMin })}
              />
            ) : null}
            <NumberField
              id={`${id}-retention`}
              label="Delete photographs after (days)"
              min={1}
              max={90}
              value={settings.retentionDays}
              onChange={(retentionDays) => onChange({ retentionDays })}
            />
          </FormGrid>
          <FormField
            label="If a candidate declines photographs, they should"
            htmlFor={`${id}-decline`}
            hint="Required. Candidates see this."
          >
            <textarea
              id={`${id}-decline`}
              maxLength={1000}
              value={settings.declineAlternative}
              onChange={(event) => onChange({ declineAlternative: event.target.value })}
            />
          </FormField>
        </>
      ) : null}
      <SwitchRow
        title="Require Safe Exam Browser"
        detail="Only lab computers with your centre's keys can open the exam. Does not replace an invigilator in the room."
        on={settings.requireSeb}
        testId="w-require-seb"
        onChange={(requireSeb) => onChange({ requireSeb })}
      />
    </>
  );
}

export function ResultFields({
  id,
  settings,
  onChange,
}: {
  id: string;
  settings: SettingsDraft;
  onChange: Change<SettingsDraft>;
}) {
  return (
    <>
      <FormGrid>
        <FormField label="Release results" htmlFor={`${id}-release`}>
          <select
            id={`${id}-release`}
            value={settings.release}
            onChange={(event) =>
              onChange({ release: event.target.value as SettingsDraft['release'] })
            }
          >
            <option value="after_close">When the exam closes</option>
            <option value="immediate">As soon as a candidate submits</option>
            <option value="manual">When staff release them</option>
          </select>
        </FormField>
      </FormGrid>
      <SwitchRow
        title="Show the score"
        detail="If off, candidates only see that they submitted."
        on={settings.showScore}
        onChange={(showScore) => onChange({ showScore })}
      />
      <SwitchRow
        title="Show marks for each section"
        detail="Beside the total."
        on={settings.showBreakdown}
        onChange={(showBreakdown) => onChange({ showBreakdown })}
      />
      <SwitchRow
        title="Let candidates review the correct answers"
        detail="Only after results are released and every sitting has closed."
        on={settings.showCorrect}
        onChange={(showCorrect) => onChange({ showCorrect })}
      />
    </>
  );
}
