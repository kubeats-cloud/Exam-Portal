'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

/**
 * Collects the exam's identity and its timing/navigation/feedback settings, then
 * posts to /api/v1/exams, which validates with Zod and hands the settings to
 * lib/engine at publish time. No validation logic lives here.
 */
export function CreateExamForm() {
  const router = useRouter();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [durationMin, setDurationMin] = useState(60);
  const [navigation, setNavigation] = useState<'free' | 'linear' | 'sectional'>('free');
  const [timingMode, setTimingMode] = useState<'exam' | 'section'>('exam');
  const [shuffleQuestions, setShuffleQuestions] = useState(true);
  const [shuffleOptions, setShuffleOptions] = useState(true);
  const [releasePolicy, setReleasePolicy] = useState<'immediate' | 'after_close' | 'manual'>(
    'after_close',
  );
  // Pass 5. T0 by default: tier T1 takes a candidate's screen over and can end
  // their exam, which is a decision an author should have to make on purpose.
  const [integrityTier, setIntegrityTier] = useState<'T0' | 'T1'>('T0');
  const [maxWarnings, setMaxWarnings] = useState(3);
  const [fullscreenRequired, setFullscreenRequired] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);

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
              // A linear paper is defined by not being able to go back.
              allowBackward: navigation !== 'linear',
              allowSectionReentry: false,
            },
            feedback: {
              releasePolicy,
              showScore: true,
              showCorrectAnswers: false,
              showSectionBreakdown: true,
            },
            shuffle: { questions: shuffleQuestions, options: shuffleOptions },
            integrityTier,
            integrity: {
              fullscreen_required: fullscreenRequired,
              max_warnings: maxWarnings,
              on_exceed: 'suspend_and_submit',
            },
          },
        }),
      });

      const payload: unknown = await response.json();
      if (!response.ok) {
        setError(readError(payload, 'Could not create the exam'));
        return;
      }

      const examId = (payload as { examId?: string }).examId;
      setTitle('');
      setDescription('');
      router.refresh();
      if (examId) router.push(`/examiner/exams/${examId}`);
    } catch {
      setError('Network error. Try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    <form className="card" onSubmit={onSubmit}>
      <h2>New exam</h2>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <label className="field" htmlFor="exam-title">
        <span>Title</span>
        <input
          id="exam-title"
          type="text"
          required
          maxLength={300}
          value={title}
          placeholder="Mid-semester Physics 2026"
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>

      <label className="field" htmlFor="exam-description">
        <span>
          Description <span className="muted">(optional)</span>
        </span>
        <input
          id="exam-description"
          type="text"
          maxLength={2000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      <div style={{ display: 'grid', gap: '1rem', gridTemplateColumns: 'repeat(auto-fit, minmax(12rem, 1fr))' }}>
        <label className="field" htmlFor="timing-mode">
          <span>Timing</span>
          <select
            id="timing-mode"
            className="btn btn-secondary"
            style={{ width: '100%', textAlign: 'left' }}
            value={timingMode}
            onChange={(e) => setTimingMode(e.target.value as 'exam' | 'section')}
          >
            <option value="exam">One clock for the exam</option>
            <option value="section">A clock per section</option>
          </select>
        </label>

        {timingMode === 'exam' ? (
          <label className="field" htmlFor="duration">
            <span>Duration (minutes)</span>
            <input
              id="duration"
              type="number"
              min={1}
              max={1440}
              value={durationMin}
              onChange={(e) => setDurationMin(Number(e.target.value))}
            />
          </label>
        ) : null}

        <label className="field" htmlFor="navigation">
          <span>Navigation</span>
          <select
            id="navigation"
            className="btn btn-secondary"
            style={{ width: '100%', textAlign: 'left' }}
            value={navigation}
            onChange={(e) => setNavigation(e.target.value as 'free' | 'linear' | 'sectional')}
          >
            <option value="free">Free — any question, any time</option>
            <option value="linear">Linear — forward only</option>
            <option value="sectional">Sectional — one section at a time</option>
          </select>
        </label>

        <label className="field" htmlFor="integrity-tier">
          <span>Integrity</span>
          <select
            id="integrity-tier"
            className="btn btn-secondary"
            style={{ width: '100%', textAlign: 'left' }}
            value={integrityTier}
            onChange={(e) => setIntegrityTier(e.target.value as 'T0' | 'T1')}
          >
            <option value="T0">T0 — randomised papers only</option>
            <option value="T1">T1 — monitored: full screen, tab-switch warnings</option>
          </select>
        </label>

        {integrityTier === 'T1' ? (
          <label className="field" htmlFor="max-warnings">
            <span>Warnings before suspension</span>
            <input
              id="max-warnings"
              type="number"
              min={1}
              max={50}
              value={maxWarnings}
              onChange={(e) => setMaxWarnings(Number(e.target.value))}
            />
          </label>
        ) : null}

        <label className="field" htmlFor="release">
          <span>Results released</span>
          <select
            id="release"
            className="btn btn-secondary"
            style={{ width: '100%', textAlign: 'left' }}
            value={releasePolicy}
            onChange={(e) =>
              setReleasePolicy(e.target.value as 'immediate' | 'after_close' | 'manual')
            }
          >
            <option value="after_close">When the window closes</option>
            <option value="immediate">Immediately on submit</option>
            <option value="manual">Manually, by staff</option>
          </select>
        </label>
      </div>

      <p className="field">
        <label htmlFor="shuffle-q">
          <input
            id="shuffle-q"
            type="checkbox"
            style={{ width: 'auto', minHeight: 'auto', marginRight: '0.5rem' }}
            checked={shuffleQuestions}
            onChange={(e) => setShuffleQuestions(e.target.checked)}
          />
          Shuffle question order per candidate
        </label>
        <br />
        <label htmlFor="shuffle-o">
          <input
            id="shuffle-o"
            type="checkbox"
            style={{ width: 'auto', minHeight: 'auto', marginRight: '0.5rem' }}
            checked={shuffleOptions}
            onChange={(e) => setShuffleOptions(e.target.checked)}
          />
          Shuffle option order per candidate
        </label>
      </p>

      {integrityTier === 'T1' ? (
        <p className="field">
          <label htmlFor="fullscreen-required">
            <input
              id="fullscreen-required"
              type="checkbox"
              style={{ width: 'auto', minHeight: 'auto', marginRight: '0.5rem' }}
              checked={fullscreenRequired}
              onChange={(e) => setFullscreenRequired(e.target.checked)}
            />
            Run the exam in full screen
          </label>
          <br />
          <span className="muted">
            Candidates are warned when they leave the paper — switching tab or window, or
            leaving full screen — and the exam is submitted automatically once they exceed{' '}
            <strong>{maxWarnings}</strong> warning{maxWarnings === 1 ? '' : 's'}. The count is
            kept on the server, so reloading or clearing the browser does not reset it. A
            candidate suspended in error can be reopened from the invigilator console.
          </span>
        </p>
      ) : null}

      <button className="btn" type="submit" disabled={pending || title.trim().length === 0}>
        {pending ? 'Creating…' : 'Create exam'}
      </button>
    </form>
  );
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
