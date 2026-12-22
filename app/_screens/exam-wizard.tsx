'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  CheckRow,
  Divider,
  FactRow,
  FormField,
  FormGrid,
  InfoNote,
  Stack,
  StatusBadge,
  StepLayout,
  Toggle,
  WizardProgress,
  WizardRail,
  LearnMore,
} from '@/app/_components/kit';
import { Icon, type IconProps } from '@/app/_components/icons';

/**
 * Create examination — the prototype's eight-step `builder()`.
 *
 * The reference's rail, its step names, its progress bar and its
 * Previous/Continue footer, driving the real creation path:
 *
 *   POST /api/v1/exams                      the exam and its draft version
 *   POST /api/v1/exam-versions/:id/sections one per section
 *   POST /api/v1/sections/:id/rules         a seeded draw from a bank
 *
 * then it hands over to the section builder, which is where a draft is
 * validated and published.
 *
 * ## Where the reference's steps and this portal's model differ, and why
 *
 * Six of the eight steps write settings this portal really has. Two do not, and
 * they say so rather than collecting something that would be discarded:
 *
 *  * **Schedule & eligibility.** A sitting can only be scheduled against a
 *    PUBLISHED version — a database trigger enforces it, because the paper must
 *    not change under an assigned candidate. The step therefore picks the
 *    cohort and carries it to the Schedules screen, where the sitting is made
 *    once the paper is published. It does not pretend to create one here.
 *
 *  * **Answer upload settings.** Which capture methods an answer offers — file
 *    picker, in-browser camera, phone hand-off — is a property of the QUESTION
 *    TYPE, not of the examination: a `photo_upload` question offers all three
 *    wherever it appears. The step explains that and states the deployment's
 *    size and page limits rather than offering switches that govern nothing.
 *
 * This is the Pass 14 rule applied to a flow instead of a rail: when the
 * reference shows something the application does not have, build the thing it
 * does have and say what happened to the rest.
 *
 * It decides nothing. Every value here is validated again by Zod at the route,
 * by `lib/engine` at publish, and by the database's own constraints.
 */

const STEPS = [
  'Basic information',
  'Question paper',
  'Marking scheme',
  'Schedule & eligibility',
  'Proctoring settings',
  'Answer upload settings',
  'Results & release',
  'Review & publish',
];

/*
  Declared once, at module level. Written inline (`icon={(p) => …}`) each of
  these was a NEW component type on every keystroke, so React unmounted and
  rebuilt it, the same mistake that costs an input its focus.
*/
const ShieldIcon = (props: IconProps) => <Icon {...props} name="shield" />;
const UploadIcon = (props: IconProps) => <Icon {...props} name="upload" />;

interface SectionDraft {
  /** Stable identity for the list key; never sent to the server. */
  uid: number;
  title: string;
  bankId: string;
  drawCount: number;
}

export function ExamWizard({
  banks,
  cohorts,
  basePath,
}: {
  banks: { id: string; name: string }[];
  cohorts: { id: string; name: string }[];
  /** The console this wizard was opened from, so its links stay in it. */
  basePath: string;
}) {
  const router = useRouter();
  const [step, setStep] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  /* 1 — basic information */
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');

  /* 2 — question paper */
  const [sections, setSections] = useState<SectionDraft[]>([
    { uid: 0, title: 'Section A', bankId: banks[0]?.id ?? '', drawCount: 10 },
  ]);

  /* 3 — marking scheme and navigation */
  const [timingMode, setTimingMode] = useState<'exam' | 'section'>('exam');
  const [durationMin, setDurationMin] = useState(90);
  const [navigation, setNavigation] = useState<'free' | 'linear' | 'sectional'>('free');
  const [shuffleQuestions, setShuffleQuestions] = useState(true);
  const [shuffleOptions, setShuffleOptions] = useState(true);

  /* 4 — eligibility */
  const [cohortId, setCohortId] = useState(cohorts[0]?.id ?? '');

  /* 5 — proctoring */
  const [integrityTier, setIntegrityTier] = useState<'T0' | 'T1'>('T0');
  const [maxWarnings, setMaxWarnings] = useState(3);
  const [fullscreenRequired, setFullscreenRequired] = useState(true);
  const [identityCheck, setIdentityCheck] = useState(false);
  const [liveSnapshots, setLiveSnapshots] = useState(false);
  const [snapshotMinutes, setSnapshotMinutes] = useState(5);
  const [retentionDays, setRetentionDays] = useState(30);
  const [declineAlternative, setDeclineAlternative] = useState(
    'Report to the examination hall and complete the check with an invigilator in person.',
  );
  /* 5 — Safe Exam Browser. Policy only; the keys live on the exam's own page. */
  const [requireSeb, setRequireSeb] = useState(false);

  /* 7 — results and release */
  const [releasePolicy, setReleasePolicy] = useState<'immediate' | 'after_close' | 'manual'>(
    'after_close',
  );
  const [showScore, setShowScore] = useState(true);
  const [showCorrectAnswers, setShowCorrectAnswers] = useState(false);
  const [showSectionBreakdown, setShowSectionBreakdown] = useState(true);

  const totalQuestions = sections.reduce((sum, section) => sum + section.drawCount, 0);

  function patchSection(index: number, patch: Partial<SectionDraft>) {
    setSections((current) =>
      current.map((section, at) => (at === index ? { ...section, ...patch } : section)),
    );
  }

  async function create() {
    setBusy(true);
    setError(null);
    setProgress('Creating the examination…');

    try {
      const response = await fetch('/api/v1/exams', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title,
          description,
          settings: {
            timing: {
              totalDurationSec: timingMode === 'exam' ? durationMin * 60 : null,
              mode: timingMode,
              graceSec: 60,
            },
            navigation: {
              mode: navigation,
              /* A linear paper is defined by not being able to go back. */
              allowBackward: navigation !== 'linear',
              allowSectionReentry: false,
            },
            feedback: {
              releasePolicy,
              showScore,
              showCorrectAnswers,
              showSectionBreakdown,
            },
            shuffle: { questions: shuffleQuestions, options: shuffleOptions },
            integrityTier,
            integrity: {
              fullscreen_required: fullscreenRequired,
              max_warnings: maxWarnings,
              on_exceed: 'suspend_and_submit',
            },
            ...(requireSeb
              ? {
                  seb: {
                    require_seb: true,
                    /*
                      Both key kinds accepted. A centre that has only a Browser
                      Exam Key still gets in; the gate recomputes whichever hash
                      the request carries. `allow_js_api` is the WKWebView
                      substitute SEB on macOS uses instead of the header.
                    */
                    accept_keys: ['config_key', 'browser_exam_key'],
                    allow_js_api: true,
                  },
                }
              : {}),
            ...(identityCheck || liveSnapshots
              ? {
                  proctoring: {
                    identity_check: identityCheck,
                    require_id_card: identityCheck,
                    require_face: identityCheck,
                    live_snapshots: liveSnapshots,
                    snapshot_interval_sec: Math.max(60, snapshotMinutes * 60),
                    retention_days: retentionDays,
                    decline_alternative: declineAlternative,
                  },
                }
              : {}),
          },
        }),
      });

      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(readError(payload, 'Could not create the examination'));
        return;
      }

      const examId = (payload as { examId?: string }).examId;
      const versionId = (payload as { examVersionId?: string }).examVersionId;

      /*
        The sections, one request each. Deliberately sequential: each needs the
        previous one's ordinal to be settled, and a paper with four sections is
        four round trips at authoring time, not on a candidate's path.
      */
      if (versionId) {
        for (const [index, section] of sections.entries()) {
          setProgress(`Adding ${section.title}…`);
          const made = await fetch(`/api/v1/exam-versions/${versionId}/sections`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: section.title, ord: index + 1 }),
          });
          const sectionPayload: unknown = await made.json().catch(() => ({}));
          if (!made.ok) {
            setError(readError(sectionPayload, `Could not add ${section.title}`));
            return;
          }

          const sectionId = (sectionPayload as { sectionId?: string }).sectionId;
          if (sectionId && section.bankId && section.drawCount > 0) {
            await fetch(`/api/v1/sections/${sectionId}/rules`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                kind: 'draw',
                ord: 1,
                drawCount: section.drawCount,
                poolFilter: { bankId: section.bankId },
              }),
            });
          }
        }
      }

      if (examId) {
        router.push(`/examiner/exams/${examId}${cohortId ? `?cohort=${cohortId}` : ''}`);
        return;
      }
      router.push(`${basePath}/exams`);
    } catch {
      setError('Network error. Nothing was created.');
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  const canContinue = step !== 1 || title.trim().length > 0;

  return (
    <StepLayout>
      <WizardRail steps={STEPS} current={step} onSelect={(next) => setStep(next)} />

      <div className="panel">
        <WizardProgress
          current={step}
          total={STEPS.length}
          aside={<StatusBadge>Draft</StatusBadge>}
        />

        {error ? (
          <p className="alert" role="alert">
            {error}
          </p>
        ) : null}

        <div className="spaced">
          {step === 1 ? (
            <>
              <h2>Basic information</h2>
              <p>Give your exam a name and a short description.</p>
              <FormGrid>
                <FormField label="Examination name" htmlFor="w-title">
                  <input
                    id="w-title"
                    type="text"
                    required
                    maxLength={300}
                    value={title}
                    placeholder="e.g. Computer Networks — End semester"
                    onChange={(event) => setTitle(event.target.value)}
                  />
                </FormField>
                <FormField
                  label="Course code and description"
                  htmlFor="w-description"
                  hint="Start with the course code. Candidates see it."
                >
                  <input
                    id="w-description"
                    type="text"
                    maxLength={2000}
                    value={description}
                    placeholder="CSE-305 · Semester V · B.Tech CSE"
                    onChange={(event) => setDescription(event.target.value)}
                  />
                </FormField>
              </FormGrid>
            </>
          ) : null}

          {step === 2 ? (
            <>
              <h2>Question paper</h2>
              <p>
                Choose where questions come from. Each candidate gets their own random selection.
              </p>

              {banks.length === 0 ? (
                <InfoNote tone="warn">
                  You need a question bank with questions in it first.
                </InfoNote>
              ) : (
                <Stack>
                  {sections.map((section, index) => (
                    <div className="panel" key={section.uid}>
                      <FormGrid>
                        <FormField label="Section title" htmlFor={`w-section-${index}`}>
                          <input
                            id={`w-section-${index}`}
                            type="text"
                            maxLength={200}
                            value={section.title}
                            onChange={(event) =>
                              patchSection(index, { title: event.target.value })
                            }
                          />
                        </FormField>
                        <FormField label="Draw from" htmlFor={`w-bank-${index}`}>
                          <select
                            id={`w-bank-${index}`}
                            value={section.bankId}
                            onChange={(event) =>
                              patchSection(index, { bankId: event.target.value })
                            }
                          >
                            {banks.map((bank) => (
                              <option key={bank.id} value={bank.id}>
                                {bank.name}
                              </option>
                            ))}
                          </select>
                        </FormField>
                        <FormField label="Questions to draw" htmlFor={`w-draw-${index}`}>
                          <input
                            id={`w-draw-${index}`}
                            type="number"
                            min={1}
                            max={200}
                            value={section.drawCount}
                            onChange={(event) =>
                              patchSection(index, { drawCount: Number(event.target.value) })
                            }
                          />
                        </FormField>
                      </FormGrid>
                      {sections.length > 1 ? (
                        <div className="spaced">
                          <button
                            className="btn ghost"
                            type="button"
                            onClick={() =>
                              setSections((current) => current.filter((_, at) => at !== index))
                            }
                          >
                            <Icon name="trash" size={17} />
                            Remove section
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}

                  <div>
                    <button
                      className="btn outline"
                      type="button"
                      onClick={() =>
                        setSections((current) => [
                          ...current,
                          {
                            uid: Math.max(-1, ...current.map((entry) => entry.uid)) + 1,
                            title: `Section ${String.fromCharCode(65 + current.length)}`,
                            bankId: banks[0]?.id ?? '',
                            drawCount: 10,
                          },
                        ])
                      }
                    >
                      <Icon name="plus" size={17} />
                      Add section
                    </button>
                  </div>

                  <InfoNote>
                    You can pick specific questions and adjust marks on the next screen, after
                    creating the exam.
                  </InfoNote>
                </Stack>
              )}
            </>
          ) : null}

          {step === 3 ? (
            <>
              <h2>Marking scheme and navigation</h2>
              <p>Set the time limit and how candidates move between questions.</p>
              <FormGrid>
                <FormField label="Timing" htmlFor="w-timing">
                  <select
                    id="w-timing"
                    value={timingMode}
                    onChange={(event) =>
                      setTimingMode(event.target.value as 'exam' | 'section')
                    }
                  >
                    <option value="exam">One clock for the whole examination</option>
                    <option value="section">A clock per section</option>
                  </select>
                </FormField>
                {timingMode === 'exam' ? (
                  <FormField label="Duration (minutes)" htmlFor="w-duration">
                    <input
                      id="w-duration"
                      type="number"
                      min={1}
                      max={1440}
                      value={durationMin}
                      onChange={(event) => setDurationMin(Number(event.target.value))}
                    />
                  </FormField>
                ) : null}
                <FormField label="Navigation" htmlFor="w-navigation">
                  <select
                    id="w-navigation"
                    value={navigation}
                    onChange={(event) =>
                      setNavigation(event.target.value as 'free' | 'linear' | 'sectional')
                    }
                  >
                    <option value="free">Free — any question, any time</option>
                    <option value="linear">Linear — forward only</option>
                    <option value="sectional">Sectional — one section at a time</option>
                  </select>
                </FormField>
              </FormGrid>

              <CheckRow>
                <div>
                  <b>Shuffle question order per candidate</b>
                  <p className="small">Each candidate sees the questions in a different order.</p>
                </div>
                <Toggle
                  on={shuffleQuestions}
                  label="Shuffle question order"
                  onClick={() => setShuffleQuestions((on) => !on)}
                />
              </CheckRow>
              <CheckRow>
                <div>
                  <b>Shuffle option order per candidate</b>
                  <p className="small">Applies to choice questions only.</p>
                </div>
                <Toggle
                  on={shuffleOptions}
                  label="Shuffle option order"
                  onClick={() => setShuffleOptions((on) => !on)}
                />
              </CheckRow>

              <div className="spaced">
                <InfoNote>
                  Negative marking and part marks are set for each section after you create the
                  exam.
                </InfoNote>
              </div>
            </>
          ) : null}

          {step === 4 ? (
            <>
              <h2>Schedule &amp; eligibility</h2>
              <p>Who sits this paper, and when.</p>

              <FormGrid>
                <FormField
                  label="Eligible cohort"
                  htmlFor="w-cohort"
                  hint="You will choose the cohort again when you schedule the exam."
                >
                  <select
                    id="w-cohort"
                    value={cohortId}
                    onChange={(event) => setCohortId(event.target.value)}
                  >
                    <option value="">Choose later</option>
                    {cohorts.map((cohort) => (
                      <option key={cohort.id} value={cohort.id}>
                        {cohort.name}
                      </option>
                    ))}
                  </select>
                </FormField>
              </FormGrid>

              <div className="spaced">
                <InfoNote tone="warn">
                  Choose dates and times on the Schedules screen after you publish.
                </InfoNote>
              </div>
            </>
          ) : null}

          {step === 5 ? (
            <>
              <h2>Proctoring settings</h2>
              <p>Choose how closely candidates are monitored.</p>

              <FormGrid>
                <FormField label="Monitoring" htmlFor="w-tier">
                  <select
                    id="w-tier"
                    value={integrityTier}
                    onChange={(event) => setIntegrityTier(event.target.value as 'T0' | 'T1')}
                  >
                    <option value="T0">Standard — leaving the exam is not counted</option>
                    <option value="T1">Monitored — warnings for leaving the exam</option>
                  </select>
                </FormField>
                {integrityTier === 'T1' ? (
                  <FormField label="Warnings before suspension" htmlFor="w-warnings">
                    <input
                      id="w-warnings"
                      type="number"
                      min={1}
                      max={50}
                      value={maxWarnings}
                      onChange={(event) => setMaxWarnings(Number(event.target.value))}
                    />
                  </FormField>
                ) : null}
              </FormGrid>

              {integrityTier === 'T1' ? (
                <CheckRow>
                  <div>
                    <b>Run the examination in full screen</b>
                    <p className="small">Leaving full screen counts as a warning.</p>
                  </div>
                  <Toggle
                    on={fullscreenRequired}
                    label="Require full screen"
                    onClick={() => setFullscreenRequired((on) => !on)}
                  />
                </CheckRow>
              ) : null}

              <CheckRow>
                <div>
                  <b>Identity check before the paper starts</b>
                  <p className="small">
                    Candidates photograph their ID card and themselves, with consent.
                  </p>
                </div>
                <Toggle
                  on={identityCheck}
                  label="Identity check"
                  onClick={() => setIdentityCheck((on) => !on)}
                />
              </CheckRow>

              <CheckRow>
                <div>
                  <b>Periodic still photographs</b>
                  <p className="small">Occasional photographs during the exam. Never video.</p>
                </div>
                <Toggle
                  on={liveSnapshots}
                  label="Periodic stills"
                  onClick={() => setLiveSnapshots((on) => !on)}
                />
              </CheckRow>

              {/*
                Pass 11's lockdown. The POLICY is frozen with the version, which
                is why it is decided here and not in the builder — a published
                paper's lockdown must not change under the candidates sitting it
                — while the KEYS are entered on the examination's own page and
                stay rotatable, because a Browser Exam Key changes when the lab
                upgrades SEB. Before the integration pass there was no control
                for either half, so `require_seb` could never be true and the
                whole feature was unreachable.
              */}
              <CheckRow>
                <div>
                  <b>Require Safe Exam Browser</b>
                  <p className="small">
                    Only lab computers with your centre&rsquo;s keys can open the exam. Add the keys
                    after creating it, or nobody can start.
                  </p>
                </div>
                <Toggle
                  on={requireSeb}
                  label="Require Safe Exam Browser"
                  data-testid="w-require-seb"
                  onClick={() => setRequireSeb((on) => !on)}
                />
              </CheckRow>

              {requireSeb ? (
                <InfoNote icon={ShieldIcon}>
                  This does not replace an invigilator in the room.
                  <LearnMore>
                    <p>
                      It makes cheating harder but not impossible, because a determined person can
                      copy the settings. It does not run on phones, so candidates can still
                      photograph handwritten answers with theirs.
                    </p>
                  </LearnMore>
                </InfoNote>
              ) : null}

              {identityCheck || liveSnapshots ? (
                <>
                  <FormGrid>
                    {liveSnapshots ? (
                      <FormField label="Minutes between stills" htmlFor="w-interval">
                        <input
                          id="w-interval"
                          type="number"
                          min={1}
                          max={120}
                          value={snapshotMinutes}
                          onChange={(event) => setSnapshotMinutes(Number(event.target.value))}
                        />
                      </FormField>
                    ) : null}
                    <FormField label="Keep captures for (days)" htmlFor="w-retention">
                      <input
                        id="w-retention"
                        type="number"
                        min={1}
                        max={3650}
                        value={retentionDays}
                        onChange={(event) => setRetentionDays(Number(event.target.value))}
                      />
                    </FormField>
                  </FormGrid>

                  <FormField
                    label="What a candidate who declines is offered"
                    htmlFor="w-decline"
                    hint="Required. Tell candidates what to do instead."
                  >
                    <textarea
                      id="w-decline"
                      maxLength={1000}
                      value={declineAlternative}
                      onChange={(event) => setDeclineAlternative(event.target.value)}
                    />
                  </FormField>
                </>
              ) : null}

              <div className="spaced">
                <InfoNote icon={ShieldIcon}>
                  Warnings are counted automatically. An invigilator can reopen an exam that was
                  stopped by mistake.
                </InfoNote>
              </div>
            </>
          ) : null}

          {step === 6 ? (
            <>
              <h2>Answer upload settings</h2>
              <p>How a candidate attaches written or photographed working.</p>

              <InfoNote icon={UploadIcon}>
                Nothing to set here. Upload options depend on the question type you choose.
              </InfoNote>

              <div className="spaced">
                <FactRow label="Pages per answer">Up to 5</FactRow>
                <FactRow label="Maximum file size">10 MB per page</FactRow>
                <FactRow label="Accepted types">JPEG, PNG and PDF</FactRow>
                <FactRow label="Phone hand-off">A one-time QR code for each question</FactRow>
                <FactRow label="Storage">Private</FactRow>
              </div>

              <div className="spaced">
                <InfoNote tone="warn">
                  File types are checked, but files are not scanned for viruses.
                </InfoNote>
              </div>
            </>
          ) : null}

          {step === 7 ? (
            <>
              <h2>Results &amp; release policy</h2>
              <p>When a candidate sees a mark, and how much of it.</p>

              <FormGrid>
                <FormField label="Release scores" htmlFor="w-release">
                  <select
                    id="w-release"
                    value={releasePolicy}
                    onChange={(event) =>
                      setReleasePolicy(
                        event.target.value as 'immediate' | 'after_close' | 'manual',
                      )
                    }
                  >
                    <option value="after_close">When the window closes</option>
                    <option value="immediate">Immediately on submit</option>
                    <option value="manual">Manually, by staff</option>
                  </select>
                </FormField>
              </FormGrid>

              <CheckRow>
                <div>
                  <b>Show the score</b>
                  <p className="small">If off, candidates only see that they submitted.</p>
                </div>
                <Toggle
                  on={showScore}
                  label="Show the score"
                  onClick={() => setShowScore((on) => !on)}
                />
              </CheckRow>
              <CheckRow>
                <div>
                  <b>Show the section breakdown</b>
                  <p className="small">Marks per section beside the total.</p>
                </div>
                <Toggle
                  on={showSectionBreakdown}
                  label="Show the section breakdown"
                  onClick={() => setShowSectionBreakdown((on) => !on)}
                />
              </CheckRow>
              <CheckRow>
                <div>
                  <b>Let candidates review their answers</b>
                  <p className="small">
                    Shows correct answers, only after release and once every sitting has closed.
                  </p>
                </div>
                <Toggle
                  on={showCorrectAnswers}
                  label="Allow answer review"
                  onClick={() => setShowCorrectAnswers((on) => !on)}
                />
              </CheckRow>

              <div className="spaced">
                <InfoNote>Use &ldquo;When the window closes&rdquo; if you are unsure.</InfoNote>
              </div>
            </>
          ) : null}

          {step === 8 ? (
            <>
              <h2>Review your examination</h2>
              <FactRow label="Name">{title || 'Untitled assessment'}</FactRow>
              <FactRow label="Description">{description || '—'}</FactRow>
              <FactRow label="Sections">
                {sections.length} · {totalQuestions} questions drawn
              </FactRow>
              <FactRow label="Timing">
                {timingMode === 'exam' ? `${durationMin} minutes, one clock` : 'A clock per section'}
              </FactRow>
              <FactRow label="Navigation">{navigation}</FactRow>
              <FactRow label="Shuffle">
                {[shuffleQuestions ? 'questions' : null, shuffleOptions ? 'options' : null]
                  .filter(Boolean)
                  .join(' and ') || 'none'}
              </FactRow>
              <FactRow label="Monitoring">
                {integrityTier === 'T1' ? `Monitored · ${maxWarnings} warnings` : 'Standard'}
              </FactRow>
              <FactRow label="Proctoring">
                {[identityCheck ? 'identity check' : null, liveSnapshots ? 'stills' : null]
                  .filter(Boolean)
                  .join(' and ') || 'none'}
              </FactRow>
              <FactRow label="Lockdown">
                {requireSeb
                  ? 'Safe Exam Browser required — enter the centre’s keys next'
                  : 'Any browser'}
              </FactRow>
              <FactRow label="Release">{releasePolicy.replace(/_/gu, ' ')}</FactRow>
              <FactRow label="Eligible cohort">
                {cohorts.find((cohort) => cohort.id === cohortId)?.name ?? 'Choose later'}
              </FactRow>

              <Divider />

              <InfoNote icon={ShieldIcon}>
                Check these settings now: they cannot be edited after this step. Candidates see nothing until you
                publish and schedule the exam.
              </InfoNote>

              {progress ? <p className="small spaced">{progress}</p> : null}
            </>
          ) : null}
        </div>

        <Divider />

        <div className="row between">
          <button
            className="btn outline"
            type="button"
            disabled={step === 1 || busy}
            onClick={() => setStep((current) => Math.max(1, current - 1))}
          >
            Previous
          </button>

          {step === STEPS.length ? (
            <button
              className="btn primary"
              type="button"
              disabled={busy || title.trim().length === 0}
              aria-busy={busy}
              onClick={() => void create()}
              data-testid="wizard-create"
            >
              <Icon name="check" size={17} />
              {busy ? 'Creating…' : 'Create examination'}
            </button>
          ) : (
            <button
              className="btn primary"
              type="button"
              disabled={!canContinue}
              onClick={() => setStep((current) => Math.min(STEPS.length, current + 1))}
            >
              Continue
            </button>
          )}
        </div>
      </div>
    </StepLayout>
  );
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
