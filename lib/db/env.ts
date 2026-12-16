import { z } from 'zod';

/**
 * Environment contract for the database layer. Parsed lazily so that a missing
 * service-role key never breaks a browser bundle or a build that does not need it.
 */

const PublicEnv = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: z.string().min(20),
});

const ServiceEnv = z.object({
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
});

export function publicEnv(): z.infer<typeof PublicEnv> {
  const parsed = PublicEnv.safeParse({
    // Next.js inlines NEXT_PUBLIC_* only for literal property access, so these
    // must be written out in full rather than read from a loop.
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  });
  if (!parsed.success) {
    throw new Error(
      `Supabase public env is missing or invalid: ${parsed.error.issues
        .map((i) => `${i.path.join('.')} ${i.message}`)
        .join('; ')}. Copy .env.example to .env.local and fill it in.`,
    );
  }
  return parsed.data;
}

export function serviceEnv(): z.infer<typeof ServiceEnv> {
  const parsed = ServiceEnv.safeParse({
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  });
  if (!parsed.success) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY is missing. It is required only for deliberate ' +
        'RLS-bypassing operations (seed, worker, admin RPCs).',
    );
  }
  return parsed.data;
}
