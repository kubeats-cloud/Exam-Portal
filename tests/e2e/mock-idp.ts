/**
 * The mock identity provider, as a standalone process for the end-to-end run.
 *
 * Started by `global-setup.ts` on a FIXED port, because `playwright.config.ts`
 * has to name the issuer in the app's environment before anything is running —
 * the application reads its provider registry from the environment at request
 * time, exactly as it will read a real university's.
 *
 * It wraps `tests/support/mock-oidc.ts` (which the integration suite drives
 * in-process) and adds one control endpoint, so a spec can say who the next login
 * returns:
 *
 *   POST /_control/user   { sub, email, emailVerified, name, groups }
 *
 * That endpoint is why this is a test-only file in a test-only directory: it is
 * an "impersonate anybody" button, and the reason there is no flag anywhere in
 * the application that could turn one on.
 *
 * ## Why the mock binds the fixed port itself
 *
 * The first version listened on an ephemeral port and forwarded the fixed one to
 * it. Every login was then refused with `issuer_mismatch` — correctly: an ID
 * token's `iss` is the signing server's own origin, so the token said
 * `127.0.0.1:20566` while the application had been told to expect
 * `127.0.0.1:3199`. The issuer cannot be proxied, so the mock takes the port.
 */
import { createServer } from 'node:http';
import { startMockOidc, type MockOidcUser } from '../support/mock-oidc';

const PORT = Number(process.env.MOCK_IDP_PORT ?? 3199);
const CONTROL_PORT = Number(process.env.MOCK_IDP_CONTROL_PORT ?? 3198);

async function main() {
  const mock = await startMockOidc({
    clientId: process.env.MOCK_IDP_CLIENT_ID ?? 'exam-portal-e2e',
    clientSecret: process.env.MOCK_IDP_CLIENT_SECRET ?? 'e2e-secret',
    port: PORT,
    user: {
      sub: 'e2e-student-1',
      email: 'e2e.student@university.test',
      emailVerified: true,
      name: 'Esha E2E',
      groups: [],
    },
  });

  const control = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/_control/user') {
      let raw = '';
      request.on('data', (chunk) => {
        raw += String(chunk);
      });
      request.on('end', () => {
        try {
          mock.setUser(JSON.parse(raw) as MockOidcUser);
          response.writeHead(204);
        } catch {
          response.writeHead(400);
        }
        response.end();
      });
      return;
    }

    if (request.method === 'GET' && request.url === '/_control/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ issuer: mock.issuer }));
      return;
    }

    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve) => control.listen(CONTROL_PORT, '127.0.0.1', resolve));

  console.log(
    JSON.stringify({
      msg: 'mock-idp.ready',
      issuer: mock.issuer,
      control: `http://127.0.0.1:${CONTROL_PORT}`,
    }),
  );

  const shutdown = () => {
    control.close();
    void mock.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((cause: unknown) => {
  console.error('[mock-idp] failed to start', cause);
  process.exit(1);
});
