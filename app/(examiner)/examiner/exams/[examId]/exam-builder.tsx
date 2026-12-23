'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { resolveIntegrity } from '@/lib/engine';
import { ButtonLink, FormField, FormGrid, LearnMore } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import {
  markingIssues,
  newSection,
  toScoringPolicy,
  type MarkingDraft,
  type PartialCreditChoice,
  type SectionDraft,
} from '@/app/_screens/exam-draft';
import {
  MarksEachField,
  NegativeMarkingFields,
  PartialCreditField,
} from '@/app/_screens/exam-fields';
import { plural } from '@/app/_components/result-format';
import { readFailure } from '@/app/_screens/exam-save';
import { BankSelect, QuestionPicker, useQuestionData } from '@/app/_screens/question-source';
import { DraftSettings } from './draft-settings';

/**
 * The exam builder: sections, fixed questions, draw rules, and publish.
 *
 * Presentation and form state only. Every decision — whether a draw fits its
 * pool, whether the exam is publishable, what paper a seed produces — is made
 * server-side by lib/services/exams and lib/engine. This component renders the
 * verdicts it is handed.
 */

interface Rule {
  id: string;
  ord: number;
  kind: 'fixed' | 'draw';
  questionVersionId: string | null;
  poolFilter: unknown;
  drawCount: number | null;
  marksOverride: number | null;
}

interface Section {
  id: string;
  ord: number;
  title: string;
  durationSec: number | null;
  scoringPolicy: unknown;
  rules: Rule[];
}

interface Version {
  id: string;
  version: number;
  publishedAt: string | null;
  settings: unknown;
  summary: unknown;
}

type Validation =
  | { publishable: true; report: { totalItems: number; totalMarks: number; warnings: string[]; sections: Array<{ sectionId: string; title: string; itemCount: number; maxMarks: number; poolSize: number }> } }
  | { publishable: false; error: string; issues?: unknown }
  | null;

export function ExamBuilder({
  canEdit,
  examId,
  version,
  sections,
  banks,
  validation,
}: {
  /** A reviewer reads the paper and is offered no control that changes it. */
  canEdit: boolean;
  examId: string;
  version: Version;
  sections: Section[];
  banks: Array<{ id: string; name: string }>;
  validation: Validation;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const frozen = version.publishedAt !== null;
  const locked = frozen || !canEdit;

  async function call(label: string, url: string, init: RequestInit) {
    setBusy(label);
    setError(null);
    try {
      const response = await fetch(url, init);
      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(readFailure(payload, response.status));
        return null;
      }
      router.refresh();
      return payload;
    } catch {
      setError('Network error. Try again.');
      return null;
    } finally {
      setBusy(null);
    }
  }

  /*
    Pass 14. The build stages, as the reference sheet's rail.

    Informational, NOT a wizard: every stage below is on the page at once and
    nothing is hidden behind a step. Hiding them would change how the builder is
    operated — and would put the sections an E2E spec drives out of the DOM —
    for a presentational gain. The rail says where the version is; the cards
    stay where they are.
  */
  const publishable = validation?.publishable === true;
  const stages: Array<{ label: string; done: boolean; current: boolean }> = [
    { label: 'Details', done: true, current: false },
    { label: 'Sections & questions', done: sections.length > 0, current: !frozen && sections.length === 0 },
    { label: 'Settings', done: sections.length > 0, current: false },
    { label: 'Preview', done: frozen, current: !frozen && sections.length > 0 && !publishable },
    { label: 'Publish', done: frozen, current: !frozen && publishable },
  ];

  return (
    <>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <ol className="stepper" aria-label="Build stages">
        {stages.map((stage) => (
          <li
            key={stage.label}
            data-done={stage.done && !stage.current ? 'true' : undefined}
            aria-current={stage.current ? 'step' : undefined}
          >
            {stage.label}
          </li>
        ))}
      </ol>

      <section className="panel">
        <h2>
          Version {version.version} · {frozen ? 'published' : 'draft'}
        </h2>
        {frozen ? (
          <p className="muted">
            Published{' '}
            {new Date(version.publishedAt!).toLocaleString('en-GB', { timeZone: 'UTC' })} UTC. A
            published version can no longer be changed.{' '}
            {canEdit ? (
              <ButtonLink href="/examiner/schedules" variant="secondary" size="sm">
                Schedule it
              </ButtonLink>
            ) : null}
          </p>
        ) : (
          <PublishPanel
            canEdit={canEdit}
            validation={validation}
            busy={busy === 'publish'}
            onPublish={() =>
              call('publish', `/api/v1/exam-versions/${version.id}/publish`, { method: 'POST' })
            }
          />
        )}

        <IntegritySummary settings={version.settings} />

        {/*
          Pass 13. The exam as a QTI 2.1 assessmentTest, for an institution that
          wants the paper in a portable form. A plain link: the response is the
          file, and the route authorises it (the package contains the mark
          scheme) and audits it.
        */}
        {/* The route refuses a paper with no questions. */}
        {sections.some((section) => section.rules.length > 0) ? (
          <div className="spaced">
            <a
              className="btn outline btn-small"
              href={`/api/v1/exam-versions/${version.id}/qti-export`}
              data-testid="qti-export-exam"
            >
              Export (QTI)
            </a>
            <LearnMore>
              <p>
                For moving the exam to another assessment system. The file contains the answers, so
                keep it safe. Timing and exam-security settings are not included.
              </p>
            </LearnMore>
          </div>
        ) : null}
      </section>

      {!locked ? <DraftSettings versionId={version.id} settings={version.settings} /> : null}

      {sections.map((section) => (
        <SectionCard
          key={section.id}
          section={section}
          banks={banks}
          frozen={locked}
          busy={busy}
          onCall={call}
        />
      ))}

      {!locked ? <AddSectionForm versionId={version.id} busy={busy === 'section'} onCall={call} /> : null}

      <PreviewPanel versionId={version.id} examId={examId} />
    </>
  );
}

function PublishPanel({
  canEdit,
  validation,
  busy,
  onPublish,
}: {
  canEdit: boolean;
  validation: Validation;
  busy: boolean;
  onPublish: () => void;
}) {
  if (validation === null) return null;

  if (!validation.publishable) {
    const issues = Array.isArray(validation.issues)
      ? (validation.issues as Array<{ path: string; message: string }>)
      : [];
    return (
      <>
        <p className="alert" role="alert">
          <strong>Not ready to publish.</strong> {validation.error}
        </p>
        {issues.length > 0 ? (
          <ul>
            {issues.map((issue, index) => (
              <li key={index}>
                {issue.path ? (
                  <>
                    <code>{issue.path}</code>:{' '}
                  </>
                ) : null}
                {issue.message}
              </li>
            ))}
          </ul>
        ) : null}
      </>
    );
  }

  return (
    <>
      <p>
        Resolves to <strong>{plural(validation.report.totalItems, 'question')}</strong> worth{' '}
        <strong>{plural(validation.report.totalMarks, 'mark')}</strong>.
      </p>
      {validation.report.warnings.length > 0 ? (
        <ul className="muted">
          {validation.report.warnings.map((warning, index) => (
            <li key={index}>
              <Icon name="alert" size={14} /> {warning}
            </li>
          ))}
        </ul>
      ) : null}
      {canEdit ? (
        <>
          <button className="btn primary" type="button" onClick={onPublish} disabled={busy}>
            {busy ? 'Publishing…' : 'Publish this version'}
          </button>{' '}
          <span className="muted">Once published, it can be scheduled but no longer changed.</span>
        </>
      ) : null}
    </>
  );
}

function SectionCard({
  section,
  banks,
  frozen,
  busy,
  onCall,
}: {
  section: Section;
  banks: Array<{ id: string; name: string }>;
  frozen: boolean;
  busy: string | null;
  onCall: (label: string, url: string, init: RequestInit) => Promise<unknown>;
}) {
  const policy = section.scoringPolicy as
    | { partialCredit?: string; negativeMarking?: { enabled?: boolean; override?: number | null }; marksOverride?: number | null }
    | null;

  return (
    <section className="panel">
      <h2>
        {section.ord}. {section.title}
      </h2>
      <p className="muted">
        {section.durationSec ? `${Math.round(section.durationSec / 60)} min · ` : 'no section clock · '}
        partial credit: <code>{policy?.partialCredit ?? 'none'}</code>
        {policy?.negativeMarking?.enabled === false ? ' · negative marking off' : ''}
        {policy?.negativeMarking?.override !== null && policy?.negativeMarking?.override !== undefined
          ? ` · penalty ${policy.negativeMarking.override}`
          : ''}
        {policy?.marksOverride ? ` · ${plural(policy.marksOverride, 'mark')} per question` : ''}
      </p>

      {!frozen ? <SectionEditor section={section} busy={busy !== null} onCall={onCall} /> : null}

      {section.rules.length > 0 ? (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Kind</th>
                <th>Detail</th>
                <th>Marks</th>
                {!frozen ? <th /> : null}
              </tr>
            </thead>
            <tbody>
              {section.rules.map((rule) => {
                const filter = rule.poolFilter as
                  | { bankId?: string; tags?: string[]; difficultyMin?: number | null; difficultyMax?: number | null; types?: string[] }
                  | null;
                const bankName = banks.find((b) => b.id === filter?.bankId)?.name;
                return (
                  <tr key={rule.id}>
                    <td>{rule.ord}</td>
                    <td>
                      <code>{rule.kind}</code>
                    </td>
                    <td>
                      {rule.kind === 'fixed' ? (
                        <span className="muted">{rule.questionVersionId?.slice(0, 8)}…</span>
                      ) : (
                        <>
                          draw <strong>{rule.drawCount}</strong> from {bankName ?? 'a bank'}
                          {filter?.tags && filter.tags.length > 0 ? (
                            <span className="muted"> · tags: {filter.tags.join(', ')}</span>
                          ) : null}
                          {filter?.types && filter.types.length > 0 ? (
                            <span className="muted"> · types: {filter.types.join(', ')}</span>
                          ) : null}
                          {filter?.difficultyMin || filter?.difficultyMax ? (
                            <span className="muted">
                              {' '}
                              · difficulty {filter.difficultyMin ?? 1}–{filter.difficultyMax ?? 5}
                            </span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td className="muted">{rule.marksOverride ?? 'default'}</td>
                    {!frozen ? (
                      <td>
                        <button
                          className="btn outline"
                          type="button"
                          style={{ minHeight: '2rem', padding: '0.15rem 0.6rem', fontSize: '0.85rem' }}
                          disabled={busy !== null}
                          onClick={() =>
                            onCall('rule', `/api/v1/section-rules/${rule.id}`, { method: 'DELETE' })
                          }
                        >
                          Remove
                        </button>
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No questions in this section yet.</p>
      )}

      {!frozen ? <AddRuleForms section={section} banks={banks} busy={busy} onCall={onCall} /> : null}
    </section>
  );
}

/** Name, time limit and marking of a draft section, through the Pass 2 PATCH. */
function SectionEditor({
  section,
  busy,
  onCall,
}: {
  section: Section;
  busy: boolean;
  onCall: (label: string, url: string, init: RequestInit) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [minutes, setMinutes] = useState('');
  const [marking, setMarking] = useState<MarkingDraft>(() => markingOf(section.scoringPolicy));
  const id = `edit-${section.ord}`;
  const problem =
    markingIssues(marking)[0] ??
    (minutes !== '' && !(Number(minutes) >= 1 && Number(minutes) <= 1440)
      ? 'Time limit must be between 1 and 1440 minutes.'
      : null);

  if (!open) {
    return (
      <p>
        <button
          className="btn outline btn-small"
          type="button"
          data-testid={id}
          onClick={() => {
            setTitle(section.title);
            setMinutes(section.durationSec === null ? '' : String(section.durationSec / 60));
            setMarking(markingOf(section.scoringPolicy));
            setOpen(true);
          }}
        >
          Edit marks and time
        </button>
      </p>
    );
  }

  return (
    <div className="spaced">
      <FormGrid>
        <FormField label="Section name" htmlFor={`${id}-title`}>
          <input
            id={`${id}-title`}
            type="text"
            maxLength={200}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        </FormField>
        <FormField
          label="Section time limit (minutes, optional)"
          htmlFor={`${id}-minutes`}
          hint="Needed only when each section has its own time limit."
        >
          <input
            id={`${id}-minutes`}
            type="number"
            min={1}
            max={1440}
            step="any"
            value={minutes}
            onChange={(event) => setMinutes(event.target.value)}
          />
        </FormField>
        <MarksEachField
          id={`${id}-marks`}
          marking={marking}
          onChange={(patch) => setMarking((now) => ({ ...now, ...patch }))}
        />
        <PartialCreditField
          id={`${id}-partial`}
          marking={marking}
          onChange={(patch) => setMarking((now) => ({ ...now, ...patch }))}
        />
      </FormGrid>
      <NegativeMarkingFields
        id={id}
        marking={marking}
        onChange={(patch) => setMarking((now) => ({ ...now, ...patch }))}
      />
      {problem ? (
        <p className="alert" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="btn-row spaced">
        <button
          className="btn primary"
          type="button"
          disabled={busy || problem !== null || title.trim() === ''}
          data-testid={`${id}-save`}
          onClick={async () => {
            const saved = await onCall('section', `/api/v1/sections/${section.id}`, {
              method: 'PATCH',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                title,
                durationSec: minutes === '' ? null : Math.round(Number(minutes) * 60),
                scoringPolicy: toScoringPolicy(marking),
              }),
            });
            if (saved !== null) setOpen(false);
          }}
        >
          Save section
        </button>
        <button className="btn outline" type="button" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

/** Read, never cast: a jsonb column can hold anything. */
function markingOf(policy: unknown): MarkingDraft {
  const stored = policy as {
    partialCredit?: unknown;
    negativeMarking?: { enabled?: unknown; override?: unknown };
    marksOverride?: unknown;
  } | null;
  const credit = stored?.partialCredit;
  const text = (value: unknown) => (typeof value === 'number' ? String(value) : '');
  return {
    marksEach: text(stored?.marksOverride),
    negative: stored?.negativeMarking?.enabled !== false,
    penalty: text(stored?.negativeMarking?.override),
    partialCredit:
      credit === 'partial' || credit === 'partial_with_penalty'
        ? (credit satisfies PartialCreditChoice)
        : 'none',
  };
}

function AddRuleForms({
  section,
  banks,
  busy,
  onCall,
}: {
  section: Section;
  banks: Array<{ id: string; name: string }>;
  busy: string | null;
  onCall: (label: string, url: string, init: RequestInit) => Promise<unknown>;
}) {
  const [mode, setMode] = useState<'none' | 'fixed' | 'draw'>('none');
  const [bankId, setBankId] = useState(banks[0]?.id ?? '');
  const [tags, setTags] = useState('');
  const [types, setTypes] = useState('');
  const [difficultyMin, setDifficultyMin] = useState('');
  const [difficultyMax, setDifficultyMax] = useState('');
  const [drawCount, setDrawCount] = useState('5');
  const [marksOverride, setMarksOverride] = useState('');
  /** The last count, with the filter it was counted for: a changed filter hides it. */
  const [counted, setCounted] = useState<{ filter: string; size: number } | null>(null);
  const [countError, setCountError] = useState<string | null>(null);
  const [questionIds, setQuestionIds] = useState('');
  const [picking, setPicking] = useState<SectionDraft>(() => newSection(0, 0));
  const data = useQuestionData();
  const pasted = questionIds.split(',').map((id) => id.trim()).filter(Boolean);
  const chosen = [...picking.picks.map((pick) => pick.versionId), ...pasted];

  function filterBody() {
    return {
      bankId,
      tags: tags.split(',').map((t) => t.trim()).filter(Boolean),
      tagsMode: 'any' as const,
      difficultyMin: difficultyMin === '' ? null : Number(difficultyMin),
      difficultyMax: difficultyMax === '' ? null : Number(difficultyMax),
      types: types.split(',').map((t) => t.trim()).filter(Boolean),
    };
  }

  const filter = JSON.stringify(filterBody());
  const poolSize = counted?.filter === filter ? counted.size : null;

  async function countPool() {
    setCountError(null);
    setCounted(null);
    try {
      const response = await fetch('/api/v1/pools/count', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: filter,
      });
      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setCountError(readFailure(payload, response.status));
        return;
      }
      setCounted({ filter, size: (payload as { size: number }).size });
    } catch {
      setCountError('Network error. Try again.');
    }
  }

  if (mode === 'none') {
    return (
      <p style={{ marginBottom: 0 }}>
        <button className="btn outline" type="button" onClick={() => setMode('fixed')}>
          + Fixed questions
        </button>{' '}
        <button className="btn outline" type="button" onClick={() => setMode('draw')}>
          + Draw from a pool
        </button>
      </p>
    );
  }

  if (mode === 'fixed') {
    return (
      <div style={{ borderTop: '1px solid var(--border)', paddingTop: '1rem' }}>
        <BankSelect
          id={`pick-${section.ord}`}
          section={picking}
          banks={banks}
          data={data}
          onChange={(patch) => setPicking((now) => ({ ...now, ...patch }))}
        />
        {data.error ? (
          <p className="alert" role="alert">
            {data.error}
          </p>
        ) : null}
        <QuestionPicker
          key={picking.bankId}
          id={`pick-${section.ord}`}
          section={picking}
          data={data}
          onChange={(patch) => setPicking((now) => ({ ...now, ...patch }))}
        />
        <details className="learn-more">
          <summary>Add by question ID instead</summary>
          <label className="field" htmlFor={`fixed-${section.id}`}>
            <span>
              Question version ids <span className="muted">(comma separated)</span>
            </span>
            <input
              id={`fixed-${section.id}`}
              type="text"
              value={questionIds}
              onChange={(e) => setQuestionIds(e.target.value)}
            />
          </label>
        </details>
        <button
          className="btn primary"
          type="button"
          disabled={busy !== null || chosen.length === 0 || chosen.length > 200}
          data-testid={`pick-${section.ord}-add`}
          onClick={async () => {
            const added = await onCall('rule', `/api/v1/sections/${section.id}/rules`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                questionVersionIds: chosen,
                marksOverride: marksOverride === '' ? null : Number(marksOverride),
              }),
            });
            // A refusal keeps the ticks: nobody should have to choose them twice.
            if (added === null) return;
            setQuestionIds('');
            setPicking(newSection(0, 0));
            setMode('none');
          }}
        >
          {chosen.length > 200
            ? 'Add at most 200 at a time'
            : `Add ${chosen.length || ''} question${chosen.length === 1 ? '' : 's'}`.replace('  ', ' ')}
        </button>{' '}
        <button className="btn outline" type="button" onClick={() => setMode('none')}>
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: '1rem' }}>
      <div style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))' }}>
        <label className="field" htmlFor={`bank-${section.id}`}>
          <span>Bank</span>
          <select
            id={`bank-${section.id}`}
            style={{ width: '100%', textAlign: 'left' }}
            value={bankId}
            onChange={(e) => setBankId(e.target.value)}
          >
            {banks.map((bank) => (
              <option key={bank.id} value={bank.id}>
                {bank.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field" htmlFor={`tags-${section.id}`}>
          <span>Tags</span>
          <input
            id={`tags-${section.id}`}
            type="text"
            value={tags}
            placeholder="mechanics, optics"
            onChange={(e) => setTags(e.target.value)}
          />
        </label>

        <label className="field" htmlFor={`types-${section.id}`}>
          <span>Types</span>
          <input
            id={`types-${section.id}`}
            type="text"
            value={types}
            placeholder="mcq_single"
            onChange={(e) => setTypes(e.target.value)}
          />
        </label>

        <label className="field" htmlFor={`dmin-${section.id}`}>
          <span>Difficulty from</span>
          <input
            id={`dmin-${section.id}`}
            type="number"
            min={1}
            max={5}
            value={difficultyMin}
            onChange={(e) => setDifficultyMin(e.target.value)}
          />
        </label>

        <label className="field" htmlFor={`dmax-${section.id}`}>
          <span>to</span>
          <input
            id={`dmax-${section.id}`}
            type="number"
            min={1}
            max={5}
            value={difficultyMax}
            onChange={(e) => setDifficultyMax(e.target.value)}
          />
        </label>

        <label className="field" htmlFor={`draw-${section.id}`}>
          <span>Draw how many</span>
          <input
            id={`draw-${section.id}`}
            type="number"
            min={1}
            max={500}
            value={drawCount}
            onChange={(e) => setDrawCount(e.target.value)}
          />
        </label>

        <label className="field" htmlFor={`marks-${section.id}`}>
          <span>
            Marks each <span className="muted">(optional)</span>
          </span>
          <input
            id={`marks-${section.id}`}
            type="number"
            min={0}
            step="0.5"
            value={marksOverride}
            onChange={(e) => setMarksOverride(e.target.value)}
          />
        </label>
      </div>

      <p className="muted">
        <button className="btn outline" type="button" onClick={countPool}>
          Count matching questions
        </button>{' '}
        {poolSize !== null ? (
          <>
            This filter matches <strong>{plural(poolSize, 'question')}</strong>
            {poolSize < Number(drawCount) ? (
              <span style={{ color: 'var(--danger)' }}> — too few to draw {drawCount}</span>
            ) : null}
          </>
        ) : null}
      </p>
      {countError ? (
        <p className="alert" role="alert">
          {countError}
        </p>
      ) : null}

      <button
        className="btn primary"
        type="button"
        disabled={busy !== null || bankId === '' || !(Number(drawCount) >= 1)}
        onClick={async () => {
          const added = await onCall('rule', `/api/v1/sections/${section.id}/rules`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              kind: 'draw',
              drawCount: Number(drawCount),
              marksOverride: marksOverride === '' ? null : Number(marksOverride),
              poolFilter: filterBody(),
            }),
          });
          if (added === null) return;
          setMode('none');
          setCounted(null);
        }}
      >
        Add draw rule
      </button>{' '}
      <button className="btn outline" type="button" onClick={() => setMode('none')}>
        Cancel
      </button>
    </div>
  );
}

function AddSectionForm({
  versionId,
  busy,
  onCall,
}: {
  versionId: string;
  busy: boolean;
  onCall: (label: string, url: string, init: RequestInit) => Promise<unknown>;
}) {
  const [title, setTitle] = useState('');
  const [durationMin, setDurationMin] = useState('');
  const [partialCredit, setPartialCredit] = useState<'none' | 'partial' | 'partial_with_penalty'>(
    'none',
  );
  const [negativeEnabled, setNegativeEnabled] = useState(false);
  const [negativeOverride, setNegativeOverride] = useState('');

  return (
    <section className="panel">
      <h2>Add a section</h2>

      <label className="field" htmlFor="section-title">
        <span>Title</span>
        <input
          id="section-title"
          type="text"
          value={title}
          placeholder="Part A — Core"
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>

      <div style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: 'repeat(auto-fit, minmax(11rem, 1fr))' }}>
        <label className="field" htmlFor="section-duration">
          <span>
            Duration (min) <span className="muted">optional</span>
          </span>
          <input
            id="section-duration"
            type="number"
            min={1}
            value={durationMin}
            onChange={(e) => setDurationMin(e.target.value)}
          />
        </label>

        <label className="field" htmlFor="section-partial">
          <span>Partial credit</span>
          <select
            id="section-partial"
            style={{ width: '100%', textAlign: 'left' }}
            value={partialCredit}
            onChange={(e) =>
              setPartialCredit(e.target.value as 'none' | 'partial' | 'partial_with_penalty')
            }
          >
            <option value="none">All or nothing</option>
            <option value="partial">Partial</option>
            <option value="partial_with_penalty">Partial, with penalty</option>
          </select>
        </label>

        <label className="field" htmlFor="section-negative">
          <span>
            Penalty override <span className="muted">optional</span>
          </span>
          <input
            id="section-negative"
            type="number"
            min={0}
            step="0.25"
            value={negativeOverride}
            disabled={!negativeEnabled}
            onChange={(e) => setNegativeOverride(e.target.value)}
          />
        </label>
      </div>

      <p className="field">
        <label htmlFor="section-neg-enabled">
          <input
            id="section-neg-enabled"
            type="checkbox"
            style={{ width: 'auto', minHeight: 'auto', marginRight: '0.5rem' }}
            checked={negativeEnabled}
            onChange={(e) => setNegativeEnabled(e.target.checked)}
          />
          Negative marking on in this section
        </label>
      </p>

      <button
        className="btn primary"
        type="button"
        disabled={busy || title.trim().length === 0}
        onClick={async () => {
          const added = await onCall('section', `/api/v1/exam-versions/${versionId}/sections`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              title,
              durationSec: durationMin === '' ? null : Number(durationMin) * 60,
              scoringPolicy: {
                partialCredit,
                negativeMarking: {
                  enabled: negativeEnabled,
                  override:
                    negativeEnabled && negativeOverride !== '' ? Number(negativeOverride) : null,
                },
                marksOverride: null,
              },
            }),
          });
          if (added === null) return;
          setTitle('');
          setDurationMin('');
        }}
      >
        {busy ? 'Adding…' : 'Add section'}
      </button>
    </section>
  );
}

/** Shows the exact paper a seed produces — the same pure composition as delivery. */
function PreviewPanel({ versionId, examId }: { versionId: string; examId: string }) {
  const [seed, setSeed] = useState('candidate-1');
  const [paper, setPaper] = useState<null | {
    totalItems: number;
    totalMarks: number;
    sections: Array<{ title: string; items: Array<{ position: number; questionVersionId: string; maxMarks: number; optionOrder: number[] }> }>;
  }>(null);
  const [error, setError] = useState<string | null>(null);

  return (
    <section className="panel">
      <h2>Preview a candidate&apos;s paper</h2>
      <p className="muted">
        See an example of the paper a candidate would get. Answers are not shown.
      </p>

      <label className="field" htmlFor={`seed-${examId}`}>
        <span>Seed</span>
        <input
          id={`seed-${examId}`}
          type="text"
          value={seed}
          onChange={(e) => setSeed(e.target.value)}
        />
      </label>

      <button
        className="btn outline"
        type="button"
        onClick={async () => {
          setError(null);
          setPaper(null);
          try {
            const response = await fetch(
              `/api/v1/exam-versions/${versionId}/preview?seed=${encodeURIComponent(seed)}`,
            );
            const payload: unknown = await response.json().catch(() => ({}));
            if (!response.ok) {
              setError(readFailure(payload, response.status));
              return;
            }
            setPaper((payload as { paper: typeof paper }).paper);
          } catch {
            setError('Network error. Try again.');
          }
        }}
      >
        Compose
      </button>

      {error ? (
        <p className="alert" role="alert" style={{ marginTop: '1rem' }}>
          {error}
        </p>
      ) : null}

      {paper ? (
        <>
          <p style={{ marginTop: '1rem' }}>
            {plural(paper.totalItems, 'question')} · {plural(paper.totalMarks, 'mark')}
          </p>
          {paper.sections.map((section, index) => (
            <div key={index}>
              <h3 style={{ fontSize: '0.95rem' }}>{section.title}</h3>
              <ol style={{ margin: 0 }}>
                {section.items.map((item) => (
                  <li key={item.position} className="muted">
                    <code>{item.questionVersionId.slice(0, 8)}…</code> · {plural(item.maxMarks, 'mark')}
                    {item.optionOrder.length > 0 ? ` · options ${item.optionOrder.join('-')}` : null}
                  </li>
                ))}
              </ol>
            </div>
          ))}
        </>
      ) : null}
    </section>
  );
}

/**
 * What the integrity tier will actually do to a candidate, in words.
 *
 * Read-only, and on the page an examiner sees immediately before pressing
 * Publish. Publishing freezes the version, so this is the last moment the
 * setting can be changed cheaply — and "T1" on its own tells nobody that their
 * candidates can have an exam ended under them.
 */
function IntegritySummary({ settings }: { settings: unknown }) {
  const resolved = resolveIntegrity(
    (settings as { integrityTier?: unknown } | null)?.integrityTier,
    (settings as { integrity?: unknown } | null)?.integrity,
  );

  return (
    <p className="muted" data-testid="integrity-summary" style={{ marginBottom: 0 }}>
      <strong>{resolved.enforced ? 'Monitored' : 'Standard'} exam</strong>:{' '}
      {resolved.enforced ? (
        <>
          {resolved.fullscreenRequired ? 'full screen, and ' : ''}
          leaving the paper is counted. After {resolved.maxWarnings} warning
          {resolved.maxWarnings === 1 ? '' : 's'} the exam is{' '}
          {resolved.onExceed === 'suspend_and_submit'
            ? 'suspended and submitted automatically'
            : 'flagged for the invigilator but not stopped'}
          .
        </>
      ) : (
        'Leaving the exam is recorded, but candidates are not warned or stopped.'
      )}
    </p>
  );
}