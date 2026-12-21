'use client';

import { useState } from 'react';
import type { SebConfigStatusView } from '@/lib/contracts';
import { Icon } from '@/app/_components/icons';

/**
 * Safe Exam Browser — the keys, the generated `.seb` file, and the limits of
 * the control (Pass 11, BUILD-SPEC §14).
 *
 * ## Why this screen did not exist until the integration pass
 *
 * Pass 11 built SEB end to end — the hash verification in `proxy.ts` on every
 * exam request, `exam_seb_configs` with no `authenticated` grant at all, ten
 * RPCs, `.seb` generation, and `GET`/`PUT /api/v1/exam-versions/:id/seb-config`
 * plus `/download` — and no console surface for any of it. A university could
 * not enter a Browser Exam Key, so the lockdown could not be switched on, so the
 * most expensive control in the portal was unreachable. This is the form.
 *
 * ## What it must never do
 *
 * **Show a key.** `SebConfigStatusView` carries `hasConfigKey`, never
 * `configKey`, and there is deliberately no endpoint that reads one back; a
 * staff member who has lost the Config Key copies it out of the SEB Config Tool
 * again. The inputs below are therefore write-only, cleared after a save, and
 * the panel reports only whether a key EXISTS.
 *
 * **Promise more than SEB delivers.** A Config Key can be recomputed from the
 * `.seb` file it came from, so the lockdown raises the cost of cheating and does
 * not make the browser trustworthy. `describeSebAssurance()` says so in the
 * engine, the status carries those sentences, and they are rendered here — where
 * the decision to switch it on is taken — rather than in a help page nobody
 * reads on exam morning.
 *
 * The keys are NOT frozen with the version, unlike `settings_jsonb.seb`: a
 * Browser Exam Key changes when the lab upgrades SEB, and an exam that could not
 * take the new key would have to be re-published. So this panel stays usable
 * after publication, which is the one editable thing on a frozen version.
 */
export function SebPanel({
  versionId,
  requireSeb,
  initialStatus,
  loadError,
}: {
  versionId: string;
  requireSeb: boolean;
  /**
   * Read on the SERVER by the page through `sebConfigStatus()` — which is also
   * the authorisation, since it asks `get_exam_seb_status()` as the caller. A
   * fetch on mount would ask the same question a round trip later and would put
   * the one endpoint in this application that touches a secret behind a second
   * code path.
   */
  initialStatus: SebConfigStatusView | null;
  /** Why the server read failed, if it did. */
  loadError: string | null;
}) {
  const [status, setStatus] = useState<SebConfigStatusView | null>(initialStatus);

  const [configKey, setConfigKey] = useState('');
  const [browserKeys, setBrowserKeys] = useState('');
  const [quitPassword, setQuitPassword] = useState('');
  const [startUrl, setStartUrl] = useState(initialStatus?.startUrl ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    setMessage(null);

    /* One digest per line or comma — a lab hands them over however it likes. */
    const keys = browserKeys
      .split(/[\s,]+/u)
      .map((key) => key.trim().toLowerCase())
      .filter((key) => key !== '');

    try {
      const response = await fetch(`/api/v1/exam-versions/${versionId}/seb-config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(configKey.trim() === '' ? {} : { configKey: configKey.trim().toLowerCase() }),
          browserExamKeys: keys,
          ...(quitPassword === '' ? {} : { quitPassword }),
          ...(startUrl.trim() === '' ? {} : { startUrl: startUrl.trim() }),
          allowedOrigins: [],
          regenerateConfig: true,
        }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'That configuration could not be saved',
        );
        return;
      }

      setStatus(payload as SebConfigStatusView);
      // Write-only: nothing that was typed stays on screen or comes back.
      setConfigKey('');
      setBrowserKeys('');
      setQuitPassword('');
      setMessage(
        'Saved, and the .seb file regenerated. Keys are stored hashed-or-unreadable and are never returned.',
      );
    } catch {
      setError('Network error. Nothing was saved.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" data-testid="seb-panel">
      <div className="panel-head">
        <h2>Safe Exam Browser</h2>
        {requireSeb ? (
          <span className="badge red">Required for this exam</span>
        ) : (
          <span className="badge gray">Not required</span>
        )}
      </div>

      {loadError ? (
        <p className="alert" role="alert">
          {loadError}
        </p>
      ) : null}
      {error ? (
        <p className="alert" role="alert" data-testid="seb-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      {status === null ? (
        <p className="muted">This version&rsquo;s configuration could not be read.</p>
      ) : (
        <>
          <div className="check-row">
            <span>Config Key</span>
            <span className={status.hasConfigKey ? 'badge green' : 'badge gray'}>
              {status.hasConfigKey ? 'Set' : 'Not set'}
            </span>
          </div>
          <div className="check-row">
            <span>Browser Exam Keys</span>
            <b>{status.browserExamKeyCount}</b>
          </div>
          <div className="check-row">
            <span>Quit password</span>
            <span className="muted">{status.hasQuitPassword ? 'Set' : 'Not set'}</span>
          </div>
          <div className="check-row">
            <span>Configuration file</span>
            {status.hasGeneratedConfig ? (
              <a
                className="btn outline btn-small"
                href={`/api/v1/exam-versions/${versionId}/seb-config/download`}
                data-testid="seb-download"
              >
                <Icon name="download" size={14} /> Download .seb
              </a>
            ) : (
              <span className="muted">Not generated yet</span>
            )}
          </div>

          {!requireSeb ? (
            <p className="muted">
              This version&rsquo;s settings do not require Safe Exam Browser, so nothing here is
              enforced at the door. The requirement is{' '}
              <code>settings_jsonb.seb.require_seb</code>, frozen with the version and set when the
              examination is created — a published paper&rsquo;s lockdown must not change under the
              candidates sitting it. Keys may still be entered now and rotated later.
            </p>
          ) : null}

          <div className="spaced">
            <label className="field" htmlFor="seb-config-key">
              <span>
                Config Key <span className="muted">64 hexadecimal characters</span>
              </span>
              <input
                id="seb-config-key"
                type="text"
                autoComplete="off"
                spellCheck={false}
                value={configKey}
                data-testid="seb-config-key"
                onChange={(event) => setConfigKey(event.target.value)}
              />
              <span className="field-hint">
                From the SEB Config Tool. Leave blank to keep the one already stored.
              </span>
            </label>

            <label className="field" htmlFor="seb-browser-keys">
              <span>Browser Exam Keys</span>
              <textarea
                id="seb-browser-keys"
                rows={3}
                autoComplete="off"
                spellCheck={false}
                value={browserKeys}
                data-testid="seb-browser-keys"
                onChange={(event) => setBrowserKeys(event.target.value)}
              />
              <span className="field-hint">
                One per SEB build in use at the centre, separated by spaces, commas or new lines.
                Saving REPLACES the stored set — this is how a key is rotated after a lab upgrade.
              </span>
            </label>

            <label className="field" htmlFor="seb-start-url">
              <span>Start URL</span>
              <input
                id="seb-start-url"
                type="url"
                value={startUrl}
                data-testid="seb-start-url"
                onChange={(event) => setStartUrl(event.target.value)}
              />
              <span className="field-hint">Where the generated configuration sends SEB on launch.</span>
            </label>

            <label className="field" htmlFor="seb-quit-password">
              <span>
                Quit password <span className="muted">optional</span>
              </span>
              <input
                id="seb-quit-password"
                type="password"
                autoComplete="new-password"
                value={quitPassword}
                data-testid="seb-quit-password"
                onChange={(event) => setQuitPassword(event.target.value)}
              />
              <span className="field-hint">
                Hashed before storage and never kept in plaintext, which is also why it cannot be
                read back or shown here.
              </span>
            </label>

            <button
              className="btn primary"
              type="button"
              disabled={busy}
              data-testid="seb-save"
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : 'Save keys and regenerate the .seb file'}
            </button>
          </div>

          {/*
            The limits of the control, from the engine, where the decision to
            switch it on is taken. A control that claims more than it enforces is
            worse than no control at all.
          */}
          <div className="spaced" data-testid="seb-assurance">
            <h3>What this does and does not guarantee</h3>
            <ul className="plain-list">
              {status.assurance.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        </>
      )}
    </section>
  );
}
