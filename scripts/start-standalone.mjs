/**
 * Runs the `output: 'standalone'` build the way the Docker image does.
 *
 *   npm run start:standalone -- --port 3100
 *
 * `next start` does not serve the standalone output (it warns about exactly
 * this), so static assets must be copied next to the generated server first.
 * Using the same artefact locally as in production means the E2E suite tests
 * what actually ships.
 */
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { config as loadEnv } from 'dotenv';

// The standalone server does NOT read .env.local at runtime — only NEXT_PUBLIC_*
// values were inlined at build time. Server-side variables (REDIS_URL,
// SUPABASE_SERVICE_ROLE_KEY) must be injected, which is what the Docker image
// does with `-e`. Loading them here keeps local parity; without it the queue
// silently degrades to "no REDIS_URL configured" and auto-submit is never
// enqueued — the fail-soft path, which is easy to miss precisely because it
// does not break anything visibly.
loadEnv({ path: ['.env.local', '.env'], quiet: true });

const root = process.cwd();
const standalone = join(root, '.next', 'standalone');

if (!existsSync(standalone)) {
  console.error('✗ .next/standalone is missing. Run `npm run build` first.');
  process.exit(1);
}

cpSync(join(root, '.next', 'static'), join(standalone, '.next', 'static'), { recursive: true });
if (existsSync(join(root, 'public'))) {
  cpSync(join(root, 'public'), join(standalone, 'public'), { recursive: true });
}

const portFlag = process.argv.indexOf('--port');
const port = portFlag !== -1 ? process.argv[portFlag + 1] : (process.env.PORT ?? '3000');

const server = spawn(process.execPath, [join(standalone, 'server.js')], {
  stdio: 'inherit',
  env: { ...process.env, PORT: String(port), HOSTNAME: process.env.HOSTNAME ?? '0.0.0.0' },
});

server.on('exit', (code) => process.exit(code ?? 0));
process.on('SIGTERM', () => server.kill('SIGTERM'));
process.on('SIGINT', () => server.kill('SIGINT'));
