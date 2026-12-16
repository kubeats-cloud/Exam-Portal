import 'server-only';

import { z } from 'zod';
import type { EmailProvider } from './types';
import { createCatcherProvider } from './providers/catcher';
import { createResendProvider } from './providers/resend';
import { createSesProvider } from './providers/ses';

export * from './types';
export * from './templates';
export { signRequest, signingKey, canonicalRequest, amzDates, sha256Hex } from './sigv4';

/**
 * Picks the transactional provider from the environment (docs/BUILD-SPEC.md §11:
 * "a worker sends each student a result email through a transactional service").
 *
 * The important default is the one that is NOT configured: with no
 * EMAIL_PROVIDER set, a development or test run gets the local catcher. Sending
 * real mail must be a deliberate act, because the first time this is wrong it is
 * wrong six hundred times.
 *
 * In production the fallback is `none`, not `catcher`: a misconfigured prod
 * deployment should visibly fail to deliver rather than quietly write files into
 * a container nobody will ever read.
 */

const EmailEnv = z.object({
  EMAIL_PROVIDER: z.enum(['catcher', 'resend', 'ses', 'none']).optional(),
  EMAIL_FROM: z.string().trim().min(3).max(320).optional(),
  EMAIL_REPLY_TO: z.string().trim().max(320).optional(),
  RESEND_API_KEY: z.string().trim().min(8).optional(),
  SES_REGION: z.string().trim().min(2).max(32).optional(),
  AWS_REGION: z.string().trim().min(2).max(32).optional(),
  AWS_ACCESS_KEY_ID: z.string().trim().min(8).optional(),
  AWS_SECRET_ACCESS_KEY: z.string().trim().min(8).optional(),
  AWS_SESSION_TOKEN: z.string().trim().optional(),
});

export const DEFAULT_FROM = 'Exam Portal <exams@localhost>';

/** A provider that refuses to send, used when email is deliberately switched off. */
export function createNullProvider(reason: string): EmailProvider {
  return {
    name: 'none',
    async send() {
      return { sent: false, provider: 'none', error: reason, retryable: false };
    },
  };
}

export interface EmailSettings {
  provider: EmailProvider;
  from: string;
  replyTo: string | undefined;
  institutionName: string;
  /** Absolute base URL used to build the link in the email. */
  baseUrl: string;
  supportEmail: string | undefined;
}

export function emailSettings(): EmailSettings {
  const parsed = EmailEnv.safeParse(process.env);
  const env = parsed.success ? parsed.data : {};

  const from = env.EMAIL_FROM ?? DEFAULT_FROM;
  const replyTo = env.EMAIL_REPLY_TO && env.EMAIL_REPLY_TO.length > 0 ? env.EMAIL_REPLY_TO : undefined;

  const shared = {
    from,
    replyTo,
    institutionName: process.env.INSTITUTION_NAME || process.env.SEED_ORG_NAME || 'Exam Portal',
    baseUrl: (process.env.APP_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    supportEmail: process.env.SUPPORT_EMAIL || undefined,
  };

  const isProduction = process.env.NODE_ENV === 'production';
  const choice = env.EMAIL_PROVIDER ?? (isProduction ? 'none' : 'catcher');

  if (!parsed.success && env.EMAIL_PROVIDER !== undefined) {
    console.warn('[email] configuration is invalid; falling back to the local catcher');
  }

  switch (choice) {
    case 'resend': {
      if (!env.RESEND_API_KEY) {
        return {
          ...shared,
          provider: createNullProvider('EMAIL_PROVIDER=resend but RESEND_API_KEY is not set'),
        };
      }
      return {
        ...shared,
        provider: createResendProvider({ apiKey: env.RESEND_API_KEY, from, replyTo }),
      };
    }

    case 'ses': {
      const region = env.SES_REGION ?? env.AWS_REGION;
      if (!region || !env.AWS_ACCESS_KEY_ID || !env.AWS_SECRET_ACCESS_KEY) {
        return {
          ...shared,
          provider: createNullProvider(
            'EMAIL_PROVIDER=ses but SES_REGION/AWS_REGION, AWS_ACCESS_KEY_ID and ' +
              'AWS_SECRET_ACCESS_KEY are not all set',
          ),
        };
      }
      return {
        ...shared,
        provider: createSesProvider({
          region,
          accessKeyId: env.AWS_ACCESS_KEY_ID,
          secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
          sessionToken: env.AWS_SESSION_TOKEN,
          from,
          replyTo,
        }),
      };
    }

    case 'none':
      return {
        ...shared,
        provider: createNullProvider(
          'email delivery is switched off (set EMAIL_PROVIDER to catcher, resend or ses)',
        ),
      };

    case 'catcher':
    default:
      return { ...shared, provider: createCatcherProvider() };
  }
}
