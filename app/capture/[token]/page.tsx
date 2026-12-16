import { notFound } from 'next/navigation';
import { CaptureToken } from '@/lib/contracts';
import { resolveCaptureToken } from '@/lib/services/artifacts';
import { CapturePage } from './capture-page';

export const metadata = {
  title: 'Add a photo · Exam Portal',
  // A phone, held in a hand, in a hurry.
  viewport: 'width=device-width, initial-scale=1',
};
export const dynamic = 'force-dynamic';

/**
 * The mobile capture page (BUILD-SPEC §15.2, capture method 3).
 *
 * ## Why this route is outside the authenticated groups
 *
 * The candidate's phone has no session and must not acquire one: a second
 * sign-in is exactly what Pass 5's single-active-session rule invalidates, so
 * asking them to log in here would take their exam away from them on the machine
 * they are sitting it on. The page is therefore authorised by the BEARER
 * CAPABILITY in its own URL, verified server-side against a stored digest.
 *
 * It therefore lives at the TOP LEVEL of `app/`, beside `/login` and
 * `/no-access`, and not inside `(student)`: that group's layout calls
 * `requireGroup('student')`, which would redirect an unauthenticated phone
 * straight to the sign-in page. `groupForPath()` returns null for `/capture/…`,
 * so the proxy lets it through for the same reason.
 *
 * ## What it is allowed to know
 *
 * A question number, a question type, and how many photographs are already
 * attached. No name, no exam title, no attempt id, no other question. A token
 * that leaked would tell its finder that question 7 of some exam wants
 * photographs — which is the point of scoping it this tightly.
 */
export default async function CaptureRoute({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;

  const parsed = CaptureToken.safeParse(token);
  if (!parsed.success) notFound();

  const outcome = await resolveCaptureToken(parsed.data);

  if ('error' in outcome) {
    return (
      <main className="shell capture-shell" data-testid="capture-invalid">
        <h1>This link cannot be used</h1>
        <p className="alert" role="alert">
          {outcome.error}
        </p>
        <p className="muted">
          Go back to the exam on your computer and show the QR code again. A capture link works
          once and expires after a few minutes, which is what stops it being useful to anyone
          else.
        </p>
      </main>
    );
  }

  return <CapturePage token={parsed.data} session={outcome.resolved.view} />;
}
