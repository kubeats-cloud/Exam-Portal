import { z } from 'zod';

/** Shared leaf schemas. Keep these narrow — they are the vocabulary of every
 *  other contract in this folder. */

export const Uuid = z.uuid({ version: 'v4' }).or(z.uuid());

export const Email = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .pipe(z.email());

/** Matches supabase/config.jsonc: min 8 chars, lower + upper + digit. */
export const Password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128, 'Password must be at most 128 characters')
  .refine((v) => /[a-z]/.test(v), 'Password must contain a lowercase letter')
  .refine((v) => /[A-Z]/.test(v), 'Password must contain an uppercase letter')
  .refine((v) => /[0-9]/.test(v), 'Password must contain a digit');

export const NonEmptyText = z.string().trim().min(1).max(2000);

export const Slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Invalid slug');

/** A safe same-origin redirect target: a rooted path, never a full URL. */
export const RelativePath = z
  .string()
  .trim()
  .max(512)
  .regex(/^\/(?!\/)[A-Za-z0-9\-._~!$&'()*+,;=:@/%?#[\]]*$/, 'Invalid path');

export type Uuid = z.infer<typeof Uuid>;
export type Email = z.infer<typeof Email>;
