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
import { plural } from '@/app/_components/result-format';
import { everyInterval } from '../board-format';
import { boardFor, integrityFor, listSittings, resolveSitting } from '../_data';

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

  const { sittings, error: sittingsError } = await listSittings(supabase, nowMs);
  const sitting = resolveSitting(sittings, requested);
  const { board, error: boardError } = sitting
    ? await boardFor(supabase, sitting.id)
    : { board: null, error: null };
  const integrity = board ? await integrityFor(supabase, board.scheduleId) : null;
  const loadError =
    sittingsError ??
    boardError ??
    (board && !integrity ? 'The rules could not be loaded. Reload the page to try again.' : null);

  const tier = board?.integrityTier ?? 'T0';
  const maxWarnings = board?.maxWarnings ?? 0;
  const suspends = integrity?.onExceed === 'suspend_and_submit';
  const fullscreen = integrity?.fullscreenRequired ?? false;
  const proctoring = board?.proctoring;

  return (
    <AppShell
      title="Proctoring policies"
      subtitle="The integrity rules in force for this sitting, and where they come from."
      profile={profile}
      breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
      actions={<SittingPicker sittings={sittings} current={sitting?.id ?? null} />}
    >
      {loadError ? (
        <p className="alert" role="alert">
          {loadError}
        </p>
      ) : !sitting || !board ? (
        <Card title="Nothing to show">
          <p>No sitting is open or recently closed.</p>
        </Card>
      ) : (
        <div className="grid split">
          <Card title={`Warning configuration · ${board.examTitle}`}>
            <FactRow label="Monitoring">
              {tier === 'T1' ? 'Monitored: warnings are counted' : 'Standard: nothing is counted'}
            </FactRow>
            <FactRow label="Allowed warnings">{tier === 'T1' ? maxWarnings : '—'}</FactRow>
            <CheckRow>
              <div>
                <b>When the limit is exceeded</b>
                <p className="small">Applied automatically by the exam server.</p>
              </div>
              <StatusBadge variant={tier === 'T1' ? 'warning' : 'neutral'}>
                {tier !== 'T1' ? 'Not enforced' : suspends ? 'Auto-suspend & submit' : 'Warning only'}
              </StatusBadge>
            </CheckRow>

            <Divider />

            <CheckRow>
              <div>
                <b>Tab switching &amp; focus loss</b>
                <p className="small">Switching away once counts as one warning.</p>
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
              <StatusBadge variant={fullscreen ? 'success' : 'neutral'}>
                {fullscreen ? 'Counted' : 'Not required'}
              </StatusBadge>
            </CheckRow>

            <CheckRow>
              <div>
                <b>Single active session</b>
                <p className="small">Only one device can be used for a paper at a time.</p>
              </div>
              <StatusBadge variant="success">Always on</StatusBadge>
            </CheckRow>

            <CheckRow>
              <div>
                <b>Identity capture</b>
                <p className="small">
                  An ID card and a live photograph, taken with consent before the start.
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
                    ? `One photograph about ${everyInterval(proctoring.snapshotIntervalSec)}.`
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
                  ? `${plural(maxWarnings, 'warning')} ${maxWarnings === 1 ? 'is' : 'are'} allowed. ${
                      suspends
                        ? 'The next one ends the exam and sends it for review.'
                        : 'Going over the limit does not end the exam.'
                    }`
                  : 'Leaving the exam is recorded, but does not count as a warning.'}
              </InfoNote>

              <div>
                <h3>What an invigilator can change</h3>
                <p>These rules are fixed once the exam is published.</p>
              </div>

              <div>
                <h3>What you can do instead</h3>
                <ul className="plain-list">
                  <li>
                    <b>Pause</b>: stops one candidate&rsquo;s clock. The time is given back when you
                    resume.
                  </li>
                  <li>
                    <b>Extend</b>: gives more time.
                  </li>
                  <li>
                    <b>Reopen</b>: lets a candidate continue a submitted or suspended exam.
                  </li>
                  <li>
                    <b>Unlock</b>: lets a candidate sign in again after too many failed attempts.
                  </li>
                  <li>
                    <b>Verify, reject or waive</b> an identity capture.
                  </li>
                </ul>
              </div>

              <InfoNote>
                Do not treat connection problems or assistive technology as misconduct. Every action
                you take is recorded with your reason.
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
