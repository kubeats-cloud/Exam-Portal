'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { resolveIntegrity } from '@/lib/engine';
import { Icon } from '@/app/_components/icons';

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
  examId,
  version,
  sections,
  banks,
  validation,
}: {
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

  async function call(label: string, url: string, init: RequestInit) {
    setBusy(label);
    setError(null);
    try {
      const response = await fetch(url, init);
      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(readError(payload, 'That did not work'));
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
            Published {new Date(version.publishedAt!).toISOString()}. This version is frozen —
            sections, questions and settings can no longer change. Create a new version to make
            edits.
          </p>
        ) : (
          <PublishPanel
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
        <p style={{ marginBottom: 0 }}>
          <a
            className="btn outline btn-small"
            href={`/api/v1/exam-versions/${version.id}/qti-export`}
            data-testid="qti-export-exam"
          >
            Export this version as QTI 2.1
          </a>{' '}
          <span className="muted">
            A zip holding an <code>&lt;assessmentTest&gt;</code> and every question it can draw on.
            A draw rule becomes a QTI <code>selection</code> over the pool as it stands today.
            Timing, navigation and integrity settings are this platform&rsquo;s own and are listed
            in the package&rsquo;s README rather than written into the file.
          </span>
        </p>
      </section>

      {sections.map((section) => (
        <SectionCard
          key={section.id}
          section={section}
          banks={banks}
          frozen={frozen}
          busy={busy}
          onCall={call}
        />
      ))}

      {!frozen ? <AddSectionForm versionId={version.id} busy={busy === 'section'} onCall={call} /> : null}

      <PreviewPanel versionId={version.id} examId={examId} />
    </>
  );
}

function PublishPanel({
  validation,
  busy,
  onPublish,
}: {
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
        Resolves to <strong>{validation.report.totalItems}</strong> questions worth{' '}
        <strong>{validation.report.totalMarks}</strong> marks.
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
      <button className="btn primary" type="button" onClick={onPublish} disabled={busy}>
        {busy ? 'Publishing…' : 'Publish this version'}
      </button>{' '}
      <span className="muted">Publishing freezes the version so it can be scheduled.</span>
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
        {policy?.marksOverride ? ` · ${policy.marksOverride} marks per question` : ''}
      </p>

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
  const [drawCount, setDrawCount] = useState(5);
  const [marksOverride, setMarksOverride] = useState('');
  const [poolSize, setPoolSize] = useState<number | null>(null);
  const [questionIds, setQuestionIds] = useState('');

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

  async function countPool() {
    const response = await fetch('/api/v1/pools/count', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(filterBody()),
    });
    const payload: unknown = await response.json().catch(() => ({}));
    setPoolSize(response.ok ? ((payload as { size: number }).size ?? null) : null);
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
        <label className="field" htmlFor={`fixed-${section.id}`}>
          <span>
            Question version ids <span className="muted">(comma separated)</span>
          </span>
          <input
            id={`fixed-${section.id}`}
            type="text"
            value={questionIds}
            placeholder="paste ids from the bank browser"
            onChange={(e) => setQuestionIds(e.target.value)}
          />
        </label>
        <button
          className="btn primary"
          type="button"
          disabled={busy !== null || questionIds.trim().length === 0}
          onClick={async () => {
            await onCall('rule', `/api/v1/sections/${section.id}/rules`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                questionVersionIds: questionIds.split(',').map((id) => id.trim()).filter(Boolean),
                marksOverride: marksOverride === '' ? null : Number(marksOverride),
              }),
            });
            setQuestionIds('');
            setMode('none');
          }}
        >
          Add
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
            className="btn outline"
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
            onChange={(e) => setDrawCount(Number(e.target.value))}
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
            This filter matches <strong>{poolSize}</strong> question(s)
            {poolSize < drawCount ? (
              <span style={{ color: 'var(--danger)' }}> — too few to draw {drawCount}</span>
            ) : null}
          </>
        ) : null}
      </p>

      <button
        className="btn primary"
        type="button"
        disabled={busy !== null || bankId === ''}
        onClick={async () => {
          await onCall('rule', `/api/v1/sections/${section.id}/rules`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              kind: 'draw',
              drawCount,
              marksOverride: marksOverride === '' ? null : Number(marksOverride),
              poolFilter: filterBody(),
            }),
          });
          setMode('none');
          setPoolSize(null);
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
  const [negativeEnabled, setNegativeEnabled] = useState(true);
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
            className="btn outline"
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
          await onCall('section', `/api/v1/exam-versions/${versionId}/sections`, {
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
        The same deterministic composition the delivery worker runs: one seed always produces one
        paper. Answer keys are structurally absent from this view.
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
          const response = await fetch(
            `/api/v1/exam-versions/${versionId}/preview?seed=${encodeURIComponent(seed)}`,
          );
          const payload: unknown = await response.json().catch(() => ({}));
          if (!response.ok) {
            setPaper(null);
            setError(readError(payload, 'Could not compose a paper'));
            return;
          }
          setPaper((payload as { paper: typeof paper }).paper);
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
            {paper.totalItems} questions · {paper.totalMarks} marks
          </p>
          {paper.sections.map((section) => (
            <div key={section.title}>
              <h3 style={{ fontSize: '0.95rem' }}>{section.title}</h3>
              <ol style={{ margin: 0 }}>
                {section.items.map((item) => (
                  <li key={item.position} className="muted">
                    <code>{item.questionVersionId.slice(0, 8)}…</code> · {item.maxMarks} marks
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
      <strong>Integrity {resolved.tier}</strong> —{' '}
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
        'randomised papers only. Tab switching is recorded for review but never counted or acted on.'
      )}
    </p>
  );
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
