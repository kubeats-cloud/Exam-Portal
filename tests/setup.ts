import { config as loadEnv } from 'dotenv';

// Integration tests read the local Supabase credentials from .env.local.
loadEnv({ path: ['.env.local', '.env'], quiet: true });

// NODE_ENV is set by vitest; nothing to do here beyond loading env files.
