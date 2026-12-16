import 'server-only';

import type { EmailMessage, EmailProvider, SendOutcome } from '../types';
import { formatAddress } from '../types';
import { signRequest } from '../sigv4';

/**
 * Amazon SES v2, over its HTTP API with a hand-rolled SigV4 signature.
 *
 * No AWS SDK, for the same reason as Resend: this is one signed POST, and the
 * SDK is a very large dependency tree to maintain and scan for the life of an
 * exam system. `../sigv4.ts` is tested against AWS's own published worked
 * example, so the signing is not taken on trust.
 */

const SERVICE = 'ses';
const PATH = '/v2/email/outbound-emails';
const TIMEOUT_MS = 15_000;

export interface SesConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
  from: string;
  replyTo?: string | undefined;
  /** Injected so the signature is deterministic under test. */
  now?: () => Date;
}

function retryableStatus(status: number): boolean {
  // 429 is SES's throttle. 400 covers MessageRejected and a bad address, which
  // no amount of retrying will fix.
  return status === 408 || status === 429 || status >= 500;
}

export function createSesProvider(config: SesConfig): EmailProvider {
  const host = `email.${config.region}.amazonaws.com`;
  const clock = config.now ?? (() => new Date());

  return {
    name: 'ses',
    async send(message: EmailMessage): Promise<SendOutcome> {
      const body = JSON.stringify({
        FromEmailAddress: config.from,
        Destination: { ToAddresses: [formatAddress(message.to)] },
        ...(message.replyTo ?? config.replyTo
          ? { ReplyToAddresses: [message.replyTo ?? config.replyTo] }
          : {}),
        Content: {
          Simple: {
            Subject: { Data: message.subject, Charset: 'UTF-8' },
            Body: {
              Text: { Data: message.text, Charset: 'UTF-8' },
              Html: { Data: message.html, Charset: 'UTF-8' },
            },
          },
        },
        ...(message.tags
          ? {
              EmailTags: Object.entries(message.tags).map(([Name, Value]) => ({ Name, Value })),
            }
          : {}),
      });

      const signed = signRequest({
        method: 'POST',
        host,
        path: PATH,
        body,
        region: config.region,
        service: SERVICE,
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
        sessionToken: config.sessionToken,
        now: clock(),
        extraHeaders: { 'content-type': 'application/json' },
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

      try {
        const response = await fetch(signed.url, {
          method: 'POST',
          headers: signed.headers,
          body: signed.body,
          signal: controller.signal,
        });

        const payload = (await response.json().catch(() => ({}))) as {
          MessageId?: string;
          message?: string;
          Message?: string;
        };

        if (!response.ok) {
          return {
            sent: false,
            provider: 'ses',
            error: `ses ${response.status}: ${payload.message ?? payload.Message ?? 'unknown error'}`,
            retryable: retryableStatus(response.status),
          };
        }

        return { sent: true, provider: 'ses', messageId: payload.MessageId ?? null };
      } catch (cause) {
        return {
          sent: false,
          provider: 'ses',
          error: cause instanceof Error ? cause.message : String(cause),
          retryable: true,
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
