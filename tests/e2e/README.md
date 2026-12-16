# End-to-end tests (Playwright)

Added in **Pass 3**, when there is a runner to drive. Two scenarios are
mandatory per docs/BUILD-SPEC.md §13:

- **offline drop** — the IndexedDB outbox replays every queued response on reconnect;
- **timeout auto-submit** — the delayed BullMQ job finalises an abandoned attempt
  and the client shows "submitted at HH:MM".

Pass 0's equivalent smoke check is `npm run smoke:login`, which exercises login,
role gating and the audit trail over real HTTP.

**Pass 4** added `results.spec.ts`: a full pilot — sit, submit, the real worker
grades, the result is held, an examiner releases it, and the email is read back
off disk — plus the automatic path where nobody clicks anything.

**Pass 5** added the integrity exit checks:

- `integrity.spec.ts` — a candidate exceeding the exam's warning allowance is
  suspended and submitted **server-side**, with the count surviving a reload and
  the deliberate wiping of `localStorage`, `sessionStorage` and IndexedDB; an
  invigilator then reopens the attempt from the live board and the candidate
  resumes on a new deadline. A second describe proves one candidate has one live
  exam session: a second sign-in takes the paper over and the first window's
  saves are refused.
- `rate-limit.spec.ts` — login throttling is by **account + IP**. Every request
  in that spec comes from the same address, which is exactly a lab behind one
  NAT: the negative assertion (a second account is *not* locked out) is the one
  that matters.

Leaving the exam is simulated by dispatching a real `blur` on the window — what
Chrome raises when a candidate alt-tabs. Driving an OS-level tab switch from a
headless browser is not reliable, and the thing under test is what the SERVER
does with the report, which every assertion checks against the database.

**Pass 6** added `pdf-import.spec.ts`: an examiner uploads a sample PDF question
bank through the real form, the real worker parses it off the real queue, the
review screen shows every question in the runner's own renderer, an edit is made
and confirmed into versioned questions — with the database asserted empty at
every step before the confirm. Plus: a question whose answer the document never
stated blocks the import until the reviewer supplies it, and a scanned paper
shows the "enter them by hand" state with no confirm button at all.

The PDFs are built by `tests/fixtures/pdfs.ts`, which writes PDF 1.4 by hand so
the test data does not drag in a PDF *writer* the product has no use for — the
same decision `tests/fixtures/workbooks.ts` makes for XLSX.

**Pass 7** added `question-types.spec.ts`: a candidate sits an exam carrying a
matching question with a real uploaded figure and an ordering question, answers
both with keyboard-native controls, and every assertion about the answers is made
against the SERVER rather than the save chip.

The image assertion is `naturalWidth > 0`, not merely "an `<img>` is present".
That distinction found a real defect: the Pass 0 CSP allowed `img-src 'self'
data: blob:`, which silently blocked the 302 to the Storage origin — the element
still rendered, so the page looked right and the picture was simply missing.
`next.config.ts` now derives the Supabase origin from the environment and adds it
to `img-src`, with the reasoning written beside it.

**Pass 8** added `manual-grading.spec.ts`, the longest scenario in the suite
because it is the only one with two humans in it. A candidate sits an exam
carrying an essay, a photo answer, a file answer and one MCQ; types the essay
against a live word count; photographs the same answer **three ways**; uploads a
PDF; and submits. The attempt goes `NEEDS_MANUAL` with three queued tasks and no
result row at all. A second sign-in as the seeded `grader` marks all three
against the rubric, blind, and the combined total releases and reaches the
candidate's portal.

Three things about it are worth knowing before changing it:

- **The camera is real.** `playwright.config.ts` passes
  `--use-fake-device-for-media-stream`, so `getUserMedia` returns a synthetic
  stream that the runner genuinely draws to a canvas and uploads as a JPEG the
  server then sniffs, stores and scans. The spec waits for the component's own
  `data-ready` flag — set from `loadedmetadata`/`canplay` — rather than polling
  `videoWidth`, because polling a DOM property raced the stream attaching and
  failed only in the full run.
- **The phone is a second browser context with no cookies.** That is the point:
  the capture token is the entire authorisation, so a context carrying a session
  would prove nothing. The spec re-visits the URL after uploading and asserts the
  refusal.
- **The QR's URL comes from `APP_BASE_URL`,** which the webServer block sets. A
  standalone Node server binds `0.0.0.0`, so a URL derived from the request is
  `http://0.0.0.0:3100` — which is how the defect was found, the phone's `goto`
  failing with `ERR_ADDRESS_INVALID`.

If a Pass 8 assertion fails as a missing `data-*` attribute, rebuild first: the
webServer runs `start:standalone`, so the suite tests the last `npm run build`,
not the working tree.
