import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import {
  Card,
  CardGrid,
  FactRow,
  InfoNote,
  StatCard,
  StatRow,
  Stack,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { OpenExamButton } from './open-exam-button';
import { loadCandidateExams, notificationsFor, isFinished } from '../../_data';

export const metadata = { title: 'Examination details' };
export const dynamic = 'force-dynamic';

/**
 * Examination details — the prototype's `examdetail()`.
 *
 * Four metric tiles (Duration · Questions · Total marks · Delivery), then two
 * panels side by side: the instructions, and the schedule and eligibility
 * facts. The reference's own layout.
 *
 * ## The one button that matters
 *
 * `head()`'s action is "Start readiness checks". In the reference it steps
 * through a demo. Here it posts to `/api/v1/me/exams/:scheduleId/attempt` — the
 * §6 guarantee in the UI: a candidate assigned after pre-create ran still gets
 * in — and hands over to the runner, which owns the real readiness flow
 * (instructions, device check, identity capture, declaration) because every one
 * of those steps writes against an attempt that has to exist first.
 *
 * Nothing on this page decides whether the candidate may start. `start_attempt()`
 * does, in Postgres, and it re-checks the window, the session, the identity gate
 * and the status whatever this screen believes.
 */
export default async function ExamDetailPage({
  params,
}: {
  params: Promise<{ scheduleId: string }>;
}) {
  const profile = await requireGroup('student');
  const { scheduleId } = await params;

  if (!Uuid.safeParse(scheduleId).success) notFound();

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);

  /* RLS hides a sitting this candidate is not assigned to, so "not found" is
     also "not yours" — the same conflation the runner's page relies on. */
  const row = exams.rows.find((candidate) => candidate.scheduleId === scheduleId);
  if (!row) notFound();

  /* The frozen integrity policy, so the instructions can state the real limit
     rather than a default. A candidate cannot read `exam_versions`, so this
     comes through the schedule's own policy function. */
  const { data: policy } = await supabase.rpc('schedule_delivery_policy', {
    p_schedule_id: scheduleId,
  });

  const integrity = (policy ?? null) as {
    integrity_tier?: string;
    max_warnings?: number;
    on_exceed?: string;
    fullscreen_required?: boolean;
  } | null;

  const maxWarnings = integrity?.max_warnings ?? null;
  const suspends = integrity?.on_exceed === 'suspend_and_submit';
  const done = isFinished(row);

  return (
    <AppShell
      title={row.title}
      subtitle={[row.code, row.sessionName].filter(Boolean).join(' · ') || 'Examination'}
      profile={profile}
      notifications={notificationsFor(exams)}
      breadcrumb={[{ label: 'My examinations', href: '/student/exams' }]}
      pageLabel="Examination details"
      actions={
        done && row.attemptId ? (
          <a className="btn primary" href={`/student/results/${row.attemptId}`}>
            <Icon name="chart" size={17} />
            View result
          </a>
        ) : (
          <OpenExamButton
            scheduleId={row.scheduleId}
            open={row.windowState === 'open'}
            inProgress={row.status === 'IN_PROGRESS'}
          />
        )
      }
    >
      <StatRow>
        <StatCard
          label="Duration"
          value={row.durationMin > 0 ? `${row.durationMin} min` : 'Untimed'}
          caption="Server-controlled timer"
          icon={(p) => <Icon {...p} name="clock" />}
        />
        <StatCard
          label="Questions"
          value={row.totalItems > 0 ? row.totalItems : '—'}
          caption={row.totalItems > 0 ? 'Multiple question types' : 'Composed when you start'}
          icon={(p) => <Icon {...p} name="file" />}
        />
        <StatCard
          label="Total marks"
          value={row.totalMarks > 0 ? row.totalMarks : '—'}
          caption="Section-based marking"
          icon={(p) => <Icon {...p} name="chart" />}
        />
        <StatCard
          label="Delivery"
          value={row.delivery}
          caption="Per-sitting configuration"
          icon={(p) => <Icon {...p} name="monitor" />}
        />
      </StatRow>

      <CardGrid cols={2} className="spaced">
        <Card title="Examination instructions">
          <Stack>
            <p>
              Complete the device and identity checks before starting. Remain inside the
              examination window. Only permitted resources may be used.
            </p>
            <p>
              Image-based questions can be enlarged. Handwritten and uploaded responses may be
              attached using your computer, your webcam, or an approved phone hand-off.
            </p>
            {maxWarnings !== null ? (
              <InfoNote tone="warn">
                Warning limit: {maxWarnings}.{' '}
                {suspends
                  ? `The next qualifying violation after ${maxWarnings} warnings will finalise the attempt.`
                  : 'Further events are flagged for an invigilator to review rather than ending the attempt.'}
              </InfoNote>
            ) : (
              <InfoNote>
                Your answers are saved to the server as you work. If your connection drops they are
                held in this browser and sent as soon as it returns.
              </InfoNote>
            )}
          </Stack>
        </Card>

        <Card title="Schedule & eligibility">
          <FactRow label="Scheduled date">{row.opensDate}</FactRow>
          <FactRow label="Opens">
            {row.opensTime} · {row.timezone}
          </FactRow>
          <FactRow label="Closes">{row.closesAtLabel}</FactRow>
          <FactRow label="Candidate">{profile.full_name || profile.email}</FactRow>
          <div className="check-row">
            <span>Eligibility</span>
            {row.windowState === 'open' ? (
              <StatusBadge variant="success">Eligible · open now</StatusBadge>
            ) : row.windowState === 'before' ? (
              <StatusBadge variant="success">Eligible</StatusBadge>
            ) : (
              <StatusBadge>Window closed</StatusBadge>
            )}
          </div>
        </Card>
      </CardGrid>
    </AppShell>
  );
}
