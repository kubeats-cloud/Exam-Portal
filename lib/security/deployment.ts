import 'server-only';

/**
 * Deployment-posture self-check (security-hardening pass, F-09).
 *
 * A handful of this platform's controls are only as strong as the environment
 * they run in. They cannot be proved by a test on a developer's machine, and
 * they are exactly the kind of thing that is forgotten once and then never
 * looked at again — so the server states its own posture out loud on first use,
 * and `docs/SECURITY-VERIFICATION.md` carries the same list as a pre-deploy
 * gate.
 *
 * ## Why this WARNS rather than refuses to start
 *
 * Refusing to boot is the right instinct and the wrong behaviour here. These
 * are not "the application cannot work" conditions; they are "the application
 * works and one control is weaker than it should be" conditions. A portal that
 * will not start at 08:55 because `STAFF_MFA_REQUIRED` is unset does not make
 * anyone safer — it makes someone delete the check.
 *
 * What it does instead is make the gap LOUD and MACHINE-READABLE:
 * `deploymentPosture()` is a pure function with a unit test, the warnings name
 * the variable and the consequence, and the deploy checklist is what actually
 * gates production.
 */

export type PostureSeverity = 'critical' | 'warning';

export interface PostureIssue {
  key: string;
  severity: PostureSeverity;
  message: string;
}

export interface PostureInput {
  nodeEnv: string | undefined;
  appBaseUrl: string | undefined;
  staffMfaRequired: string | undefined;
  artifactScanner: string | undefined;
  trustedProxyAck: string | undefined;
}

/**
 * The posture of one environment, as a list of what is weaker than it should
 * be. Pure: it takes the values and returns findings, so it is unit-testable
 * without touching `process.env`.
 *
 * Everything here is scoped to production. In development these settings are
 * deliberately relaxed and saying so on every `next dev` would train people to
 * ignore the output.
 */
export function deploymentPosture(input: PostureInput): PostureIssue[] {
  if ((input.nodeEnv ?? '').trim() !== 'production') return [];

  const issues: PostureIssue[] = [];
  const set = (value: string | undefined) => (value ?? '').trim() !== '';
  const on = (value: string | undefined) => (value ?? '').trim().toLowerCase() === 'true';

  if (!set(input.appBaseUrl)) {
    issues.push({
      key: 'APP_BASE_URL',
      severity: 'critical',
      message:
        'APP_BASE_URL is unset, so publicOrigin() falls through to the X-Forwarded-Host or Host ' +
        'header to build the SEB hash target, the OIDC redirect_uri and the phone capture link. ' +
        'Those headers are attacker-controlled. Set APP_BASE_URL to the public origin this ' +
        'portal is reached at.',
    });
  }

  if (!on(input.staffMfaRequired)) {
    issues.push({
      key: 'STAFF_MFA_REQUIRED',
      severity: 'critical',
      message:
        'STAFF_MFA_REQUIRED is not "true", so a staff account with no second factor can reach ' +
        'the admin, examiner and invigilator consoles with a password alone. An account that ' +
        'HAS a factor is still forced to use it; this is about accounts that have none.',
    });
  }

  if ((input.artifactScanner ?? 'local').trim().toLowerCase() !== 'clamav') {
    issues.push({
      key: 'ARTIFACT_SCANNER',
      severity: 'warning',
      message:
        'ARTIFACT_SCANNER is not "clamav", so uploaded answer files are checked by magic-byte ' +
        'inspection only. That refuses a renamed executable and an archive; it is not antivirus ' +
        'and has never claimed to be.',
    });
  }

  if (!on(input.trustedProxyAck)) {
    issues.push({
      key: 'TRUSTED_PROXY_ACK',
      severity: 'critical',
      message:
        'TRUSTED_PROXY_ACK is not "true". The login throttle keys on (account, IP) and reads the ' +
        'first entry of X-Forwarded-For, which any client can send. The reverse proxy in front ' +
        'of this app MUST OVERWRITE that header rather than appending to it, or the per-IP half ' +
        'of the throttle is bypassed by sending a different value each attempt. Set this to ' +
        '"true" once the proxy has been verified to overwrite it.',
    });
  }

  return issues;
}

/** Reads the live environment. */
export function currentPosture(): PostureIssue[] {
  return deploymentPosture({
    nodeEnv: process.env.NODE_ENV,
    appBaseUrl: process.env.APP_BASE_URL,
    staffMfaRequired: process.env.STAFF_MFA_REQUIRED,
    artifactScanner: process.env.ARTIFACT_SCANNER,
    trustedProxyAck: process.env.TRUSTED_PROXY_ACK,
  });
}

let reported = false;

/**
 * Logs the posture once per process.
 *
 * Idempotent, because this is called from a request path and a line per request
 * would bury it in exactly the log everyone greps.
 */
export function reportDeploymentPosture(): void {
  if (reported) return;
  reported = true;

  for (const issue of currentPosture()) {
    const label = issue.severity === 'critical' ? 'CRITICAL' : 'warning';
    console.error(`[security] ${label} ${issue.key}: ${issue.message}`);
  }
}
