import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Card, CardGrid, FactRow, InfoNote, StatusBadge, Stack } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { LoadError } from '@/app/_components/load-error';
import { claimElevationEnabled } from '@/lib/services/sso/providers';
import { consoleCrumb, type ConsoleKind } from './console';
import { SsoMappingsPanel, type MappingRow } from './sso-mappings';

/**
 * System settings — the prototype's `settings()`.
 *
 * The reference's two-panel split: the general configuration on the left, the
 * platform preferences on the right.
 *
 * ## Why these are facts rather than controls
 *
 * The reference's toggles write a demo object. In this portal every setting on
 * this screen is one of two things, and neither belongs behind a switch here:
 *
 *   * **Deployment configuration** — the identity provider, the mail provider,
 *     the code-execution service, staff MFA, the retention sweeper. These live
 *     in the environment because a client secret must not sit where a database
 *     dump or an over-broad console can reach it, and because changing one is a
 *     deploy, not a click.
 *
 *   * **Examination policy** — duration, navigation, marking, proctoring,
 *     release. These are FROZEN with a published exam version so that a paper's
 *     rules cannot move under the candidates sitting it. They are set in the
 *     examination builder and are deliberately not editable afterwards.
 *
 * So the screen states what this deployment is running, and names where each
 * thing is actually changed. A switch that looked like it governed an
 * examination and did not would be worse than no switch.
 */
export async function SettingsScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const supabase = await createClient();

  const { data: org, error: orgError } = profile.org_id
    ? await supabase
        .from('orgs')
        .select('id, name, slug, status, created_at')
        .eq('id', profile.org_id)
        .maybeSingle()
    : { data: null, error: null };

  /*
    The claim-elevation rules. `provider`, not `provider_slug` — the column is
    `provider` (`oidc:<slug>`), and asking for a name the table does not have
    made PostgREST refuse the whole request, so this screen reported "0
    configured" on a deployment with rules in it. A fabricated zero is the worst
    kind, because it looks like an answer.
  */
  const { data: mappings, error: mappingsError } = await supabase
    .from('sso_role_mappings')
    .select('id, provider, claim, claim_value, role_key, scope_type')
    .order('claim')
    .order('claim_value')
    .limit(100);

  /* The timezones in use, read from the sittings themselves rather than
     declared — a university that sits papers in two zones must not be told
     everything is in one. */
  const { data: schedules, error: schedulesError } = await supabase
    .from('schedules')
    .select('timezone')
    .limit(200);
  const zones = [...new Set((schedules ?? []).map((row) => row.timezone))];

  const rows: MappingRow[] = (mappings ?? []).map((row) => ({
    id: row.id,
    provider: row.provider,
    claim: row.claim,
    claimValue: row.claim_value,
    roleKey: row.role_key,
    scopeType: row.scope_type,
  }));

  const claimElevation = claimElevationEnabled();

  return (
    <AppShell
      title="System settings"
      subtitle="What this deployment is running, and where each thing is changed."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
    >
      {orgError || mappingsError || schedulesError ? <LoadError /> : null}

      <CardGrid cols={2}>
        <Card title="General configuration">
          <FactRow label="Institution">{org?.name ?? '—'}</FactRow>
          <FactRow label="Organisation slug">
            <code>{org?.slug ?? '—'}</code>
          </FactRow>
          <div className="check-row">
            <span>Organisation status</span>
            <StatusBadge variant={org?.status === 'active' ? 'success' : 'warning'}>
              {org?.status ?? 'unknown'}
            </StatusBadge>
          </div>
          <FactRow label="Time zones in use">
            {schedulesError ? '—' : zones.length ? zones.join(' · ') : 'None scheduled yet'}
          </FactRow>
          <FactRow label="Instants stored as">UTC, always</FactRow>
          <FactRow label="Claim-based role mappings">
            {mappingsError ? '—' : rows.length} configured
            {claimElevation ? '' : ' · elevation switched off'}
          </FactRow>

          <div className="spaced">
            <InfoNote icon={(p) => <Icon {...p} name="clock" />}>
              Exam settings such as duration and marking are set in each exam, not here.
            </InfoNote>
          </div>
        </Card>

        <Card title="Platform configuration">
          <Stack>
            <div>
              <h3>Set in the deployment environment</h3>
              <ul className="plain-list">
                <li>
                  <b>Identity provider</b>: institutional sign-in
                </li>
                <li>
                  <b>Result email</b>: provider and sender
                </li>
                <li>
                  <b>Code execution</b>: runs coding answers
                </li>
                <li>
                  <b>Staff multi-factor</b>: two-step sign-in
                </li>
                <li>
                  <b>Capture retention</b>: automatic photograph deletion
                </li>
              </ul>
            </div>

            <div>
              <h3>Set per examination, and frozen</h3>
              <ul className="plain-list">
                <li>Duration, grace, timing mode and navigation mode</li>
                <li>Marking scheme, negative marking and partial-credit policy</li>
                <li>Monitoring, number of warnings and what happens after the last one</li>
                <li>Identity check, still photographs and their interval</li>
                <li>Release policy, score visibility and answer review</li>
              </ul>
            </div>

            <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
              These cannot be changed on this screen. Contact your technical team, or publish a new
              version of the exam.
            </InfoNote>
          </Stack>
        </Card>
      </CardGrid>

      {/*
        Pass 11 built this table, its constraints, its function and its endpoint
        and never gave it a screen. See `sso-mappings.tsx`.
      */}
      <div className="spaced">
        <Card title="Single sign-on role provisioning">
          <SsoMappingsPanel
            orgId={profile.org_id}
            mappings={rows}
            elevationEnabled={claimElevation}
          />
        </Card>
      </div>
    </AppShell>
  );
}
