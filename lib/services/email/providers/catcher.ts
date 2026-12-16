import 'server-only';

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { EmailMessage, EmailProvider, SendOutcome } from '../types';
import { formatAddress } from '../types';

/**
 * The local catcher — the development provider.
 *
 * Writes each message to a file under `.mailbox/` and logs one line. Nothing
 * leaves the machine, which is the point: a dev run of the result worker must
 * not be one typo away from emailing six hundred real students.
 *
 * It is also what the E2E suite asserts against. A test that can read the actual
 * rendered email proves more than one that trusts a stubbed `send()` returned
 * true, so this is a real provider implementation, not a mock.
 */

export const DEFAULT_MAILBOX_DIR = '.mailbox';

function mailboxDir(): string {
  return resolve(process.cwd(), process.env.MAILBOX_DIR || DEFAULT_MAILBOX_DIR);
}

/** A filename that sorts chronologically and says who it was for. */
function filenameFor(message: EmailMessage, at: Date): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-');
  const who = message.to.email.replace(/[^A-Za-z0-9._-]/g, '_');
  const key = (message.idempotencyKey ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 24);
  return `${stamp}__${who}${key ? `__${key}` : ''}.json`;
}

export function createCatcherProvider(): EmailProvider {
  return {
    name: 'catcher',
    async send(message: EmailMessage): Promise<SendOutcome> {
      const at = new Date();
      const dir = mailboxDir();

      try {
        mkdirSync(dir, { recursive: true });
        const file = join(dir, filenameFor(message, at));

        writeFileSync(
          file,
          JSON.stringify(
            {
              to: formatAddress(message.to),
              toEmail: message.to.email,
              subject: message.subject,
              replyTo: message.replyTo ?? null,
              idempotencyKey: message.idempotencyKey ?? null,
              tags: message.tags ?? {},
              text: message.text,
              html: message.html,
              caughtAt: at.toISOString(),
            },
            null,
            2,
          ),
          'utf8',
        );

        console.log(
          JSON.stringify({
            ts: at.toISOString(),
            msg: 'email.caught',
            to: message.to.email,
            subject: message.subject,
            file,
          }),
        );

        return { sent: true, provider: 'catcher', messageId: file };
      } catch (cause) {
        // A catcher that cannot write is a broken dev environment, not a bounced
        // email — report it as retryable so it shows up rather than vanishing.
        return {
          sent: false,
          provider: 'catcher',
          error: cause instanceof Error ? cause.message : String(cause),
          retryable: true,
        };
      }
    },
  };
}
