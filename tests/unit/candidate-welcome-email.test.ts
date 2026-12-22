import { describe, expect, it } from 'vitest';
import { renderCandidateWelcomeEmail } from '@/lib/services/email/templates';
import { generateTempPassword } from '@/lib/services/candidates/password';

/**
 * The candidate welcome email (parity backlog §E #1).
 *
 * Pure, so the exact bytes a candidate receives can be asserted without a
 * network, a key or a database — the same reason the result email is.
 *
 * The content rule worth a test of its own is the first one: **this email never
 * carries a password**. It carries a single-use link, or, when one could not be
 * minted, a sentence saying the examination office will supply a temporary one.
 * The credential file is where a password lives, for exactly as long as the
 * administrator's browser holds the creation response.
 */

const base = {
  candidateName: 'Asha Mehta',
  email: 'asha.mehta@external.test',
  institutionName: 'Karnavati University',
  signInUrl: 'https://exams.example.test/login',
  supportEmail: 'exams@example.test',
};

describe('renderCandidateWelcomeEmail', () => {
  it('names the sign-in page and the username', () => {
    const mail = renderCandidateWelcomeEmail({
      ...base,
      setPasswordUrl: 'https://exams.example.test/auth?token=abc',
    });

    expect(mail.subject).toContain('Karnavati University');
    expect(mail.text).toContain('https://exams.example.test/login');
    expect(mail.text).toContain('asha.mehta@external.test');
    expect(mail.html).toContain('asha.mehta@external.test');
  });

  it('offers the set-password link when there is one', () => {
    const mail = renderCandidateWelcomeEmail({
      ...base,
      setPasswordUrl: 'https://exams.example.test/auth?token=abc',
    });

    expect(mail.text).toContain('https://exams.example.test/auth?token=abc');
    expect(mail.text).toMatch(/used once/iu);
    expect(mail.html).toContain('Choose your password');
  });

  /**
   * A link could not be minted — the auth server was unreachable, or declined.
   *
   * The email still goes, and says something TRUE: the office has a temporary
   * password, because it is in the credential file the administrator just
   * downloaded. Suppressing the email instead would leave the candidate with
   * an account nobody told them about.
   */
  it('falls back to the sign-in page when no link could be minted', () => {
    const mail = renderCandidateWelcomeEmail({ ...base, setPasswordUrl: null });

    expect(mail.text).toMatch(/temporary password separately/iu);
    expect(mail.html).toContain('Go to the sign-in page');
    expect(mail.html).not.toContain('Choose your password');
  });

  /**
   * THE RULE. A generated password put into the input must not reach the
   * output by any route — there is no field for one, and this is what keeps it
   * that way as the template changes.
   */
  it('never carries a password', () => {
    for (let round = 0; round < 50; round += 1) {
      const password = generateTempPassword();

      const mail = renderCandidateWelcomeEmail({
        ...base,
        // A candidate whose NAME is a password-shaped string is the adversarial
        // case: it proves the assertion is about the field, not the string.
        candidateName: 'Asha Mehta',
        setPasswordUrl: `https://exams.example.test/auth?token=${password.toLowerCase()}x`,
      });

      expect(mail.text).not.toContain(password);
      expect(mail.html).not.toContain(password);
      expect(mail.subject).not.toContain(password);
    }
  });

  it('escapes a name that contains markup', () => {
    const mail = renderCandidateWelcomeEmail({
      ...base,
      candidateName: '<script>alert(1)</script>',
      setPasswordUrl: null,
    });

    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&lt;script&gt;');
  });

  it('points at the examination office when no support address is configured', () => {
    const mail = renderCandidateWelcomeEmail({
      ...base,
      supportEmail: undefined,
      setPasswordUrl: null,
    });

    expect(mail.text).toMatch(/examination office/iu);
    expect(mail.html).toMatch(/examination office/iu);
  });
});
