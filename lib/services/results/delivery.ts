import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { attemptReference } from '@/lib/services/attempts';
import { emailSettings, renderResultEmail, type EmailSettings } from '@/lib/services/email';

type Client = SupabaseClient<Database>;

/**
 * Emailing a result (docs/BUILD-SPEC.md §11, third delivery channel).
 *
 * ## The one guarantee
 *
 * **A candidate is never emailed twice about the same result.** That is not
 * achieved by being careful: it is achieved by `result_deliveries`, whose
 * primary key is `(attempt_id, channel)`. Before anything is sent, the worker
 * CLAIMS the row with `insert … on conflict do nothing`. Exactly one caller
 * wins. A replayed job, a duplicated queue entry, two workers, a release
 * followed by a manual re-release — all of them lose the race and send nothing.
 *
 * Claiming before sending (rather than recording after) is the deliberate
 * choice. It trades "might not send" for "might send twice", and for a result
 * email that is the right way round: a candidate who never got the email can
 * read the portal, while a candidate who got two contradictory ones files a
 * complaint. A failed send is explicitly un-claimed so it can be retried; a
 * SUCCESSFUL claim is permanent, and nothing in the system can clear one.
 *
 * ## Rate limiting
 *
 * Done at the queue, not here: the `results.deliver` worker carries a BullMQ
 * limiter, so six hundred results drain at a provider-safe rate without this
 * module knowing anything about it.
 */

export interface DeliveryOutcome {
  attemptId: string;
  status: 'sent' | 'failed' | 'skipped' | 'duplicate';
  provider: string;
  recipient?: string | undefined;
  error?: string | undefined;
  retryable?: boolean | undefined;
}

/** Everything the template needs, read with the service client. */
interface ResultEmailContext {
  attemptId: string;
  email: string;
  fullName: string;
  examTitle: string;
  sessionName: string;
  timezone: string;
  submittedAt: string | null;
  total: number;
  maxTotal: number;
  itemCount: number;
  answered: number;
  correct: number;
  sections: Array<{ title: string; score: number; maxMarks: number }>;
  showScore: boolean;
  showSectionBreakdown: boolean;
}

const num = (value: unknown): number => (typeof value === 'number' ? value : Number(value ?? 0));

export async function loadResultEmailContext(
  service: Client,
  attemptId: string,
): Promise<{ context: ResultEmailContext } | { error: string; permanent: boolean }> {
  const { data: result, error } = await service
    .from('results')
    .select(
      `attempt_id, schedule_id, exam_version_id, user_id, total, max_total,
       section_scores_jsonb, item_count, answered, correct, released_at`,
    )
    .eq('attempt_id', attemptId)
    .maybeSingle();

  if (error) return { error: error.message, permanent: false };
  if (!result) return { error: 'result not found', permanent: true };
  if (!result.released_at) return { error: 'result is not released', permanent: true };

  const [{ data: attempt }, { data: schedule }, { data: version }, { data: profile }] =
    await Promise.all([
      service.from('attempts').select('submitted_at').eq('id', attemptId).maybeSingle(),
      service
        .from('schedules')
        .select('name, timezone')
        .eq('id', result.schedule_id)
        .maybeSingle(),
      service
        .from('exam_versions')
        .select('exam_id, settings_jsonb, exams!exam_versions_exam_id_fkey ( title )')
        .eq('id', result.exam_version_id)
        .maybeSingle(),
      service.from('profiles').select('id, full_name').eq('id', result.user_id).maybeSingle(),
    ]);

  // The address lives in auth.users, which has no PostgREST surface; the admin
  // API is the only way to it and is one of the reasons this path is worker-only.
  const { data: user, error: userError } = await service.auth.admin.getUserById(result.user_id);
  if (userError) return { error: `could not resolve recipient: ${userError.message}`, permanent: false };

  const email = user?.user?.email;
  if (!email) {
    // No address is permanent: retrying cannot invent one. The ledger records it
    // as skipped so the portal stays the delivery channel for this candidate.
    return { error: 'this candidate has no email address', permanent: true };
  }

  const settings = (version?.settings_jsonb ?? {}) as {
    feedback?: { showScore?: boolean; showSectionBreakdown?: boolean };
  };
  const sections = Array.isArray(result.section_scores_jsonb)
    ? (result.section_scores_jsonb as Array<Record<string, unknown>>).map((section) => ({
        title: typeof section.title === 'string' ? section.title : 'Section',
        score: num(section.score),
        maxMarks: num(section.maxMarks),
      }))
    : [];

  return {
    context: {
      attemptId,
      email,
      fullName: profile?.full_name || email,
      examTitle:
        (version?.exams as unknown as { title?: string } | null)?.title ?? 'your exam',
      sessionName: schedule?.name ?? '',
      timezone: schedule?.timezone ?? 'UTC',
      submittedAt: attempt?.submitted_at ?? null,
      total: num(result.total),
      maxTotal: num(result.max_total),
      itemCount: result.item_count,
      answered: result.answered,
      correct: result.correct,
      sections,
      showScore: settings.feedback?.showScore !== false,
      showSectionBreakdown: settings.feedback?.showSectionBreakdown !== false,
    },
  };
}

/**
 * Sends one result email, or declines to because it has already been sent.
 *
 * The order of operations is the whole design: claim, render, send, record. A
 * failed send releases the claim so a retry can take it; a successful one keeps
 * it forever.
 */
export async function deliverResultEmail(
  service: Client,
  attemptId: string,
  settings: EmailSettings = emailSettings(),
): Promise<DeliveryOutcome> {
  /**
   * Email is switched off (no EMAIL_PROVIDER configured in production).
   *
   * Claim the slot and record it as SKIPPED rather than trying and failing.
   * Without this the null provider returns a permanent failure, the ledger keeps
   * a `failed` claim that nothing clears, and the queue retries a send that can
   * never work — while the sweeper re-queues it every tick for as long as the
   * deployment lives. "We deliberately did not email this one, and here is why"
   * is both the honest record and the one that settles.
   *
   * The portal is still the delivery channel for these candidates: the result is
   * released and visible, it simply was not posted to them.
   */
  if (settings.provider.name === 'none') {
    const claim = await service.rpc('claim_result_email', {
      p_attempt_id: attemptId,
      p_recipient: 'email-disabled',
    });
    if (!claim.error) {
      await service.rpc('mark_result_email', {
        p_attempt_id: attemptId,
        p_status: 'skipped',
        p_provider: 'none',
        p_error: 'email delivery is switched off (EMAIL_PROVIDER is not configured)',
      });
    }
    return {
      attemptId,
      status: 'skipped',
      provider: 'none',
      error: 'email delivery is switched off',
    };
  }

  const loaded = await loadResultEmailContext(service, attemptId);

  if ('error' in loaded) {
    if (loaded.permanent) {
      /**
       * Claim the slot and immediately mark it skipped, so the sweeper stops
       * reconsidering a result it can never send — a deleted candidate, an
       * account with no address. Best-effort: the claim itself fails for a
       * result that is not released, which is the one permanent case where
       * there is nothing to record.
       */
      const claim = await service.rpc('claim_result_email', {
        p_attempt_id: attemptId,
        p_recipient: 'unknown',
      });
      if (!claim.error) {
        await service.rpc('mark_result_email', {
          p_attempt_id: attemptId,
          p_status: 'skipped',
          p_error: loaded.error,
        });
      }
      return { attemptId, status: 'skipped', provider: settings.provider.name, error: loaded.error };
    }
    return {
      attemptId,
      status: 'failed',
      provider: settings.provider.name,
      error: loaded.error,
      retryable: true,
    };
  }

  const context = loaded.context;

  // --- the claim. Exactly one caller gets `true`. --------------------------
  const { data: claimed, error: claimError } = await service.rpc('claim_result_email', {
    p_attempt_id: attemptId,
    p_recipient: context.email,
  });

  if (claimError) {
    return {
      attemptId,
      status: 'failed',
      provider: settings.provider.name,
      error: claimError.message,
      retryable: claimError.code !== '42501',
    };
  }

  if (claimed !== true) {
    return {
      attemptId,
      status: 'duplicate',
      provider: settings.provider.name,
      recipient: context.email,
    };
  }

  const rendered = renderResultEmail({
    candidateName: context.fullName,
    examTitle: context.examTitle,
    sessionName: context.sessionName,
    reference: attemptReference(attemptId),
    submittedAt: context.submittedAt,
    timezone: context.timezone,
    total: context.showScore ? context.total : null,
    maxTotal: context.maxTotal,
    itemCount: context.itemCount,
    answered: context.answered,
    correct: context.correct,
    sections: context.sections,
    showScore: context.showScore,
    showSectionBreakdown: context.showSectionBreakdown,
    resultsUrl: `${settings.baseUrl}/student/results/${attemptId}`,
    institutionName: settings.institutionName,
    supportEmail: settings.supportEmail,
  });

  const outcome = await settings.provider.send({
    to: { email: context.email, name: context.fullName },
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    // Scoped to the result, so a provider-side retry is a no-op too.
    idempotencyKey: `result-${attemptId}`,
    replyTo: settings.replyTo,
    tags: { kind: 'result' },
  });

  if (outcome.sent) {
    await service.rpc('mark_result_email', {
      p_attempt_id: attemptId,
      p_status: 'sent',
      p_provider: outcome.provider,
      ...(outcome.messageId ? { p_message_id: outcome.messageId } : {}),
    });
    return {
      attemptId,
      status: 'sent',
      provider: outcome.provider,
      recipient: context.email,
    };
  }

  await service.rpc('mark_result_email', {
    p_attempt_id: attemptId,
    p_status: 'failed',
    p_provider: outcome.provider,
    p_error: outcome.error.slice(0, 500),
  });

  /**
   * Release the claim ONLY for a retryable failure, so the next attempt can take
   * it. A permanent failure keeps its failed claim: retrying a rejected address
   * ten times just burns the provider's rate limit and buries the real failures.
   */
  if (outcome.retryable) {
    await service.rpc('release_failed_result_email', { p_attempt_id: attemptId });
  }

  return {
    attemptId,
    status: 'failed',
    provider: outcome.provider,
    recipient: context.email,
    error: outcome.error,
    retryable: outcome.retryable,
  };
}

/**
 * Every released result on a schedule that has not been claimed for email yet.
 *
 * Used both by the fan-out after a release and by the sweeper. The query itself
 * is the "not yet emailed" filter, so a partially-completed fan-out resumes
 * exactly where it stopped.
 */
export async function pendingResultEmails(
  service: Client,
  options: { scheduleId?: string | undefined; limit?: number } = {},
): Promise<string[]> {
  const { data, error } = await service.rpc('pending_result_emails', {
    p_limit: options.limit ?? 500,
  });

  if (error) {
    console.error('[results.deliver] could not list pending emails', error.message);
    return [];
  }

  const rows = (data ?? []) as Array<{ attempt_id: string; schedule_id: string }>;
  return rows
    .filter((row) => !options.scheduleId || row.schedule_id === options.scheduleId)
    .map((row) => row.attempt_id);
}
