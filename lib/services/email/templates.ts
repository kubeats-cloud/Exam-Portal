import type { EmailMessage } from './types';

/**
 * The result email.
 *
 * A pure function of its input — no clock, no environment, no database — so the
 * exact bytes a candidate receives can be asserted in a unit test. Everything
 * variable (the portal URL, the institution name) arrives as an argument.
 *
 * Content rules, which are not cosmetic:
 *   * The score is only ever rendered when `showScore` is true. An exam may
 *     release a result without a mark; the email must respect that, not work
 *     around it.
 *   * Nothing in here reveals a correct answer. The review lives behind a login,
 *     where the four gates in get_attempt_review() apply. Email is not a place
 *     to put an answer key.
 */

export interface ResultEmailInput {
  candidateName: string;
  examTitle: string;
  sessionName: string;
  reference: string;
  submittedAt: string | null;
  timezone: string;
  total: number | null;
  maxTotal: number;
  itemCount: number;
  answered: number;
  correct: number;
  sections: Array<{ title: string; score: number; maxMarks: number }>;
  showScore: boolean;
  showSectionBreakdown: boolean;
  /** Absolute URL of the portal's results page. */
  resultsUrl: string;
  institutionName: string;
  supportEmail?: string | undefined;
}

/** Minimal HTML escaping. Every interpolated value goes through this. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatInstant(iso: string | null, timeZone: string): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

/** Marks as a candidate reads them: 37 rather than 37.000, 37.5 rather than 37.500. */
export function formatMarks(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

export function percentOf(total: number | null, maxTotal: number): number | null {
  if (total === null || !Number.isFinite(maxTotal) || maxTotal <= 0) return null;
  return Math.round((total / maxTotal) * 1000) / 10;
}

export function renderResultEmail(
  input: ResultEmailInput,
): Pick<EmailMessage, 'subject' | 'text' | 'html'> {
  const when = formatInstant(input.submittedAt, input.timezone);
  const percent = percentOf(input.total, input.maxTotal);
  const showScore = input.showScore && input.total !== null;
  const showBreakdown = showScore && input.showSectionBreakdown && input.sections.length > 0;

  const subject = `Your result — ${input.examTitle}`;

  /* --- plain text ---------------------------------------------------------- */
  const textLines: string[] = [
    `Hello ${input.candidateName},`,
    '',
    `Your result for "${input.examTitle}"${input.sessionName ? ` (${input.sessionName})` : ''} has been released.`,
    '',
    `Reference:    ${input.reference}`,
    `Submitted:    ${when} (${input.timezone})`,
  ];

  if (showScore) {
    textLines.push(
      `Score:        ${formatMarks(input.total as number)} / ${formatMarks(input.maxTotal)}` +
        (percent === null ? '' : `  (${percent}%)`),
      `Attempted:    ${input.answered} of ${input.itemCount} questions`,
      `Fully correct: ${input.correct}`,
    );
  } else {
    textLines.push('', 'Your result is now available on the portal.');
  }

  if (showBreakdown) {
    textLines.push('', 'Section breakdown:');
    for (const section of input.sections) {
      textLines.push(`  ${section.title}: ${formatMarks(section.score)} / ${formatMarks(section.maxMarks)}`);
    }
  }

  textLines.push(
    '',
    `See the full result: ${input.resultsUrl}`,
    '',
    input.supportEmail
      ? `If anything here looks wrong, reply to this email or write to ${input.supportEmail}.`
      : 'If anything here looks wrong, contact your examination office.',
    '',
    input.institutionName,
  );

  /* --- html ---------------------------------------------------------------- */
  const e = escapeHtml;
  const rows: string[] = [
    `<tr><th align="left">Reference</th><td><code>${e(input.reference)}</code></td></tr>`,
    `<tr><th align="left">Submitted</th><td>${e(when)} <span style="color:#5d5d66">(${e(input.timezone)})</span></td></tr>`,
  ];

  if (showScore) {
    rows.push(
      `<tr><th align="left">Score</th><td><strong style="font-size:18px">${e(
        formatMarks(input.total as number),
      )} / ${e(formatMarks(input.maxTotal))}</strong>${
        percent === null ? '' : ` <span style="color:#5d5d66">(${percent}%)</span>`
      }</td></tr>`,
      `<tr><th align="left">Attempted</th><td>${input.answered} of ${input.itemCount}</td></tr>`,
      `<tr><th align="left">Fully correct</th><td>${input.correct}</td></tr>`,
    );
  }

  const breakdown = showBreakdown
    ? `<h3 style="font-size:15px;margin:24px 0 8px">Section breakdown</h3>
       <table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;width:100%">
         ${input.sections
           .map(
             (section) =>
               `<tr><td style="border-top:1px solid #d9d9de">${e(section.title)}</td>` +
               `<td align="right" style="border-top:1px solid #d9d9de">${e(
                 formatMarks(section.score),
               )} / ${e(formatMarks(section.maxMarks))}</td></tr>`,
           )
           .join('')}
       </table>`
    : '';

  const html = `<!-- result email -->
<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#16161a;max-width:560px">
  <p>Hello ${e(input.candidateName)},</p>
  <p>Your result for <strong>${e(input.examTitle)}</strong>${
    input.sessionName ? ` (${e(input.sessionName)})` : ''
  } has been released.</p>
  <table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;width:100%">
    ${rows.join('')}
  </table>
  ${breakdown}
  <p style="margin:24px 0">
    <a href="${e(input.resultsUrl)}"
       style="background:#1c4ed8;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">
      View your result
    </a>
  </p>
  <p style="color:#5d5d66;font-size:13px">
    ${
      input.supportEmail
        ? `If anything here looks wrong, reply to this email or write to ${e(input.supportEmail)}.`
        : 'If anything here looks wrong, contact your examination office.'
    }
  </p>
  <p style="color:#5d5d66;font-size:13px;margin-bottom:0">${e(input.institutionName)}</p>
</div>`;

  return { subject, text: textLines.join('\n'), html };
}

/* ---------------------------------------------------------------------------
 * The candidate welcome email (parity backlog §E #1)
 * ------------------------------------------------------------------------- */

/**
 * What a newly provisioned candidate is told.
 *
 * Pure, like the result email above and for the same reason: the exact bytes a
 * candidate receives can be asserted in a unit test, with no clock, no
 * environment and no database.
 *
 * ## The content rule that matters
 *
 * **It never carries a password.** `setPasswordUrl` is a single-use link the
 * worker mints from the auth server at send time, so the only credential in
 * flight is one that expires and can be used once. The temporary password an
 * administrator downloads in the credential file exists for the case this
 * email cannot cover — a deployment with no email provider, an external
 * candidate with no working address, a paper handed out in a hall.
 *
 * The address IS included, because it is the username and a candidate reading
 * this on a phone has no other way to know which of their addresses was
 * enrolled.
 */
export interface CandidateWelcomeEmailInput {
  candidateName: string;
  /** The address that is also the username. */
  email: string;
  institutionName: string;
  /** Absolute URL of the portal's sign-in page. */
  signInUrl: string;
  /** Single-use link to choose a password. Null when one could not be minted. */
  setPasswordUrl: string | null;
  supportEmail?: string | undefined;
}

export function renderCandidateWelcomeEmail(
  input: CandidateWelcomeEmailInput,
): Pick<EmailMessage, 'subject' | 'text' | 'html'> {
  const subject = `Your ${input.institutionName} examination account`;

  const textLines: string[] = [
    `Hello ${input.candidateName},`,
    '',
    `An examination account has been created for you at ${input.institutionName}.`,
    '',
    `Sign in at:   ${input.signInUrl}`,
    `Your username: ${input.email}`,
    '',
  ];

  if (input.setPasswordUrl) {
    textLines.push(
      'Choose your password using this link, which can be used once:',
      input.setPasswordUrl,
      '',
      'If the link has expired by the time you open it, use "Forgot password?" on the sign-in page.',
    );
  } else {
    textLines.push(
      'Your examination office will give you a temporary password separately.',
      'Change it from your profile once you have signed in.',
    );
  }

  textLines.push(
    '',
    'Sign in before your first examination to check that the account works — an',
    'examination is not the moment to discover a password problem.',
    '',
    input.supportEmail
      ? `Questions about this account: ${input.supportEmail}`
      : 'Questions about this account: contact your examination office.',
    '',
    input.institutionName,
  );

  const e = escapeHtml;

  const action = input.setPasswordUrl
    ? `<p style="margin:24px 0">
    <a href="${e(input.setPasswordUrl)}"
       style="background:#1c4ed8;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">
      Choose your password
    </a>
  </p>
  <p style="color:#5d5d66;font-size:13px">
    That link can be used once. If it has expired by the time you open it, use
    &ldquo;Forgot password?&rdquo; on the sign-in page.
  </p>`
    : `<p style="margin:24px 0">
    <a href="${e(input.signInUrl)}"
       style="background:#1c4ed8;color:#ffffff;padding:10px 18px;border-radius:8px;text-decoration:none;display:inline-block">
      Go to the sign-in page
    </a>
  </p>
  <p style="color:#5d5d66;font-size:13px">
    Your examination office will give you a temporary password separately.
    Change it from your profile once you have signed in.
  </p>`;

  const html = `<!-- candidate welcome email -->
<div style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5;color:#16161a;max-width:560px">
  <p>Hello ${e(input.candidateName)},</p>
  <p>An examination account has been created for you at <strong>${e(
    input.institutionName,
  )}</strong>.</p>
  <table cellpadding="6" cellspacing="0" border="0" style="border-collapse:collapse;width:100%">
    <tr><th align="left">Sign in at</th><td><a href="${e(input.signInUrl)}">${e(
      input.signInUrl,
    )}</a></td></tr>
    <tr><th align="left">Your username</th><td><code>${e(input.email)}</code></td></tr>
  </table>
  ${action}
  <p style="color:#5d5d66;font-size:13px">
    Sign in before your first examination to check that the account works &mdash; an
    examination is not the moment to discover a password problem.
  </p>
  <p style="color:#5d5d66;font-size:13px">
    ${
      input.supportEmail
        ? `Questions about this account: ${e(input.supportEmail)}`
        : 'Questions about this account: contact your examination office.'
    }
  </p>
  <p style="color:#5d5d66;font-size:13px;margin-bottom:0">${e(input.institutionName)}</p>
</div>`;

  return { subject, text: textLines.join('\n'), html };
}
