import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  formatMarks,
  percentOf,
  renderResultEmail,
  type ResultEmailInput,
} from '@/lib/services/email/templates';
import { formatAddress } from '@/lib/services/email/types';

/**
 * The result email.
 *
 * It is a pure function, so the exact bytes a candidate receives are assertable.
 * Two of these tests are not about formatting at all — they are the content
 * rules from docs/BUILD-SPEC.md §11:
 *
 *   * a score appears ONLY when the exam publishes one, and
 *   * no correct answer ever appears in an email.
 */

function input(overrides: Partial<ResultEmailInput> = {}): ResultEmailInput {
  return {
    candidateName: 'Asha Patel',
    examTitle: 'Engineering Physics I',
    sessionName: 'Morning batch',
    reference: 'A1B2C3D4E5F6',
    submittedAt: '2026-03-16T04:30:00.000Z',
    timezone: 'Asia/Kolkata',
    total: 37.5,
    maxTotal: 50,
    itemCount: 20,
    answered: 18,
    correct: 15,
    sections: [
      { title: 'Mechanics', score: 20, maxMarks: 25 },
      { title: 'Optics', score: 17.5, maxMarks: 25 },
    ],
    showScore: true,
    showSectionBreakdown: true,
    resultsUrl: 'https://exams.example.edu/student/results/abc',
    institutionName: 'Demo Institute of Technology',
    supportEmail: 'exams@example.edu',
    ...overrides,
  };
}

describe('renderResultEmail', () => {
  it('names the exam in the subject', () => {
    expect(renderResultEmail(input()).subject).toBe('Your result — Engineering Physics I');
  });

  it('carries the score, the reference and the counts', () => {
    const { text, html } = renderResultEmail(input());

    expect(text).toContain('37.5 / 50');
    expect(text).toContain('(75%)');
    expect(text).toContain('A1B2C3D4E5F6');
    expect(text).toContain('18 of 20 questions');
    expect(html).toContain('37.5 / 50');
    expect(html).toContain('A1B2C3D4E5F6');
  });

  it('renders the section breakdown', () => {
    const { text, html } = renderResultEmail(input());
    expect(text).toContain('Mechanics: 20 / 25');
    expect(text).toContain('Optics: 17.5 / 25');
    expect(html).toContain('Mechanics');
    expect(html).toContain('Optics');
  });

  it('omits the score entirely when the exam does not publish one', () => {
    const { text, html } = renderResultEmail(input({ showScore: false }));

    expect(text).not.toContain('37.5');
    expect(text).not.toContain('Score:');
    expect(html).not.toContain('37.5');
    // The email still tells them a result exists and where to find it.
    expect(text).toContain('available on the portal');
    expect(text).toContain('https://exams.example.edu/student/results/abc');
  });

  it('omits the breakdown when the exam suppresses it', () => {
    const { text } = renderResultEmail(input({ showSectionBreakdown: false }));
    expect(text).not.toContain('Section breakdown');
    expect(text).toContain('37.5 / 50');
  });

  it('omits the breakdown when the score itself is suppressed', () => {
    // A per-section score IS a score. Publishing the parts while suppressing the
    // whole would defeat the setting entirely.
    const { text } = renderResultEmail(
      input({ showScore: false, showSectionBreakdown: true }),
    );
    expect(text).not.toContain('Mechanics');
  });

  it('never carries a correct answer', () => {
    // Review lives behind a login, where four gates apply. An email has none of
    // them and is forwarded, printed and screenshotted.
    const rendered = renderResultEmail(input());
    const body = `${rendered.text}\n${rendered.html}`.toLowerCase();
    expect(body).not.toContain('correctoption');
    expect(body).not.toContain('answer key');
    expect(body).not.toContain('answerkey');
  });

  it('renders the submission time in the exam’s own zone', () => {
    // 04:30 UTC is 10:00 in Asia/Kolkata.
    expect(renderResultEmail(input()).text).toContain('10:00');
  });

  it('copes with a result that was never submitted on the clock', () => {
    const { text } = renderResultEmail(input({ submittedAt: null }));
    expect(text).toContain('Submitted:    —');
  });

  it('escapes a candidate name that looks like markup', () => {
    const { html } = renderResultEmail(input({ candidateName: '<script>alert(1)</script>' }));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('renders a zero and a negative total honestly', () => {
    expect(renderResultEmail(input({ total: 0 })).text).toContain('0 / 50');
    // Negative marking can produce one; a floor would be a lie about the mark.
    expect(renderResultEmail(input({ total: -3 })).text).toContain('-3 / 50');
  });

  it('falls back to a generic line without a support address', () => {
    const { text } = renderResultEmail(input({ supportEmail: undefined }));
    expect(text).toContain('contact your examination office');
  });
});

describe('template helpers', () => {
  it('formatMarks drops trailing zeros', () => {
    expect(formatMarks(37)).toBe('37');
    expect(formatMarks(37.5)).toBe('37.5');
    expect(formatMarks(1.3330001)).toBe('1.333');
  });

  it('percentOf rounds to one decimal and refuses to divide by zero', () => {
    expect(percentOf(37.5, 50)).toBe(75);
    expect(percentOf(1, 3)).toBe(33.3);
    expect(percentOf(5, 0)).toBeNull();
    expect(percentOf(null, 50)).toBeNull();
  });

  it('escapeHtml covers every character that could break out', () => {
    expect(escapeHtml(`<>&"'`)).toBe('&lt;&gt;&amp;&quot;&#39;');
  });
});

describe('formatAddress', () => {
  it('returns a bare address when there is no name', () => {
    expect(formatAddress({ email: 'a@b.test' })).toBe('a@b.test');
  });

  it('formats a simple name', () => {
    expect(formatAddress({ email: 'a@b.test', name: 'Asha' })).toBe('Asha <a@b.test>');
  });

  it('quotes a name containing a comma, so it stays one address', () => {
    expect(formatAddress({ email: 'a@b.test', name: 'Patel, Asha' })).toBe(
      '"Patel, Asha" <a@b.test>',
    );
  });

  it('strips quotes rather than letting them split the header', () => {
    expect(formatAddress({ email: 'a@b.test', name: 'As"ha' })).toBe('Asha <a@b.test>');
  });
});
