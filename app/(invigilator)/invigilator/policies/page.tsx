import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { AppShell } from '@/app/_components/app-shell';
import {
  Card,
  CheckRow,
  Divider,
  FactRow,
  InfoNote,
  Stack,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { SittingPicker } from '../sitting-picker';
import { boardFor, listSittings, resolveSitting } from '../_data';

export const metadata = { title: 'Proctoring policies' };
export const dynamic = 'force-dynamic';

/**
 * Proctoring policies — the prototype's `policies()`.
 *
 * The reference's two-panel split: the warning configuration on the left, the
 * policy preview on the right.
 *
 * ## Why nothing here is a control
 *
 * The reference's toggles write a demo variable. In this portal a proctoring
 * policy is FROZEN with the published exam version — `settings_jsonb.integrity`
 * and `settings_jsonb.proctoring` — precisely so that a paper's rules cannot
 * change under the candidates sitting it. Editable switches on an invigilator's
 * screen would describe a system that does not exist, and the one it does exist
 * to prevent is somebody loosening the limit mid-examination.
 *
 * So this screen shows the policy in force for the selected sitting, says where
 * it came from and who can change it, and leaves the levers that genuinely are
 * an invigilator's — pause, resume, extend, reopen, unlock — on the live board
 * where they belong.
 */
export default async function PoliciesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('invigilator');
  const params = await searchParams;
  const requested = typeof params.schedule === 'string' ? params.schedule : undefined;

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();

  const sittings = await listSittings(supabase, nowMs);
  const sitting = resolveSitting(sittings, requested);
  const board = sitting ? await boardFor(supabase, sitting.id) : null;

  const tier = board?.integrityTier ?? 'T0';
  const maxWarnings = board?.maxWarnings ?? 0;
  const proctoring = board?.proctoring;

  return (
    <AppShell
      title="Proctoring policies"
      subtitle="The integrity rules in force for this sitting, and where they come from."
      profile={profile}
      breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
      actions={<SittingPicker sittings={sittings} current={sitting?.id ?? null} />}
    >
      {!sitting || !board ? (
        <Card title="Nothing to show">
          <p>No sitting is open or recently closed.</p>
        </Card>
      ) : (
        <div className="grid split">
          <Card title={`Warning configuration · ${board.examTitle}`}>
            <FactRow label="Integrity tier">
              {tier === 'T1' ? 'T1 — browser signals counted' : 'T0 — no signals counted'}
            </FactRow>
            <FactRow label="Allowed warnings">{tier === 'T1' ? maxWarnings : '—'}</FactRow>
            <CheckRow>
              <div>
                <b>When the limit is exceeded</b>
                <p className="small">
                  Decided by the server in the transaction that records the event, never by the
                  browser.
                </p>
              </div>
              <StatusBadge variant={tier === 'T1' ? 'warning' : 'neutral'}>
                {tier === 'T1' ? 'Auto-suspend & submit' : 'Not enforced'}
              </StatusBadge>
            </CheckRow>

            <Divider />

            <CheckRow>
              <div>
                <b>Tab switching &amp; focus loss</b>
                <p className="small">
                  Related browser events inside the policy&rsquo;s window are coalesced into one
                  warning.
                </p>
              </div>
              <StatusBadge variant={tier === 'T1' ? 'success' : 'neutral'}>
                {tier === 'T1' ? 'Counted' : 'Off'}
              </StatusBadge>
            </CheckRow>

            <CheckRow>
              <div>
                <b>Full-screen exit</b>
                <p className="small">Recorded where the browser supports full screen at all.</p>
              </div>
              <StatusBadge variant={tier === 'T1' ? 'success' : 'neutral'}>
                {tier === 'T1' ? 'Counted' : 'Off'}
              </StatusBadge>
            </CheckRow>

            <CheckRow>
              <div>
                <b>Single active session</b>
                <p className="small">
                  A second device signing into the same paper is refused, whatever the tier.
                </p>
              </div>
              <StatusBadge variant="success">Always on</StatusBadge>
            </CheckRow>

            <CheckRow>
              <div>
                <b>Identity capture</b>
                <p className="small">
                  An identity card and a live photograph, with consent, before the paper starts.
                </p>
              </div>
              <StatusBadge variant={proctoring?.identityCheck ? 'success' : 'neutral'}>
                {proctoring?.identityCheck ? 'Required' : 'Off'}
              </StatusBadge>
            </CheckRow>

            <CheckRow>
              <div>
                <b>Periodic stills</b>
                <p className="small">
                  {proctoring?.liveSnapshots && proctoring.snapshotIntervalSec
                    ? `One photograph every ${Math.round(proctoring.snapshotIntervalSec / 60)} minutes, capped by the engine and applied by Postgres.`
                    : 'No still photographs are taken during this paper.'}
                </p>
              </div>
              <StatusBadge variant={proctoring?.liveSnapshots ? 'success' : 'neutral'}>
                {proctoring?.liveSnapshots ? 'On' : 'Off'}
              </StatusBadge>
            </CheckRow>
          </Card>

          <Card title="Policy preview">
            <Stack>
              <InfoNote tone={tier === 'T1' ? 'warn' : 'neutral'}>
                {tier === 'T1'
                  ? `${maxWarnings} warnings are permitted. Warning ${maxWarnings + 1} suspends the attempt and finalises it for review.`
                  : 'Browser signals are recorded for the audit trail on this paper but do not count towards a limit.'}
              </InfoNote>

              <div>
                <h3>What an invigilator can change</h3>
                <p>
                  Not this. A proctoring policy is frozen with the published exam version so that a
                  paper&rsquo;s rules cannot move under the candidates sitting it; changing one
                  means publishing a new version, which is an examiner&rsquo;s act and is audited.
                </p>
              </div>

              <div>
                <h3>What you can do instead</h3>
                <ul className="plain-list">
                  <li>
                    <b>Pause</b> — the clock stops for one candidate and resuming gives the time
                    back, to the whole paper and to each open section.
                  </li>
                  <li>
                    <b>Extend</b> — more time on the server&rsquo;s clock, with a reason recorded.
                  </li>
                  <li>
                    <b>Reopen</b> — a submitted or suspended attempt goes back to the candidate.
                  </li>
                  <li>
                    <b>Unlock</b> — clears a login throttle for a candidate you have identified in
                    person.
                  </li>
                  <li>
                    <b>Verify, reject or waive</b> an identity capture.
                  </li>
                </ul>
              </div>

              <InfoNote>
                Exceptions are the point of having a human in the hall. Network interruptions,
                assistive technology and an authorised upload must never be treated as misconduct
                automatically — every action you take asks for a reason and writes it to the audit
                log beside your name, which is the record an appeal turns on.
              </InfoNote>

              <div>
                <a className="btn primary" href={`/invigilator/schedules/${sitting.id}`}>
                  <Icon name="monitor" size={17} />
                  Open the live board
                </a>
              </div>
            </Stack>
          </Card>
        </div>
      )}
    </AppShell>
  );
}
