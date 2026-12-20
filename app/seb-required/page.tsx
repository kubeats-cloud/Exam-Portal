import Link from 'next/link';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { describeSebRequirement, resolveSebSettings } from '@/lib/engine';
import { ExamBrandBar } from '@/app/_components/brand';

export const metadata = {
  title: 'Safe Exam Browser required · KU Exam360',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

/**
 * Where the proxy sends a candidate whose exam requires Safe Exam Browser and
 * whose request did not carry a valid key (Pass 11, BUILD-SPEC §14).
 *
 * ## Why this route is OUTSIDE the gated paths
 *
 * `gatedAttemptId()` deliberately does not match `/seb-required`, because a page
 * explaining that the browser was refused has to be reachable by the browser that
 * was refused. A refusal that redirects into another refusal is a loop, and a
 * candidate in a loop calls the invigilator, who calls the helpdesk.
 *
 * It is still a signed-in page under the student group's own session — it just is
 * not SEB-gated — so a stranger cannot read an exam's instructions from it.
 */
export default async function SebRequiredPage({
  searchParams,
}: {
  searchParams: Promise<{ attempt?: string; reason?: string }>;
}) {
  const { attempt, reason } = await searchParams;

  /**
   * The exam's own wording, when the attempt can be identified.
   *
   * Read through the attempt's own policy rather than hardcoded, because an
   * institution that distributes its `.seb` files from a shared drive needs to
   * say so here — `download_note` is that sentence. A candidate who arrived
   * without a usable attempt id still gets the generic instruction.
   */
  let lines = describeSebRequirement(resolveSebSettings(null));

  if (attempt && Uuid.safeParse(attempt).success) {
    const supabase = await createClient();
    const { data } = await supabase.rpc('attempt_seb_requirement', { p_attempt_id: attempt });
    const row = (data ?? {}) as {
      downloadNote?: string;
      quitPasswordSet?: boolean;
      allowJsApi?: boolean;
    };

    lines = describeSebRequirement(
      resolveSebSettings({
        require_seb: true,
        download_note: row.downloadNote ?? '',
        quit_password_set: row.quitPasswordSet ?? false,
        allow_js_api: row.allowJsApi ?? true,
      }),
    );
  }

  /**
   * The reason is shown only when it points at OUR misconfiguration.
   *
   * `no_keys_configured` means the exam requires SEB and nobody set a key, which
   * a candidate can do nothing about and an invigilator can — so it is said
   * plainly. `hash_mismatch` usually means the lab's SEB was upgraded past the
   * stored Browser Exam Key, which is likewise not the candidate's doing. Any
   * other reason resolves to the ordinary instruction: open the configuration.
   */
  const staffProblem = reason === 'no_keys_configured' || reason === 'hash_mismatch';

  return (
    <main className="shell" style={{ maxWidth: '40rem' }} data-testid="seb-required">
      <ExamBrandBar />
      <div className="topbar">
        <h1>Safe Exam Browser is required</h1>
      </div>

      <section className="card">
        <ul>
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>

        {staffProblem ? (
          <p className="alert" role="alert" data-testid="seb-staff-problem">
            {reason === 'no_keys_configured'
              ? 'This exam has not been given a Safe Exam Browser key yet, so no computer can be ' +
                'admitted to it. Tell the invigilator — this is an exam setup problem, not a ' +
                'problem with your machine.'
              : 'Safe Exam Browser sent a key this server could not verify. This usually means ' +
                'the lab was upgraded after the exam was set up. Tell the invigilator.'}
          </p>
        ) : null}

        <p className="muted" data-testid="seb-reason" data-reason={reason ?? 'none'}>
          Your answers so far are safe. Nothing you have already saved is affected by this.
        </p>

        <Link className="btn btn-secondary" href="/student">
          Back to my exams
        </Link>
      </section>
    </main>
  );
}
