import 'server-only';

import type { EmailMessage, EmailProvider, SendOutcome } from '../types';
import { formatAddress } from '../types';

/**
 * Resend, over its HTTP API.
 *
 * No SDK: it is one POST with a bearer token, and a dependency that exists to
 * build a JSON body is a dependency to audit, update and scan for the life of
 * the project.
 */

const ENDPOINT = 'https://api.resend.com/emails';
const TIMEOUT_MS = 15_000;

export interface ResendConfig {
  apiKey: string;
  from: string;
  replyTo?: string | undefined;
}

/**
 * 4xx is the sender's fault and will fail identically on every retry; 429 and
 * 5xx are worth retrying. Getting this wrong in the retryable direction means a
 * poison job burning the queue's rate limit forever.
 */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function createResendProvider(config: ResendConfig): EmailProvider {
  return {
    name: 'resend',
    async send(message: EmailMessage): Promise<SendOutcome> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            authorization: `Bearer ${config.apiKey}`,
            'content-type': 'application/json',
            // Resend honours this, so a retry at our end cannot duplicate a send
            // even if our ledger claim somehow raced.
            ...(message.idempotencyKey ? { 'Idempotency-Key': message.idempotencyKey } : {}),
          },
          body: JSON.stringify({
            from: config.from,
            to: [formatAddress(message.to)],
            subject: message.subject,
            text: message.text,
            html: message.html,
            ...(message.replyTo ?? config.replyTo
              ? { reply_to: message.replyTo ?? config.replyTo }
              : {}),
            ...(message.tags
              ? {
                  tags: Object.entries(message.tags).map(([name, value]) => ({ name, value })),
                }
              : {}),
          }),
        });

        const payload = (await response.json().catch(() => ({}))) as {
          id?: string;
          message?: string;
          name?: string;
        };

        if (!response.ok) {
          return {
            sent: false,
            provider: 'resend',
            error: `resend ${response.status}: ${payload.message ?? payload.name ?? 'unknown error'}`,
            retryable: retryableStatus(response.status),
          };
        }

        return { sent: true, provider: 'resend', messageId: payload.id ?? null };
      } catch (cause) {
        // A network failure or a timeout: always worth another go.
        return {
          sent: false,
          provider: 'resend',
          error: cause instanceof Error ? cause.message : String(cause),
          retryable: true,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
