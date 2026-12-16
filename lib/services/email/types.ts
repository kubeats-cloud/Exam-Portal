/**
 * The transactional-email boundary (docs/BUILD-SPEC.md §11, §2).
 *
 * Deliberately tiny. Everything the result worker needs is "send this one
 * message and tell me whether it went", and keeping the interface that narrow is
 * what makes a local catcher a legitimate implementation rather than a mock.
 *
 * No type in this file imports anything, so the templates and the provider
 * contract can be unit-tested without a network, a key or a database.
 */

export interface EmailAddress {
  email: string;
  name?: string | undefined;
}

export interface EmailMessage {
  to: EmailAddress;
  subject: string;
  text: string;
  html: string;
  /**
   * Passed to providers that support it, so a retry at the provider's end does
   * not duplicate a send either. Our own ledger is the primary guarantee.
   */
  idempotencyKey?: string | undefined;
  replyTo?: string | undefined;
  /** Surfaces in the provider dashboard and in the local catcher's filename. */
  tags?: Record<string, string> | undefined;
}

export type SendOutcome =
  | { sent: true; provider: string; messageId: string | null }
  | {
      sent: false;
      provider: string;
      error: string;
      /** False for a permanent failure (a bad address, a rejected key). */
      retryable: boolean;
    };

export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<SendOutcome>;
}

/** Formats an address as a mail header value, quoting a name when needed. */
export function formatAddress(address: EmailAddress): string {
  if (!address.name) return address.email;
  // A display name containing a comma or a quote has to be quoted to stay one
  // address; an unescaped quote would split the header.
  const name = address.name.replace(/["\\]/g, '');
  return /[",<>@]/.test(name) ? `"${name}" <${address.email}>` : `${name} <${address.email}>`;
}
