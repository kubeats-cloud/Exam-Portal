'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { FormGrid } from '@/app/_components/kit';
import {
  fromSettings,
  settingsIssues,
  toSettingsInput,
  type SettingsDraft,
} from '@/app/_screens/exam-draft';
import {
  DurationField,
  ResultFields,
  SecurityFields,
  TimingFields,
} from '@/app/_screens/exam-fields';

/**
 * A draft's settings, still editable (`PUT /exam-versions/:id/settings`).
 *
 * The same fields and the same conversion as the creation flow. The stored
 * block is passed back in as the base, so what has no control here survives.
 */
export function DraftSettings({ versionId, settings }: { versionId: string; settings: unknown }) {
  const router = useRouter();
  const [draft, setDraft] = useState<SettingsDraft>(() => fromSettings(settings).draft);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const issues = settingsIssues(draft);

  const change = (patch: Partial<SettingsDraft>) => {
    setMessage(null);
    setDraft((now) => ({ ...now, ...patch }));
  };

  async function save() {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/exam-versions/${versionId}/settings`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ settings: toSettingsInput(draft, fromSettings(settings).base) }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: unknown };
        setError(typeof body.error === 'string' ? body.error : 'The settings were not saved.');
        return;
      }
      setMessage('Settings saved.');
      router.refresh();
    } catch {
      setError('Connection problem. Nothing was saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" data-testid="draft-settings">
      <h2>Settings</h2>
      <p className="muted">You can change these until you publish. Marks are set in each section.</p>
      <FormGrid>
        <DurationField id="d-duration" settings={draft} onChange={change} />
      </FormGrid>
      <details className="advanced">
        <summary>Advanced options</summary>
        <h3>Time and order</h3>
        <TimingFields id="d" settings={draft} onChange={change} />
        <h3>Exam security</h3>
        <SecurityFields id="d" settings={draft} onChange={change} />
        <h3>Results</h3>
        <ResultFields id="d" settings={draft} onChange={change} />
      </details>

      {issues.length > 0 ? (
        <ul className="alert" role="alert">
          {issues.map((issue) => (
            <li key={issue.message}>{issue.message}</li>
          ))}
        </ul>
      ) : null}
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}
      <div className="btn-row spaced">
        <button
          className="btn primary"
          type="button"
          disabled={busy || issues.length > 0}
          data-testid="draft-settings-save"
          onClick={() => void save()}
        >
          {busy ? 'Saving…' : 'Save settings'}
        </button>
        {message ? <span role="status">{message}</span> : null}
      </div>
    </section>
  );
}
