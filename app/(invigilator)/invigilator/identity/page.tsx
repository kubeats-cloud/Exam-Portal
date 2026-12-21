import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { AppShell } from '@/app/_components/app-shell';
import {
  ActionLink,
  Card,
  CellStack,
  DataTable,
  InfoNote,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { SittingPicker } from '../sitting-picker';
import { boardFor, listSittings, resolveSitting } from '../_data';

export const metadata = { title: 'Identity verification' };
export const dynamic = 'force-dynamic';

/**
 * Identity verification — the prototype's `identity()`.
 *
 * Four tiles, then the review queue: Candidate · ID card · Photograph · Status ·
 * (review). The reference's own table, with its two badge columns answering the
 * questions the real capture pipeline can answer.
 *
 * ## What this screen is and is not
 *
 * It is a QUEUE. The comparison itself happens one candidate at a time on the
 * attempt page, where the two photographs are shown side by side and a human
 * decides. There is NO face recognition, no face geometry, no template and no
 * third-party call anywhere in this portal — this page exists so that an
 * invigilator can find the people who still need looking at.
 *
 * Capture gates the START of a paper; a human's verdict does not (§15.1). A
 * candidate whose photographs are in but unverified is writing. A REJECTION
 * stops them; a WAIVER beats everything including a rejection, because an
 * invigilator standing next to the candidate has better evidence than a
 * photograph.
 */
export default async function IdentityPage({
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

  const rows = board?.rows ?? [];
  const counts = board?.counts;
  const asksForIdentity = board?.proctoring.identityCheck ?? false;

  return (
    <AppShell
      title="Identity verification"
      subtitle="Review candidate identity cards and captured portraits."
      profile={profile}
      breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
    >
      {!sitting ? (
        <Card title="Nothing to review">
          <p>No sitting is open or recently closed.</p>
        </Card>
      ) : !asksForIdentity ? (
        <Card title={`${sitting.examTitle} — no identity check`}>
          <p>
            This examination does not ask for an identity check, so nothing has been captured and
            there is nothing to verify. Whether a paper asks is frozen with its published version;
            it is an examiner&rsquo;s decision, not an invigilator&rsquo;s.
          </p>
          <div className="spaced">
            <SittingPicker sittings={sittings} current={sitting.id} />
          </div>
        </Card>
      ) : (
        <>
          <StatRow>
            <StatCard
              label="Awaiting a verdict"
              value={String(counts?.identityPending ?? 0).padStart(2, '0')}
              caption="Captured, not yet reviewed"
              tone="warn"
              icon={(p) => <Icon {...p} name="id" />}
            />
            <StatCard
              label="Outstanding"
              value={String(counts?.identityOutstanding ?? 0).padStart(2, '0')}
              caption="No photograph yet"
              tone="warn"
              icon={(p) => <Icon {...p} name="camera" />}
            />
            <StatCard
              label="Rejected"
              value={String(counts?.identityRejected ?? 0).padStart(2, '0')}
              caption="Paper stopped"
              tone="danger"
              icon={(p) => <Icon {...p} name="alert" />}
            />
            <StatCard
              label="Declined"
              value={String(counts?.identityDeclined ?? 0).padStart(2, '0')}
              caption="Offered the alternative"
              tone="neutral"
              icon={(p) => <Icon {...p} name="shield" />}
            />
          </StatRow>

          <div className="spaced">
            <DataTable
              title={`Identity review queue · ${sitting.examTitle}`}
              aside={<SittingPicker sittings={sittings} current={sitting.id} />}
              head={['Candidate', 'Consent', 'Captures', 'Verdict', '']}
              empty="Nobody has reached the identity step yet."
            >
              {rows.map((row) => {
                const identity = row.identity;
                return (
                  <tr key={row.attemptId}>
                    <td>
                      <CellStack primary={row.fullName || row.email} secondary={row.email} />
                    </td>
                    <td>
                      {identity === null ? (
                        <StatusBadge>Not asked yet</StatusBadge>
                      ) : identity.consent === 'consented' ? (
                        <StatusBadge variant="success">Consented</StatusBadge>
                      ) : identity.consent === 'declined' ? (
                        <StatusBadge variant="warning">Declined</StatusBadge>
                      ) : (
                        <StatusBadge>Not answered</StatusBadge>
                      )}
                    </td>
                    <td>
                      {identity?.captured ? (
                        <StatusBadge variant="info">Card &amp; portrait</StatusBadge>
                      ) : (
                        <StatusBadge>None</StatusBadge>
                      )}
                    </td>
                    <td>
                      {identity?.bypassed ? (
                        <StatusBadge variant="info">Waived</StatusBadge>
                      ) : identity?.verdict === 'verified' ? (
                        <StatusBadge variant="success">Verified</StatusBadge>
                      ) : identity?.verdict === 'rejected' ? (
                        <StatusBadge variant="danger">Rejected</StatusBadge>
                      ) : (
                        <StatusBadge variant="warning">Pending</StatusBadge>
                      )}
                    </td>
                    <td>
                      <ActionLink
                        href={`/invigilator/attempts/${row.attemptId}`}
                        icon={(p) => <Icon {...p} name="eye" />}
                        data-testid={`identity-open-${row.attemptId}`}
                      >
                        Review
                      </ActionLink>
                    </td>
                  </tr>
                );
              })}
            </DataTable>
          </div>

          <div className="spaced">
            <InfoNote icon={(p) => <Icon {...p} name="shield" />}>
              Verify by eye. No facial recognition is performed at any point, and no face template
              is computed or stored — the portal holds two photographs and your verdict, nothing
              more. Captures are deleted automatically after this examination&rsquo;s retention
              period ({board?.proctoring.retentionDays ?? 0} days), measured from when each one was
              taken.
            </InfoNote>
          </div>
        </>
      )}
    </AppShell>
  );
}
