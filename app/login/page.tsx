import { LoginForm } from './login-form';
import { providerViews } from '@/lib/services/sso';
import { safeRedirectTarget } from '@/lib/engine';
import { BRAND_ASSETS, BRAND_TEXT, NaacBadge } from '@/app/_components/brand';

export const metadata = { title: 'Sign in' };

/** What a failed institutional login is allowed to say on this page. */
const SSO_MESSAGES: Record<string, string> = {
  failed:
    'That institutional sign-in could not be completed. Please try again, or sign in with your ' +
    'email and password.',
  already_linked:
    'That institutional account is already linked to a different portal user. Ask an ' +
    'administrator to unlink it before signing in this way.',
};

/**
 * What the campus panel says about the portal.
 *
 * Claims about the PRODUCT, all of which the preceding passes actually built —
 * no marketing the software does not back up.
 */
const ASSURANCES = [
  'Role-based workspaces for every exam duty',
  'Eleven question types, auto- and hand-marked',
  'Proctored and non-proctored sittings',
  'Live invigilation with server-owned timing',
  'Works on campus and online, on any device',
];

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;

  /**
   * Security pass, F-01. This used to be `raw.startsWith('/')`, which ACCEPTS a
   * protocol-relative `//evil.test` — the exact bypass `lib/contracts/sso.ts`
   * already warns about in a comment three files away.
   *
   * Nothing was exploitable through it: `LoginInput.redirectTo` is
   * `RelativePath` (which refuses `//`), and the SSO start route runs the same
   * `safeRedirectTarget()` used here. But this page was the weakest check on
   * the path, and a weak check upstream of strong ones is how the strong ones
   * come to be relaxed "because the page already filtered it".
   *
   * One validator now, shared with the engine, so there is a single answer to
   * "is this a safe place to send someone".
   */
  const raw = params.redirectTo;
  const safe = safeRedirectTarget(typeof raw === 'string' ? raw : null, '');
  const redirectTo = safe === '' ? undefined : safe;

  /**
   * Pass 11. The institutional sign-in buttons.
   *
   * Read on the SERVER from the provider registry, which is environment
   * configuration — so a deployment with no identity provider renders nothing
   * extra and the page is unchanged from Pass 0. Only the slug and the label
   * reach the browser; the issuer, the client id and the secret do not.
   */
  const providers = providerViews();

  /**
   * The reason, looked up rather than reflected.
   *
   * The callback puts a short code in the query string and this maps it to a
   * sentence. Rendering the identity provider's own error text here would be
   * reflecting attacker-influenced content on the login page, which is the last
   * place to do it.
   */
  const ssoRaw = params.sso;
  const ssoMessage =
    typeof ssoRaw === 'string' ? (SSO_MESSAGES[ssoRaw] ?? SSO_MESSAGES.failed) : null;

  return (
    <div className="auth-layout">
      {/*
        Pass 14. The campus panel.

        Hidden below 62rem by CSS, not dropped from the markup: the sign-in form
        is the only thing a phone needs here, and a decorative column that
        pushes it below the fold is a worse first screen than no column at all.
      */}
      <aside className="auth-aside">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="hero-media" src={BRAND_ASSETS.campus} alt="" aria-hidden="true" />
        <h2>Secure. Reliable. University exams.</h2>
        <p>
          Conduct, invigilate and mark {BRAND_TEXT.institution} examinations — in the lab and
          online.
        </p>
        <ul className="auth-points">
          {ASSURANCES.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </aside>

      <main className="auth-main">
        <div className="auth-panel">
          <div className="auth-brand">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              className="brand-logo"
              src={BRAND_ASSETS.logo}
              alt=""
              aria-hidden="true"
              width={42}
              height={42}
            />
            <span className="brand-words">
              <span className="brand-name">{BRAND_TEXT.portal}</span>
              <span className="brand-sub">{BRAND_TEXT.product}</span>
            </span>
          </div>

          <h1 style={{ margin: '0 0 0.35rem', fontSize: '1.5rem' }}>Sign in to your account</h1>
          <p className="muted" style={{ margin: '0 0 1.5rem' }}>
            Use your {BRAND_TEXT.institution} email address to continue.
          </p>

          {ssoMessage ? (
            <p className="alert" role="alert" data-testid="sso-error">
              {ssoMessage}
            </p>
          ) : null}

          {/* The form is a thin client component: it collects input and posts to
              /api/v1/auth/login. No auth logic lives in the component. */}
          <LoginForm redirectTo={redirectTo} />

          {providers.length > 0 ? (
            <div data-testid="sso-providers">
              <p className="or-rule">or</p>
              <div className="sso-provider-list">
                {providers.map((provider) => (
                  <a
                    key={provider.slug}
                    className="btn btn-secondary"
                    data-testid={`sso-start-${provider.slug}`}
                    href={`/api/v1/auth/sso/start?provider=${encodeURIComponent(provider.slug)}${
                      redirectTo ? `&redirectTo=${encodeURIComponent(redirectTo)}` : ''
                    }`}
                  >
                    {provider.label}
                  </a>
                ))}
              </div>
              <p className="muted" style={{ marginBottom: 0 }}>
                You will be taken to your institution to sign in, and brought straight back.
              </p>
            </div>
          ) : null}

          <div style={{ marginTop: '2rem' }}>
            <NaacBadge />
          </div>
        </div>
      </main>
    </div>
  );
}
