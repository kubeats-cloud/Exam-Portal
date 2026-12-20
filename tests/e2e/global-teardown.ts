import { existsSync, readFileSync, rmSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';
import {
  FIXTURE_FILE,
  MAILBOX_DIR,
  MOCK_IDP_PID_FILE,
  MOCK_JUDGE0_PID_FILE,
  WORKER_PID_FILE,
} from './global-setup';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

/** Stops the worker and removes the exams the specs created. */
export default async function globalTeardown() {
  // --- worker ---------------------------------------------------------------
  if (existsSync(WORKER_PID_FILE)) {
    const pid = Number(readFileSync(WORKER_PID_FILE, 'utf8').trim());
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone; nothing to do.
    }
    rmSync(WORKER_PID_FILE, { force: true });
  }

  // --- the mock identity provider (Pass 11) ---------------------------------
  if (existsSync(MOCK_IDP_PID_FILE)) {
    const pid = Number(readFileSync(MOCK_IDP_PID_FILE, 'utf8').trim());
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
    rmSync(MOCK_IDP_PID_FILE, { force: true });
  }

  // --- the code execution stand-in (Pass 12) --------------------------------
  if (existsSync(MOCK_JUDGE0_PID_FILE)) {
    const pid = Number(readFileSync(MOCK_JUDGE0_PID_FILE, 'utf8').trim());
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
    rmSync(MOCK_JUDGE0_PID_FILE, { force: true });
  }

  // On Windows the npm wrapper leaves the tsx child behind.
  if (process.platform === 'win32') {
    const { spawnSync } = await import('node:child_process');
    spawnSync('taskkill', ['/F', '/IM', 'node.exe', '/FI', 'WINDOWTITLE eq worker*'], {
      stdio: 'ignore',
    });
  }

  // --- fixtures -------------------------------------------------------------
  if (!existsSync(FIXTURE_FILE)) return;

  const parsed = JSON.parse(readFileSync(FIXTURE_FILE, 'utf8')) as Record<string, unknown>;
  // `mailboxDir` is a string, not a fixture; everything else is one.
  const fixtures = Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, { examId: string; bankId: string; scheduleId: string }] =>
        typeof entry[1] === 'object' && entry[1] !== null && 'examId' in entry[1],
    ),
  );

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (url && key) {
    const service = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    for (const fixture of Object.values(fixtures)) {
      /**
       * The SCHEDULE is the one that matters: deleting it cascades to the
       * attempts, responses, grades and results of the shared demo candidate,
       * so the next run does not inherit this one's marks.
       *
       * The exam and the bank are attempted afterwards and expected to fail once
       * the version has been published — Pass 2 freezes a published version
       * precisely so it cannot be deleted out from under the candidates who sat
       * it. Nothing to report; the candidate data is gone, which is the point.
       */
      await service.from('schedules').delete().eq('id', fixture.scheduleId);
      await service.from('exams').delete().eq('id', fixture.examId);
      await service.from('question_banks').delete().eq('id', fixture.bankId);
    }
  }

  rmSync(FIXTURE_FILE, { force: true });
  // The caught result emails go with the exams that produced them.
  rmSync(MAILBOX_DIR, { recursive: true, force: true });
}
