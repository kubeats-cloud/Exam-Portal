import { readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCsp, cspSources, STATIC_SECURITY_HEADERS } from '@/lib/security/headers';
import { deploymentPosture } from '@/lib/security/deployment';
import { safeRedirectTarget } from '@/lib/engine';

/**
 * Static guards for the security-hardening pass.
 *
 * Its companion, `tests/integration/security-posture.test.ts`, asks the live
 * database about grants and policies. This one polices the things that live in
 * the SOURCE: the content-security policy, the absence of HTML-injection and
 * code-execution sinks, and the redirect validator.
 *
 * Comments are stripped before scanning, so prose explaining a rule does not
 * trip the check for it — a trap this repository has fallen into twice
 * (`answer-key-containment` and the engine purity guard).
 */

const ROOT = process.cwd();

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[^\n]*?\/\/[^\n]*$/gm, (line) => {
    const index = line.indexOf('//');
    return index === -1 ? line : line.slice(0, index);
  });
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    if (['node_modules', '.next', '.git', 'dist', 'coverage'].includes(entry)) return [];
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return ['.ts', '.tsx'].includes(extname(full)) ? [full] : [];
  });
}

/**
 * Shipping code only.
 *
 * `__tests__` directories are excluded: a test that proves a hostile input is
 * refused has to contain the hostile input, and scanning them would make every
 * such proof a finding.
 */
const SHIPPED = ['app', 'lib', 'worker']
  .flatMap((dir) => sourceFiles(join(ROOT, dir)))
  .filter((file) => !file.split(sep).includes('__tests__'));

function shippedWith(pattern: RegExp): string[] {
  return SHIPPED.map((file) => relative(ROOT, file)).filter((rel) =>
    pattern.test(stripComments(readFileSync(join(ROOT, rel), 'utf8'))),
  );
}

/* ---------------------------------------------------------------------------
 * Content Security Policy
 * ------------------------------------------------------------------------- */

describe('content security policy', () => {
  const csp = buildCsp('TESTNONCE', 'https://example.supabase.co');

  /**
   * The finding this pass fixed. Until now the policy read
   * `script-src 'self' 'unsafe-inline'`, with a comment promising it would be
   * tightened "when the runner UI lands in Pass 3". It never was, and
   * `'unsafe-inline'` means any injected `<script>` executes — which is the
   * single thing a CSP exists to prevent.
   */
  it("script-src carries no 'unsafe-inline'", () => {
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src '));
    expect(scriptSrc).toBeDefined();
    expect(scriptSrc).not.toContain('unsafe-inline');
    expect(scriptSrc).not.toContain('unsafe-eval');
  });

  it('script-src is nonce-based with strict-dynamic', () => {
    expect(csp).toContain("script-src 'self' 'nonce-TESTNONCE' 'strict-dynamic'");
  });

  it.each([
    ["object-src 'none'", 'plugins are a script-execution path of their own'],
    ["frame-ancestors 'none'", 'clickjacking'],
    ["base-uri 'self'", 'a rewritten <base> redirects every relative script URL'],
    ["form-action 'self'", 'an injected form must not post credentials off-site'],
    ["default-src 'self'", 'everything not named falls back to same-origin'],
  ])('includes %s', (directive) => {
    expect(csp).toContain(directive);
  });

  /**
   * A local stack is not under *.supabase.co, so its origin has to be added
   * explicitly or every question figure and every realtime socket is blocked —
   * silently, because a blocked <img> still renders an element.
   */
  it('adds a self-hosted Supabase origin to img-src and connect-src', () => {
    const { img, connect } = cspSources('http://127.0.0.1:54321');
    expect(img).toContain('http://127.0.0.1:54321');
    expect(connect).toContain('http://127.0.0.1:54321');
    expect(connect).toContain('ws://127.0.0.1:54321');
  });

  it('does not widen for a hosted project already covered by the wildcard', () => {
    const { img } = cspSources('https://abcdefgh.supabase.co');
    expect(img.filter((source) => source.includes('abcdefgh'))).toEqual([]);
  });

  /**
   * Found by the E2E suite, not by review. `upgrade-insecure-requests` rewrites
   * http:// subresources to https://, which on a local or self-hosted stack
   * breaks every question figure — and a blocked <img> still renders an
   * element, so it looks like a broken picture rather than a policy decision.
   */
  it('omits upgrade-insecure-requests when a plain-http origin is allowed', () => {
    expect(buildCsp('N', 'http://127.0.0.1:54321')).not.toContain('upgrade-insecure-requests');
  });

  it('emits upgrade-insecure-requests when everything allowed is https', () => {
    expect(buildCsp('N', 'https://abcdefgh.supabase.co')).toContain('upgrade-insecure-requests');
  });

  /**
   * The development relaxation, pinned at both ends.
   *
   * React's dev build calls `eval()` and the dev server opens an HMR socket, so
   * `npm run dev` served a page that never hydrated — no handler fired anywhere
   * in the portal, and the E2E suite could not see it because it runs against
   * the production build. `dev` therefore defaults to FALSE and is asked for by
   * exactly one caller, under `NODE_ENV !== 'production'`.
   *
   * The assertion that matters is the first: the DEFAULT policy — the one a
   * deployment gets — has no `'unsafe-eval'` in it, whatever the dev branch does.
   */
  it("the default policy has no 'unsafe-eval', dev or not", () => {
    expect(buildCsp('N', 'https://abcdefgh.supabase.co')).not.toContain('unsafe-eval');
    expect(buildCsp('N', 'https://abcdefgh.supabase.co', {})).not.toContain('unsafe-eval');
    expect(buildCsp('N', 'https://abcdefgh.supabase.co', { dev: false })).not.toContain(
      'unsafe-eval',
    );
  });

  it("dev adds 'unsafe-eval' and the HMR socket, and nothing else", () => {
    const production = buildCsp('N', 'http://127.0.0.1:54321');
    const development = buildCsp('N', 'http://127.0.0.1:54321', { dev: true });

    expect(development).toContain("'unsafe-eval'");
    expect(development).toContain('ws://127.0.0.1:*');

    /* Every other directive is byte-identical. */
    const strip = (csp: string) =>
      csp
        .split('; ')
        .filter((d) => !d.startsWith('script-src ') && !d.startsWith('connect-src '))
        .join('; ');
    expect(strip(development)).toBe(strip(production));

    /* Still nonce-based: dev relaxes `eval`, never `unsafe-inline`. */
    expect(development).not.toContain('unsafe-inline;');
    const scriptSrc = development.split('; ').find((d) => d.startsWith('script-src '));
    expect(scriptSrc).toContain("'nonce-N'");
    expect(scriptSrc).not.toContain('unsafe-inline');
  });

  it('survives a malformed SUPABASE_URL without throwing', () => {
    expect(() => cspSources('not a url')).not.toThrow();
    expect(() => cspSources(undefined)).not.toThrow();
  });

  /**
   * Two `Content-Security-Policy` headers are INTERSECTED by the browser, so a
   * static fallback in next.config.ts beside the proxy's nonce policy would
   * mean no script runs at all. The CSP must come from exactly one place.
   */
  it('next.config.ts does not emit a Content-Security-Policy of its own', () => {
    const config = stripComments(readFileSync(join(ROOT, 'next.config.ts'), 'utf8'));
    expect(config).not.toContain('Content-Security-Policy');
    expect(config).not.toContain('script-src');
  });

  it('the static header set carries no CSP either', () => {
    expect(STATIC_SECURITY_HEADERS.map((h) => h.key)).not.toContain('Content-Security-Policy');
  });

  it.each([
    'X-Content-Type-Options',
    'X-Frame-Options',
    'Referrer-Policy',
    'Strict-Transport-Security',
    'Permissions-Policy',
    'Cross-Origin-Opener-Policy',
    'Cross-Origin-Resource-Policy',
  ])('the static header set includes %s', (key) => {
    expect(STATIC_SECURITY_HEADERS.map((h) => h.key)).toContain(key);
  });

  /**
   * The portal genuinely uses the camera (identity check, photo answer, phone
   * hand-off), so it is allowed on this origin — and everything it does not use
   * is denied, because an unused capability left on is one an injected script
   * can ask for.
   */
  it('Permissions-Policy allows camera on self and denies the rest', () => {
    const policy = STATIC_SECURITY_HEADERS.find((h) => h.key === 'Permissions-Policy')?.value ?? '';
    expect(policy).toContain('camera=(self)');
    for (const denied of ['microphone', 'geolocation', 'payment', 'usb']) {
      expect(policy).toContain(`${denied}=()`);
    }
  });

  /**
   * Every exit from the proxy must carry the policy — the SEB refusals and both
   * redirects as well as the ordinary pass-through. A redirect with no CSP is
   * the kind of hole an attacker finds before a reviewer does.
   */
  it('every NextResponse returned by the proxy is wrapped in withCsp', () => {
    const proxy = stripComments(readFileSync(join(ROOT, 'proxy.ts'), 'utf8'));
    const returns = proxy.match(/return\s+(?:withCsp\()?NextResponse\./g) ?? [];
    const unwrapped = returns.filter((line) => !line.includes('withCsp'));
    expect(unwrapped, 'a proxy exit returns a response with no CSP').toEqual([]);
    expect(returns.length).toBeGreaterThan(0);
  });

  it('the proxy sets the policy on the REQUEST headers too', () => {
    // This is how Next.js learns the nonce and stamps its own inline bootstrap
    // script. Without it the policy is correct and the application is blank.
    const proxy = stripComments(readFileSync(join(ROOT, 'proxy.ts'), 'utf8'));
    expect(proxy).toContain("requestHeaders.set('content-security-policy'");
    expect(proxy).toContain("requestHeaders.set('x-nonce'");
  });
});

/* ---------------------------------------------------------------------------
 * Injection sinks
 * ------------------------------------------------------------------------- */

describe('injection sinks', () => {
  /**
   * This application renders every question stem, every option and every
   * candidate answer as a React TEXT node, which React escapes. There is no
   * HTML sink anywhere, which is a stronger guarantee than sanitising one:
   * DOMPurify is a filter that can be misconfigured, and "no sink" cannot.
   *
   * If a rich-text renderer is ever added, this test fails — and the fix is to
   * sanitise server-side AND to add the file here deliberately, not to delete
   * the assertion.
   */
  it('no shipped file uses dangerouslySetInnerHTML or innerHTML', () => {
    expect(shippedWith(/dangerouslySetInnerHTML|\.innerHTML|outerHTML|insertAdjacentHTML/)).toEqual(
      [],
    );
  });

  it('no shipped file calls eval() or the Function constructor', () => {
    expect(shippedWith(/\beval\s*\(|new\s+Function\s*\(/)).toEqual([]);
  });

  /**
   * `javascript:` in an href is an HTML sink by another name.
   *
   * `artifacts/scan.ts` is allowed to contain the string because it is a
   * DENYLIST — the upload inspector refuses any image whose bytes carry active
   * content, and `javascript:` is one of the markers it looks for. Excluding it
   * by name keeps the guard pointed at URL construction rather than at the code
   * defending against it.
   */
  it('no shipped file builds a javascript: URL', () => {
    const offenders = shippedWith(/["'`]javascript:/).filter(
      (rel) => rel !== join('lib', 'services', 'artifacts', 'scan.ts').split('/').join(sep),
    );
    expect(offenders).toEqual([]);
  });

  /**
   * The engine is pure and must not grow a way to reach the network or the
   * filesystem; the purity suite covers that. This is the narrower security
   * claim: a user-authored regular expression (Pass 15) is compiled in exactly
   * one place, which is the place that screens it first.
   */
  it('RegExp is constructed from authored input only in the screened helper', () => {
    const offenders = shippedWith(/new RegExp\(/).filter(
      (rel) =>
        rel !== join('lib', 'engine', 'question-types', 'fill-in-blank.ts').split('/').join(sep),
    );
    /*
      `fill-in-blank.ts` is the ONLY shipped file that compiles a pattern, and
      it screens the pattern first (`screenBlankPattern`) and caps the input it
      is matched against. A new entry here means somebody is compiling a string
      at runtime somewhere else, which needs the same two protections — so it
      should be a deliberate edit to this list, not a silent addition.
    */
    expect(offenders).toEqual([]);
  });
});

/* ---------------------------------------------------------------------------
 * Redirects
 * ------------------------------------------------------------------------- */

describe('redirect safety', () => {
  /**
   * F-01. `app/login/page.tsx` used a bare `startsWith('/')`, which ACCEPTS a
   * protocol-relative `//evil.test` — the exact bypass a comment in
   * lib/contracts/sso.ts already warned about. Nothing was exploitable through
   * it because every downstream validator refused the value, but a weak check
   * upstream of strong ones is how the strong ones get relaxed.
   */
  it.each([
    '//evil.test',
    '//evil.test/path',
    '/\\evil.test',
    'https://evil.test',
    'http://evil.test',
    'javascript:alert(1)',
    '',
    '   ',
  ])('safeRedirectTarget refuses %p', (hostile) => {
    expect(safeRedirectTarget(hostile, '/fallback')).toBe('/fallback');
  });

  it.each(['/student', '/student/results', '/examiner/exams?tab=live'])(
    'safeRedirectTarget keeps %p',
    (good) => {
      expect(safeRedirectTarget(good, '/fallback')).toBe(good);
    },
  );

  /**
   * One validator, used everywhere. A second hand-rolled path check is how the
   * two come to disagree — which is exactly what F-01 was.
   */
  it('no shipped file hand-rolls a redirect check with startsWith', () => {
    const offenders = shippedWith(/startsWith\(['"]\/['"]\)/).filter(
      (rel) =>
        // The validator itself, which follows it with the // and /\ checks.
        rel !== join('lib', 'engine', 'sso', 'provisioning.ts').split('/').join(sep) &&
        // Zip path-traversal defence: a different rule for a different threat.
        rel !== join('lib', 'services', 'imports', 'zip.ts').split('/').join(sep),
    );
    expect(offenders, 'use safeRedirectTarget() or RelativePath instead').toEqual([]);
  });
});

/* ---------------------------------------------------------------------------
 * Deployment posture
 * ------------------------------------------------------------------------- */

describe('deployment posture', () => {
  const PRODUCTION = {
    nodeEnv: 'production',
    appBaseUrl: 'https://exams.example.edu',
    staffMfaRequired: 'true',
    artifactScanner: 'clamav',
    trustedProxyAck: 'true',
  };

  it('a fully configured production deployment reports nothing', () => {
    expect(deploymentPosture(PRODUCTION)).toEqual([]);
  });

  it('says nothing outside production', () => {
    expect(deploymentPosture({ ...PRODUCTION, nodeEnv: 'development', appBaseUrl: undefined })).toEqual(
      [],
    );
  });

  it.each([
    ['appBaseUrl', 'APP_BASE_URL', 'critical'],
    ['staffMfaRequired', 'STAFF_MFA_REQUIRED', 'critical'],
    ['trustedProxyAck', 'TRUSTED_PROXY_ACK', 'critical'],
    ['artifactScanner', 'ARTIFACT_SCANNER', 'warning'],
  ])('flags a missing %s as %s', (field, key, severity) => {
    const issues = deploymentPosture({ ...PRODUCTION, [field]: undefined });
    const found = issues.find((issue) => issue.key === key);
    expect(found, `${key} must be reported`).toBeDefined();
    expect(found?.severity).toBe(severity);
  });

  /**
   * The message has to name the consequence, not just the variable. A warning
   * that says "set TRUSTED_PROXY_ACK" teaches nobody why, and the why is the
   * whole reason the item is on the deploy checklist.
   */
  it('the trusted-proxy warning says the proxy must OVERWRITE the header', () => {
    const issues = deploymentPosture({ ...PRODUCTION, trustedProxyAck: 'false' });
    const message = issues.find((issue) => issue.key === 'TRUSTED_PROXY_ACK')?.message ?? '';
    expect(message).toMatch(/OVERWRITE/);
    expect(message).toMatch(/X-Forwarded-For/i);
  });
});
