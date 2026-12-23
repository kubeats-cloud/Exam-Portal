'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { readFailure } from '@/app/_screens/exam-save';

/** The choice made, or the first option when there is none or it has gone. */
function chosen(options: Array<{ id: string }>, id: string): string {
  return options.some((option) => option.id === id) ? id : (options[0]?.id ?? '');
}

/**
 * Opens a window on a published version, and assigns cohorts to it.
 *
 * The datetime-local inputs are read in the browser's own zone and converted to
 * a UTC ISO string before posting; the chosen `timezone` is what the window is
 * later rendered in. Nothing here decides whether the schedule is valid — the
 * API and the database triggers do.
 */
export function ScheduleManager({
  versions,
  schedules,
  cohorts,
}: {
  versions: Array<{ id: string; label: string }>;
  schedules: Array<{ id: string; label: string }>;
  cohorts: Array<{ id: string; name: string }>;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [pickedVersion, setVersionId] = useState('');
  const versionId = chosen(versions, pickedVersion);
  const [name, setName] = useState('');
  const [opensAt, setOpensAt] = useState('');
  const [closesAt, setClosesAt] = useState('');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [lateStartMin, setLateStartMin] = useState('15');

  const [pickedSchedule, setScheduleId] = useState('');
  const scheduleId = chosen(schedules, pickedSchedule);
  const [pickedCohort, setCohortId] = useState('');
  const cohortId = chosen(cohorts, pickedCohort);

  async function post(label: string, url: string, body: unknown, done: string) {
    setBusy(label);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(readFailure(payload, response.status));
        return false;
      }
      setMessage(done);
      router.refresh();
      return true;
    } catch {
      setError('Network error. Try again.');
      return false;
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      <section className="panel">
        <h2>New window</h2>

        {versions.length === 0 ? (
          <p className="muted">
            No published exam versions yet. Publish a version before scheduling it.
          </p>
        ) : (
          <>
            <label className="field" htmlFor="schedule-version">
              <span>Exam version</span>
              <select
                id="schedule-version"
                style={{ width: '100%', textAlign: 'left' }}
                value={versionId}
                onChange={(e) => setVersionId(e.target.value)}
              >
                {versions.map((version) => (
                  <option key={version.id} value={version.id}>
                    {version.label}
                  </option>
                ))}
              </select>
            </label>

            <div style={{ display: 'grid', gap: '0.75rem', gridTemplateColumns: 'repeat(auto-fit, minmax(13rem, 1fr))' }}>
              <label className="field" htmlFor="schedule-name">
                <span>
                  Session name <span className="muted">optional</span>
                </span>
                <input
                  id="schedule-name"
                  type="text"
                  value={name}
                  placeholder="Morning session"
                  onChange={(e) => setName(e.target.value)}
                />
              </label>

              <label className="field" htmlFor="opens-at">
                <span>Opens</span>
                <input
                  id="opens-at"
                  type="datetime-local"
                  value={opensAt}
                  onChange={(e) => setOpensAt(e.target.value)}
                />
              </label>

              <label className="field" htmlFor="closes-at">
                <span>Closes</span>
                <input
                  id="closes-at"
                  type="datetime-local"
                  value={closesAt}
                  onChange={(e) => setClosesAt(e.target.value)}
                />
              </label>

              <label className="field" htmlFor="timezone">
                <span>Render in zone</span>
                <input
                  id="timezone"
                  type="text"
                  value={timezone}
                  placeholder="Asia/Kolkata"
                  onChange={(e) => setTimezone(e.target.value)}
                />
              </label>

              <label className="field" htmlFor="late-start">
                <span>
                  Late start allowed (min) <span className="muted">0 for no limit</span>
                </span>
                <input
                  id="late-start"
                  type="number"
                  min={0}
                  max={1440}
                  value={lateStartMin}
                  onChange={(e) => setLateStartMin(e.target.value)}
                />
              </label>
            </div>

            <button
              className="btn primary"
              type="button"
              disabled={
                busy !== null || !versionId || !opensAt || !closesAt || lateStartMin === ''
              }
              onClick={async () => {
                const ok = await post(
                  'schedule',
                  '/api/v1/schedules',
                  {
                    examVersionId: versionId,
                    name,
                    // datetime-local has no zone; toISOString normalises to UTC.
                    opensAt: new Date(opensAt).toISOString(),
                    closesAt: new Date(closesAt).toISOString(),
                    timezone,
                    centreId: null,
                    lateStartLimitSec: Number(lateStartMin) * 60,
                  },
                  'Scheduled. Now assign a cohort to it.',
                );
                if (ok) {
                  setOpensAt('');
                  setClosesAt('');
                  setName('');
                }
              }}
            >
              {busy === 'schedule' ? 'Scheduling…' : 'Schedule'}
            </button>
          </>
        )}
      </section>

      <section className="panel">
        <h2>Assign a cohort</h2>

        {schedules.length === 0 || cohorts.length === 0 ? (
          <p className="muted">
            {schedules.length === 0
              ? 'Schedule a window first.'
              : 'No cohorts exist in your organisation yet.'}
          </p>
        ) : (
          <>
            <label className="field" htmlFor="assign-schedule">
              <span>Schedule</span>
              <select
                id="assign-schedule"
                style={{ width: '100%', textAlign: 'left' }}
                value={scheduleId}
                onChange={(e) => setScheduleId(e.target.value)}
              >
                {schedules.map((schedule) => (
                  <option key={schedule.id} value={schedule.id}>
                    {schedule.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="field" htmlFor="assign-cohort">
              <span>Cohort</span>
              <select
                id="assign-cohort"
                style={{ width: '100%', textAlign: 'left' }}
                value={cohortId}
                onChange={(e) => setCohortId(e.target.value)}
              >
                {cohorts.map((cohort) => (
                  <option key={cohort.id} value={cohort.id}>
                    {cohort.name}
                  </option>
                ))}
              </select>
            </label>

            <button
              className="btn primary"
              type="button"
              disabled={busy !== null || !scheduleId || !cohortId}
              onClick={() =>
                post(
                  'assign',
                  `/api/v1/schedules/${scheduleId}/assignments`,
                  { cohortId, userId: null },
                  'Cohort assigned.',
                )
              }
            >
              {busy === 'assign' ? 'Assigning…' : 'Assign cohort'}
            </button>
          </>
        )}
      </section>
    </>
  );
}