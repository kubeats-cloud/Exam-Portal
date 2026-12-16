'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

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
  const [busy, setBusy] = useState<string | null>(null);

  const [versionId, setVersionId] = useState(versions[0]?.id ?? '');
  const [name, setName] = useState('');
  const [opensAt, setOpensAt] = useState('');
  const [closesAt, setClosesAt] = useState('');
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [lateStartMin, setLateStartMin] = useState(15);

  const [scheduleId, setScheduleId] = useState(schedules[0]?.id ?? '');
  const [cohortId, setCohortId] = useState(cohorts[0]?.id ?? '');

  async function post(label: string, url: string, body: unknown) {
    setBusy(label);
    setError(null);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(readError(payload, 'That did not work'));
        return false;
      }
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

      <section className="card">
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
                className="btn btn-secondary"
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
                <span>Late start allowed (min)</span>
                <input
                  id="late-start"
                  type="number"
                  min={0}
                  max={1440}
                  value={lateStartMin}
                  onChange={(e) => setLateStartMin(Number(e.target.value))}
                />
              </label>
            </div>

            <button
              className="btn"
              type="button"
              disabled={busy !== null || !versionId || !opensAt || !closesAt}
              onClick={async () => {
                const ok = await post('schedule', '/api/v1/schedules', {
                  examVersionId: versionId,
                  name,
                  // datetime-local has no zone; toISOString normalises to UTC.
                  opensAt: new Date(opensAt).toISOString(),
                  closesAt: new Date(closesAt).toISOString(),
                  timezone,
                  centreId: null,
                  lateStartLimitSec: lateStartMin * 60,
                });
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

      <section className="card">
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
                className="btn btn-secondary"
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
                className="btn btn-secondary"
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
              className="btn"
              type="button"
              disabled={busy !== null || !scheduleId || !cohortId}
              onClick={() =>
                post('assign', `/api/v1/schedules/${scheduleId}/assignments`, {
                  cohortId,
                  userId: null,
                })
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

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
