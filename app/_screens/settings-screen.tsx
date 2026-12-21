import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Card, CardGrid, FactRow, InfoNote, StatusBadge, Stack } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { consoleCrumb, type ConsoleKind } from './console';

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

  const { data: org } = profile.org_id
    ? await supabase
        .from('orgs')
        .select('id, name, slug, status, created_at')
        .eq('id', profile.org_id)
        .maybeSingle()
    : { data: null };

  const { data: providers } = await supabase
    .from('sso_role_mappings')
    .select('id, provider_slug, claim_value, role_key')
    .limit(50);

  /* The timezones in use, read from the sittings themselves rather than
     declared — a university that sits papers in two zones must not be told
     everything is in one. */
  const { data: schedules } = await supabase.from('schedules').select('timezone').limit(200);
  const zones = [...new Set((schedules ?? []).map((row) => row.timezone))];

  return (
    <AppShell
      title="System settings"
      subtitle="What this deployment is running, and where each thing is changed."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
    >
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
            {zones.length ? zones.join(' · ') : 'None scheduled yet'}
          </FactRow>
          <FactRow label="Instants stored as">UTC, always</FactRow>
          <FactRow label="Claim-based role mappings">
            {(providers ?? []).length} configured
          </FactRow>

          <div className="spaced">
            <InfoNote icon={(p) => <Icon {...p} name="clock" />}>
              A sitting&rsquo;s zone is a rendering hint validated against the database&rsquo;s own
              zone table; the instant itself is UTC. An examination&rsquo;s duration, navigation
              mode, marking scheme and release policy are frozen with its published version and
              are set in the builder, not here.
            </InfoNote>
          </div>
        </Card>

        <Card title="Platform configuration">
          <Stack>
            <div>
              <h3>Set in the deployment environment</h3>
              <ul className="plain-list">
                <li>
                  <b>Identity provider</b> — issuer, client id and secret. A secret in the
                  database would be a secret in every dump of it.
                </li>
                <li>
                  <b>Result email</b> — provider and sender. Delivery is claimed before it is
                  sent, so a second release cannot send a result twice.
                </li>
                <li>
                  <b>Code execution</b> — the Judge0 service runs unmodified on its own network
                  with no published port, reachable only from the server and the worker.
                </li>
                <li>
                  <b>Staff multi-factor</b> — enforced when switched on, and a factor that exists
                  is always required whether or not enforcement is.
                </li>
                <li>
                  <b>Capture retention</b> — the sweeper deletes each photograph a fixed number of
                  days after it was TAKEN, not after the attempt ended.
                </li>
              </ul>
            </div>

            <div>
              <h3>Set per examination, and frozen</h3>
              <ul className="plain-list">
                <li>Duration, grace, timing mode and navigation mode</li>
                <li>Marking scheme, negative marking and partial-credit policy</li>
                <li>Integrity tier, warning allowance and what exceeding it does</li>
                <li>Identity check, still photographs and their interval</li>
                <li>Release policy, score visibility and answer review</li>
              </ul>
            </div>

            <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
              Nothing on this screen is editable, deliberately. Deployment configuration is a
              deploy; examination policy is a new published version. Both are auditable acts, and
              a console switch would make neither.
            </InfoNote>
          </Stack>
        </Card>
      </CardGrid>
    </AppShell>
  );
}
