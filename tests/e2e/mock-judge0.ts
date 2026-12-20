/**
 * The Judge0 stand-in, as a standalone process for the end-to-end run.
 *
 * Started by `global-setup.ts` on a FIXED port, because `playwright.config.ts`
 * has to write `JUDGE0_URL` into the application's environment before anything is
 * running — exactly as a deployment writes the address of the real, isolated
 * service it will never start itself.
 *
 * It wraps `tests/support/mock-judge0.ts`, which the integration suite drives
 * in-process. The application's own client code is unchanged and unaware: it
 * batches, polls and decodes against this socket precisely as it does against a
 * real Judge0.
 *
 * ## This is not a sandbox
 *
 * It executes nothing. It recognises the marker programs the fixtures use and
 * reports the verdict a correct implementation of each would earn. The real
 * sandbox is isolate inside the real `judge0/judge0` image, on the network in
 * `docker/docker-compose.yml` that publishes no port — see
 * `docs/PASS-12-VERIFICATION.md` §4 for why the end-to-end run does not pull it.
 */
import { createServer } from 'node:http';
import { startMockJudge0 } from '../support/mock-judge0';

const PORT = Number(process.env.MOCK_JUDGE0_PORT ?? 3197);
const CONTROL_PORT = Number(process.env.MOCK_JUDGE0_CONTROL_PORT ?? 3196);

async function main() {
  const mock = await startMockJudge0({ port: PORT });

  const control = createServer((request, response) => {
    if (request.url === '/_control/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, judge0: mock.baseUrl }));
      return;
    }
    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => control.listen(CONTROL_PORT, '127.0.0.1', resolve));

  console.log(`mock judge0 on ${mock.baseUrl} (control ${CONTROL_PORT})`);

  const stop = async () => {
    await mock.close();
    control.close();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

void main();
