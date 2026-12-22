'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { DataTable, FormField, FormGrid, InfoNote, StatusBadge } from '@/app/_components/kit';
import { Icon, type IconProps } from '@/app/_components/icons';

/**
 * Claim-based role provisioning — the editor for `sso_role_mappings` (Pass 11).
 *
 * ## Why this screen exists
 *
 * Pass 11 built the whole claim-elevation path — the table, the CHECK
 * constraints, `set_sso_role_mapping()`, `GET`/`PUT /api/v1/admin/sso/
 * role-mappings`, four layers of refusal for `super_admin` and `global` — and no
 * way for an administrator to see or write a rule. The feature was reachable
 * only with a hand-written HTTP request, which for a deployment that signs its
 * staff in through the university directory means the one control deciding who
 * becomes an examiner was effectively unavailable. This is that control.
 *
 * ## It decides nothing
 *
 * `set_sso_role_mapping()` checks `app.is_org_admin()` itself and writes the
 * audit row in the same transaction, the Zod schema refuses `super_admin` and
 * the `global` scope before the request leaves, the engine refuses them again at
 * login, and the table refuses `super_admin` by constraint. A form rendered to
 * the wrong person changes nothing; the two structural refusals are restated
 * below as COPY rather than relied on here, because the rule is theirs.
 *
 * `super_admin` is therefore absent from the role list — not disabled in it. An
 * option that exists and is refused teaches people the refusal is a setting.
 */

/** Every role a claim may grant. `super_admin` is structurally excluded. */
/* Module level, not inline: an inline arrow is a new component every keystroke. */
const AlertGlyph = (props: IconProps) => <Icon {...props} name="alert" />;
const LockGlyph = (props: IconProps) => <Icon {...props} name="lock" />;

const GRANTABLE = [
  'org_admin',
  'examiner',
  'reviewer',
  'grader',
  'invigilator',
  'analyst',
  'student',
] as const;

export interface MappingRow {
  id: string;
  provider: string;
  claim: string;
  claimValue: string;
  roleKey: string;
  scopeType: string;
}

export function SsoMappingsPanel({
  orgId,
  mappings,
  elevationEnabled,
}: {
  orgId: string | null;
  mappings: MappingRow[];
  /** Whether `SSO_CLAIM_ELEVATION` is switched on in this deployment. */
  elevationEnabled: boolean;
}) {
  const router = useRouter();
  const [provider, setProvider] = useState(mappings[0]?.provider ?? '');
  const [claim, setClaim] = useState('groups');
  const [claimValue, setClaimValue] = useState('');
  const [roleKey, setRoleKey] = useState<string>('examiner');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function send(label: string, body: Record<string, unknown>) {
    setBusy(label);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch('/api/v1/admin/sso/role-mappings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'That rule could not be saved',
        );
        return;
      }

      const removed = (payload as { removed?: boolean }).removed === true;
      setMessage(removed ? 'Rule removed. It is recorded in the audit trail.' : 'Rule saved.');
      if (!removed) setClaimValue('');
      router.refresh();
    } catch {
      setError('Network error. Nothing was changed.');
    } finally {
      setBusy(null);
    }
  }

  if (orgId === null) {
    return (
      <InfoNote icon={AlertGlyph}>
        Your account is not attached to an organisation, so there is nothing to scope a rule to.
      </InfoNote>
    );
  }

  return (
    <>
      {error ? (
        <p className="alert" role="alert" data-testid="sso-mapping-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      <DataTable
        title="Claim-based role rules"
        head={['Provider', 'Claim', 'Group value', 'Grants', 'Scope', '']}
        empty="No rules yet. Staff roles are given by hand."
        data-testid="sso-mappings-table"
      >
        {mappings.map((row) => (
          <tr key={row.id} data-testid={`sso-mapping-${row.id}`}>
            <td>
              <code>{row.provider}</code>
            </td>
            <td className="muted">{row.claim}</td>
            <td>{row.claimValue}</td>
            <td>
              <StatusBadge variant="warning">{row.roleKey.replace(/_/gu, ' ')}</StatusBadge>
            </td>
            <td className="muted">{row.scopeType}</td>
            <td>
              <button
                className="btn outline btn-small"
                type="button"
                disabled={busy !== null}
                data-testid={`sso-mapping-remove-${row.id}`}
                onClick={() =>
                  void send(`remove-${row.id}`, {
                    orgId,
                    provider: row.provider,
                    claim: row.claim,
                    claimValue: row.claimValue,
                    roleKey: row.roleKey,
                    scopeType: row.scopeType,
                    scopeId: null,
                    remove: true,
                  })
                }
              >
                {busy === `remove-${row.id}` ? 'Removing…' : 'Remove'}
              </button>
            </td>
          </tr>
        ))}
      </DataTable>

      <div className="spaced">
        <h3>Add a rule</h3>
        <FormGrid>
          <FormField
            label={<span>Provider</span>}
            htmlFor="sso-provider"
            hint="As configured in the deployment, e.g. oidc:university."
          >
            <input
              id="sso-provider"
              type="text"
              value={provider}
              data-testid="sso-provider"
              onChange={(event) => setProvider(event.target.value)}
            />
          </FormField>

          <FormField
            label={<span>Claim</span>}
            htmlFor="sso-claim"
            hint="The directory field that holds the group name."
          >
            <input
              id="sso-claim"
              type="text"
              value={claim}
              data-testid="sso-claim"
              onChange={(event) => setClaim(event.target.value)}
            />
          </FormField>

          <FormField label={<span>Group value</span>} htmlFor="sso-claim-value">
            <input
              id="sso-claim-value"
              type="text"
              value={claimValue}
              data-testid="sso-claim-value"
              onChange={(event) => setClaimValue(event.target.value)}
            />
          </FormField>

          <FormField label={<span>Grants the role</span>} htmlFor="sso-role">
            <select
              id="sso-role"
              value={roleKey}
              data-testid="sso-role"
              onChange={(event) => setRoleKey(event.target.value)}
            >
              {GRANTABLE.map((role) => (
                <option key={role} value={role}>
                  {role.replace(/_/gu, ' ')}
                </option>
              ))}
            </select>
          </FormField>
        </FormGrid>

        <button
          className="btn primary"
          type="button"
          data-testid="sso-mapping-save"
          disabled={busy !== null || provider.trim() === '' || claimValue.trim() === ''}
          onClick={() =>
            void send('save', {
              orgId,
              provider: provider.trim(),
              claim: claim.trim() || 'groups',
              claimValue: claimValue.trim(),
              roleKey,
              scopeType: 'org',
              scopeId: null,
              remove: false,
            })
          }
        >
          {busy === 'save' ? 'Saving…' : 'Save rule'}
        </button>
      </div>

      <div className="spaced">
        <InfoNote icon={LockGlyph}>
          Rules apply to <strong>this organisation only</strong> and can never create a super admin.
          {elevationEnabled ? null : (
            <>
              {' '}
              <strong>Rules are saved but not in use, because this feature is switched off.</strong>
            </>
          )}
        </InfoNote>
      </div>
    </>
  );
}
