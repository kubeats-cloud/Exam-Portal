import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { emailSettings, renderCandidateWelcomeEmail } from '../../lib/services/email';
import { serviceClient } from './precreate';

/**
 * The candidate welcome email (parity backlog §E #1).
 *
 * A provisioned candidate is told three things: where to sign in, which address
 * is their username, and how to choose a password.
 *
 * ## It never carries the temporary password
 *
 * The job payload is `{ userId }` and nothing else — no address, no name, and
 * above all no credential. Redis keeps a completed job's data for days
 * (`removeOnComplete`), so a plaintext password put on a queue is a plaintext
 * password in storage nobody thinks of as storage.
 *
 * Instead this mints a SET-PASSWORD link at send time, through the auth admin
 * API, which is single-use and expires on the auth server's own schedule. The
 * temporary password the administrator downloads covers the case an email
 * cannot: a deployment with no provider, an external candidate whose address
 * does not work, a list handed out on paper in a hall.
 *
 * ## Idempotency, and its honest limit
 *
 * The job id is `candidate-welcome-<userId>`, so a double-clicked button or a
 * retried request queues one message — BullMQ's `add` with an existing id is a
 * no-op (Pass 4), which is wrong for a delayed job and right for this one. That
 * is weaker than the `result_deliveries` ledger: once the job has aged out of
 * Redis, re-enqueuing the same candidate WILL send a second welcome.
 *
 * It is deliberately not given a ledger table of its own. A duplicate welcome
 * is an email saying "here is where you sign in" arriving twice, which costs a
 * candidate nothing; a duplicate RESULT email is two statements about a mark,
 * which is why that one is protected by a primary key. Sending the same
 * invitation twice is not the failure worth a table.
 *
 * Both outcomes are audited (`candidate.welcome_sent` / `_failed`) with the
 * service client, so `actor_id` is null: the system sent it, and the
 * `candidate.provision` row beside it names the administrator who asked.
 */

export interface CandidateWelcomeResult {
  userId: string;
  status: 'sent' | 'skipped' | 'failed';
  provider: string;
  recipient?: string | undefined;
  error?: string | undefined;
}

export async function processCandidateWelcome(
  job: Job<{ userId: string }>,
): Promise<CandidateWelcomeResult> {
  const { userId } = job.data;
  if (!userId) throw new Error('candidate welcome job has no userId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  const outcome = await sendCandidateWelcome(serviceClient(), userId);

  if (outcome.status === 'failed') {
    log('candidate_welcome.failed', { userId, provider: outcome.provider, error: outcome.error });
    // A permanent failure — no address, a rejected recipient — is recorded and
    // NOT retried: the queue must stop reconsidering a send that cannot work.
    if (outcome.retryable) throw new Error(outcome.error ?? 'candidate welcome email failed');
    return { userId, status: 'failed', provider: outcome.provider, error: outcome.error };
  }

  log(`candidate_welcome.${outcome.status}`, {
    userId,
    provider: outcome.provider,
    recipient: outcome.recipient,
  });

  return {
    userId,
    status: outcome.status,
    provider: outcome.provider,
    recipient: outcome.recipient,
  };
}

interface SendOutcome {
  status: 'sent' | 'skipped' | 'failed';
  provider: string;
  recipient?: string | undefined;
  error?: string | undefined;
  retryable?: boolean | undefined;
}

/**
 * Exported so the integration suite can drive it without a queue — the same
 * shape `deliverResultEmail()` has, and for the same reason.
 */
export async function sendCandidateWelcome(
  service: SupabaseClient<Database>,
  userId: string,
): Promise<SendOutcome> {
  const settings = emailSettings();

  // The address lives in auth.users, which has no PostgREST surface; the admin
  // API is the only way to it, and is why this path is worker-only.
  const { data: account, error: accountError } = await service.auth.admin.getUserById(userId);
  if (accountError) {
    return {
      status: 'failed',
      provider: settings.provider.name,
      error: `could not resolve the candidate: ${accountError.message}`,
      retryable: true,
    };
  }

  const email = account?.user?.email;
  if (!email) {
    return {
      status: 'failed',
      provider: settings.provider.name,
      error: 'this candidate has no email address',
      retryable: false,
    };
  }

  const { data: profile } = await service
    .from('profiles')
    .select('full_name, org_id')
    .eq('id', userId)
    .maybeSingle();

  /*
    Email is switched off. Say so, once, and stop.

    `EMAIL_PROVIDER=none` is a LEGITIMATE configuration here, not a
    misconfiguration: §E #1 asks for provisioning that is demoable without any
    email at all, and the credential download is what covers it. Treating that
    as a failure would make the queue retry three times and leave a red job for
    every candidate on a deployment that is working exactly as intended.
  */
  if (settings.provider.name === 'none') {
    await audit(service, userId, profile?.org_id ?? null, 'candidate.welcome_failed', {
      recipient: email,
      provider: 'none',
      error: 'email delivery is switched off (EMAIL_PROVIDER is not configured)',
    });
    return {
      status: 'skipped',
      provider: 'none',
      recipient: email,
      error: 'email delivery is switched off',
    };
  }

  const signInUrl = `${settings.baseUrl}/login`;

  /*
    The set-password link, minted here and never stored.

    `generateLink({ type: 'recovery' })` returns a single-use URL that the auth
    server will exchange for a session; it does NOT send anything itself, which
    is what lets this go through the portal's own provider abstraction (catcher
    / Resend / SES) rather than Supabase's SMTP.

    A failure to mint one is not a failure to send: the email still goes, with
    the sign-in page and a line saying the examination office will supply a
    temporary password — which is true, because the administrator has it in the
    credential file.
  */
  let setPasswordUrl: string | null = null;
  try {
    const link = await service.auth.admin.generateLink({
      type: 'recovery',
      email,
      options: { redirectTo: `${settings.baseUrl}/login` },
    });
    setPasswordUrl = link.data?.properties?.action_link ?? null;
  } catch {
    setPasswordUrl = null;
  }

  const rendered = renderCandidateWelcomeEmail({
    candidateName: profile?.full_name || email,
    email,
    institutionName: settings.institutionName,
    signInUrl,
    setPasswordUrl,
    supportEmail: settings.supportEmail,
  });

  const sent = await settings.provider.send({
    to: { email, name: profile?.full_name || undefined },
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    idempotencyKey: `candidate-welcome-${userId}`,
    replyTo: settings.replyTo,
    tags: { kind: 'candidate_welcome' },
  });

  if (!sent.sent) {
    await audit(service, userId, profile?.org_id ?? null, 'candidate.welcome_failed', {
      recipient: email,
      provider: sent.provider,
      error: sent.error,
    });
    return {
      status: 'failed',
      provider: sent.provider,
      recipient: email,
      error: sent.error,
      retryable: sent.retryable,
    };
  }

  await audit(service, userId, profile?.org_id ?? null, 'candidate.welcome_sent', {
    recipient: email,
    provider: sent.provider,
    messageId: sent.messageId,
    hadSetPasswordLink: setPasswordUrl !== null,
  });

  return { status: 'sent', provider: sent.provider, recipient: email };
}

/**
 * The audit row, written DIRECTLY rather than through `recordAuditEvent()`.
 *
 * `public.record_audit_event()` takes the actor and the org from the SESSION,
 * and this runs as `service_role` with no session at all — it would record a
 * null org for a candidate who definitely has one. Writing the row names the
 * organisation the candidate belongs to and leaves `actor_id` null, which is
 * the truth: the system sent this, and the `candidate.provision` row beside it
 * names the administrator who asked for the account.
 *
 * It never throws. An audit write must not turn a delivered email into a
 * retried one — the Pass 13 rule, applied to the send path.
 */
async function audit(
  service: SupabaseClient<Database>,
  userId: string,
  orgId: string | null,
  action: 'candidate.welcome_sent' | 'candidate.welcome_failed',
  after: Record<string, unknown>,
): Promise<void> {
  const { error } = await service.from('audit_log').insert({
    actor_id: null,
    org_id: orgId,
    action,
    entity: 'profile',
    entity_id: userId,
    after_jsonb: after as never,
  });
  if (error) console.error(`[audit] ${action} failed`, error.message);
}
