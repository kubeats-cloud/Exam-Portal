# Candidate provisioning, and two import fixes

Three pieces of work: a small UI defect on the import screen, a diagnosis and
hardening of the PDF-assisted path, and parity backlog **§E #1** — candidate
accounts created from the administrator console.

No RLS policy was weakened, no existing grant widened, and no authorisation
moved out of Postgres. Migration `0022` is the only schema change.

---

## 0. The diagnosis, first

Both import complaints turned out to be about the same screen, and neither was
what the report said on its face.

### "Excel can't be chosen — the picker only shows PDFs"

**Not a broken `accept`.** `/admin/import` renders two upload panels, and until
this pass they were headed:

| | heading |
| --- | --- |
| spreadsheet | **1 · Upload** — with a small field label "CSV or XLSX file" |
| document | **Import from a document or a QTI package** |

The first reads as a numbered step in a flow, the second as the feature. A
tester scanning for the import control went to the second, opened its picker,
and found it offering `.pdf`, `.txt`, `.zip` and `.xml` — which is correct for
that control and exactly the symptom reported. The spreadsheet input's
`accept=".csv,.xlsx"` was there the whole time, two panels up.

There is a second, smaller contribution: an extension-only `accept` collapses to
a single unnamed "Custom Files" filter in the Windows and macOS open dialogs, so
even a reader in the right panel is not *told* that Excel is welcome.

**Fixed as:**

* the headings now name the file each panel takes — **Structured spreadsheet
  (CSV / Excel)** and **PDF-assisted import (PDF, Q&A document or QTI
  package)** — each with a one-line subtitle saying what it is for;
* both `accept` lists now carry media types as well as extensions, so the dialog
  describes the formats it is offering;
* the PDF panel says, under its own picker, that a spreadsheet goes in the panel
  above;
* the screen's intro note opens "**Two ways in**" instead of "Three routes in"
  (the QTI package shares the document panel, so there were never three
  controls);
* the spreadsheet panel's steps lost their "1 ·", "2 ·", "3 ·" numbering, which
  was what made it read as the page's flow rather than as one of two choices;
* the spreadsheet controls gained `data-testid`s (`import-bank`, `import-file`,
  `import-preview`, `import-commit`, `import-committed`) — there were none, so
  nothing could drive that panel.

**Verified in a browser, signed in as `admin`:** both templates download
(`template.xlsx` 21 264 bytes, `template.csv` 1 172 bytes), and a CSV and an
XLSX each went upload → dry run → commit, writing 2 and 1 questions
respectively into a fresh bank.

### "A PDF uploaded but produced no questions"

Three candidate causes were on the table — refused at the picker, parsed to
zero, or errored. Driving the parser directly over three documents settles it:

| document | outcome |
| --- | --- |
| scanned (image-only) | `unparseable` — "this PDF has no text layer — the pages are a picture…" |
| prose with no numbering | read fine (280 chars), **0 questions** |
| a numbered paper | read fine, **4 questions** |

So: **(b) parsed, and found zero questions.** The backend was never silent — it
writes `unparseable` with a reason — but three things made it *look* silent:

1. **The waiting screen said nothing useful for four minutes.** With no worker
   and no Redis the draft stays `queued`, and the panel showed only "Waiting to
   be read…" until a 4-minute give-up threshold. Nobody watches a page for four
   minutes before concluding a feature is broken.
2. **The refusal described what was missing and never what present looks like.**
   The conventions `pdf-structure.ts` recognises lived only in its regular
   expressions; there was no sample, no on-screen help and no documentation.
3. **A real PDF can legitimately miss them by one character.** A PDF does not
   store spaces — a space is a horizontal *gap*, reconstructed from a threshold
   — so a paper typeset tightly comes back as `1.What is the capital of India?`,
   and `QUESTION_START` required whitespace after the separator.

**Fixed as:**

* `QUESTION_START` and `OPTION_LINE` make the space optional **before a
  letter**. `1.What is…` and `(A)Delhi` now parse; `12.5 kg of sodium` still
  does not become question 12 with the stem "5 kg of sodium", because a decimal
  point is always followed by a digit and a question stem never is. Four unit
  tests, including both refusals.
* The zero-questions refusal now carries **evidence** — pages, characters and
  the first line it read — so "did you open my document at all?" is answerable,
  followed by the three conventions and a pointer to the sample.
* The waiting screen has **two thresholds**: at 20 s it says it is still
  waiting, at 90 s it says plainly that the import worker is probably not
  running and names `npm run worker:start`. (It was one, at four minutes.)
* The review screen is labelled **"Step 2 of 2 — the file is uploaded; this is
  where you check it"**, and its "could not be read" panel now offers the sample
  download as its first route out.

### The expected PDF structure

Written down in three places that cannot drift apart, because they are one
list: `lib/contracts/import-sample.ts` holds the lines and the rules, the upload
screen renders them, and `/api/v1/imports/sample` turns the same lines into a
downloadable **PDF** or **text document**.

```
SAMPLE QUESTION PAPER

1. What is the capital of India? [4 marks]
(A) Delhi
(B) Mumbai
(C) Kolkata
(D) Chennai
Answer: A

2. Which gas do plants absorb during photosynthesis?
(A) Oxygen
...

Answer Key
2. B
3. C
4. B
```

| rule | detail |
| --- | --- |
| Number every question | `1.`, `1)`, `Q1.` or `Question 7:` — a number, a separator, then the text. A line with no number starts nothing. |
| One option per line, lettered | `(A) Delhi`, `A. Delhi` or `A) Delhi`, running A, B, C with no gaps. Four options on one line are one option. |
| State the answer | `Answer: A` under the question, **or** an `Answer Key` heading at the end with `1. A` lines. A question whose answer the document never states is flagged and blocks the import until a human chooses — it is never guessed. |
| Marks are optional | `[4 marks]` at the end of a stem is read, and removed from the text. |
| Text, not pictures | A scan has no characters to read. There is no OCR in this import. |

The sample is an **executable specification**: `tests/unit/import-sample-document.test.ts`
runs the generated PDF and the generated text file back through `readDocument()`
— the same function the worker calls — and asserts four questions come out with
the keys `A, B, C, B`, that both formats produce identical rows, that nothing is
left blocking, and that the marks hint is lifted out of the first stem.
A sample that can drift from the parser is worse than no sample, so neither
format is a checked-in binary; both are generated from
`SAMPLE_DOCUMENT_LINES`.

**No OCR, no AI parser, and no new dependency.** `unpdf` reads PDFs and does not
write them; the 100-line PDF writer in `lib/services/imports/sample-document.ts`
emits PDF 1.4 with uncompressed content streams and one standard font, which is
the same trade `tests/fixtures/pdfs.ts` made in Pass 6 rather than adding a
multi-megabyte dependency to draw four pages of Helvetica.

**Verified end to end** with the real worker off the real queue: the sample PDF
uploaded, parsed, and arrived on the review screen as four questions; a prose
document came back with the new evidence-bearing refusal and its three routes
out.

---

## 1. Candidate provisioning (§E #1)

### What the refusal did not cover

The Student management screen has said since the prototype port that candidates
are provisioned by the directory or on first institutional sign-in, "which is
why there is no Add button here". That is right for a university's own students
and says nothing about the case this portal is asked to serve: an **external**
candidate sitting an entrance or a certification paper, with no institutional
address, who will never appear in the directory or at the identity provider.
Enrolling one meant a developer and a SQL console.

### The division of labour

Creating an identity is not an authority RLS can express, so it needs the
service-role key. Deciding *who may ask* and recording *who did* are exactly
what RLS and the audit trail are for. Every request is three steps, and the
order is load-bearing:

| | step | runs as | what it decides |
| --- | --- | --- | --- |
| 1 | `candidate_provisioning_scope()` | **the caller** | May they provision, and into which organisation? |
| 2 | `auth.admin.createUser()` | service role, server-side | Mints the identity. Nothing else. |
| 3 | `provision_candidate()` | **the caller** | Attaches it to their org, grants `student`, writes the audit row — one transaction. |

Step 1 is first so a refused request **creates nothing** and leaves no orphan
identity. Step 3 runs as the caller so `audit_log.actor_id` and
`user_roles.granted_by` are the administrator who pressed the button, not the
service role that minted the id. If step 3 fails, step 2 is **undone** — the
identity is deleted — because an account with no organisation and no role can
still sign in and would land on `/no-access` with nothing to explain it.

### It creates candidates and nothing else

`provision_candidate()` grants `student`, scoped to the caller's own
organisation, and **the role key is a literal in the function body, not a
parameter**. There is no field on either form, and no argument behind it, that
an elevation could travel in. Making somebody an examiner stays on the Roles
control in the same table (Pass 11's `grant_user_role()`), with its reason.

### It never overwrites

An address that already has an account is **skipped and reported** — not
updated, not renamed, not re-roled, not given a new password. A registry
re-uploading last week's roster with ten names added is the normal case; silently
resetting ninety candidates' passwords the morning of a paper is the failure
that case would otherwise produce. The integration suite asserts the existing
profile is byte-for-byte unchanged after a second attempt with a different name
and phone, and that no second audit row is written.

Inside the function, every field is written **only where the stored value is
empty**, and a profile already carrying a *different* organisation is refused
outright. (The first draft treated the trigger's row as "already established,
leave it alone" and quietly dropped the telephone number for every candidate.
The integration suite caught it.)

### Where a temporary password lives

In the HTTP response of the creation, **once**:

* not in any table — there is no column for one;
* not on the queue — the welcome job's payload is `{ userId }`, because Redis
  keeps a completed job's data for days and a credential in a queue is a
  credential in storage nobody thinks of as storage;
* not in a log, and not in the audit row (which records `hasPhone: true` and
  never the number, let alone the password).

The console builds the credential CSV from the response it is holding, and
reloading the page loses it — the panel says so, in as many words, beside the
download button. An administrator who loses the file resets the account.

This is the **one export in the portal built in the browser**, and the exception
shows what the rule is about: "an export is a server route, not a click handler"
exists because a file built from a page's props can drift from the database.
There is nothing here to drift *from*, and no route could re-read it.

Generation: 14 characters from a 56-character alphabet with `0 O o 1 l I`
removed (a temporary password is *read*, off a printed list or over a
telephone), `randomInt` rather than `Math.random`, and one character of each
class placed deliberately so the auth server's `lower_upper_letters_digits`
policy cannot refuse one account in ten thousand for a reason nobody could act
on. ~81 bits against a login throttle that locks the (account, IP) pair long
before an attacker reaches a millionth of it.

### Credential delivery — demoable with no email at all

| | always works | when a provider is configured |
| --- | --- | --- |
| **credential CSV** | ✓ Name, Email, Phone, Temporary password, Sign-in URL — with a BOM so Excel does not mangle a diacritic | |
| **welcome email** | | ✓ worker-sent, like results |

The email **never carries a password**. The worker mints a single-use
set-password link from the auth admin API at send time; if it cannot, the email
still goes and says the examination office will supply a temporary password —
which is true, because it is in the file the administrator just downloaded. A
unit test asserts across 50 generated passwords that none reaches the subject,
the text or the HTML.

`EMAIL_PROVIDER=none` is a **legitimate configuration** here, not a
misconfiguration, so it is recorded once and the job stops rather than retrying
three times and leaving a red job per candidate on a deployment working exactly
as intended.

### Bulk

Upload → row-by-row preview → confirm, with a `fingerprint` tying the confirm to
the previewed bytes — the question import's shape, reusing its machinery rather
than beside it: `readTabular()` decides CSV from XLSX **by the bytes**,
`guardWorkbook()` applies the archive limits, and `.xlsm` and `.xls` are refused
with a sentence naming what to do. Columns are matched by **header text, never
by position**, with a duplicated header refused rather than last-one-wins.

Four row states, decided before anything is created:

| status | meaning |
| --- | --- |
| `create` | valid, and nothing with this address exists |
| `skip` | an account exists — reported, left alone |
| `duplicate` | the same address appears twice in **this** file; the row says which row it repeats |
| `error` | cannot be used at all, with the reason |

Unlike the question import this is **not all-or-nothing at commit**: a roster
that half-succeeds leaves forty enrolled and sixty reported by row number, which
is what an administrator wants when one address is a typo — and re-uploading the
corrected sheet skips the forty rather than duplicating them. Rows in `error`
are still refused **before** anything is created.

### Access, and the disclosure that comes with the dry run

All three functions refuse a non-administrator in their own bodies and are
granted to `authenticated` + `service_role` only, with Pass 5's two revokes
(`from public, anon` and `from authenticated`) first. `anon` holds EXECUTE on
none of them — asserted live against `pg_proc`.

`candidate_emails_in_use()` tells an organisation's administrator that an
address already has a portal account. It does **not** say whose, which
organisation, what roles or when; the return is the subset of the addresses they
just typed, capped at 1 000. That is information the commit would give them
anyway, one row at a time — having it in the preview is what stops a preview
promising a thousand creations and a commit delivering nine hundred skips.

### Migration 0022

| | |
| --- | --- |
| `profiles.phone` | `text not null default ''`, `length <= 32`. **Ordinary profile data**: not a credential, not a second factor, not a recovery channel — nothing sends to it, and `lib/auth/mfa.ts` is TOTP. |
| column grant | re-stated in full (`update (full_name, status, phone)`), because Postgres **replaces** a column list rather than merging it — 0019's "write the privileges down, never inherit them", applied to a column list. |
| `candidate_provisioning_scope()` | may-they / which-org, asked before anything is created |
| `candidate_emails_in_use(text[])` | the dry run's duplicate check |
| `provision_candidate(uuid, text, text, text)` | attach + grant + audit, one transaction |
| audit actions | `candidate.provision` (by the function, actor = the administrator), `candidate.welcome_sent` / `_failed` (by the worker, actor null — the system sent it) |

No policy created, altered or dropped. No table. **Rollback run in both
directions** against a live database: `0022` → `down` (three functions gone,
column gone, 0001's `update (full_name, status)` restored exactly) → `0022`
again. The rollback's header records what rolling back *means*: the authority
goes, the candidates do not — accounts created while it was applied are ordinary
candidates — and their telephone numbers go with the column.

---

## 2. One defect fixed outside the three asks

`npm run dev` had no working React hydration, and had not since the
security-hardening pass. React's **development** build calls `eval()`; the
nonce CSP refused it, so the client bundle never hydrated — no handler fired
anywhere in the portal, the login form fell back to a native `GET` (putting the
password in the URL), and no console was operable. The E2E suite never saw it
because it runs against `start:standalone`, i.e. the production build.

`buildCsp(nonce, url, { dev })` now adds `'unsafe-eval'` and the HMR socket, and
nothing else. `dev` **defaults to false** and has exactly one caller, under
`NODE_ENV !== 'production'`. Two guards: the default policy must contain no
`'unsafe-eval'` (asserted for `undefined`, `{}` and `{ dev: false }`), and the
dev policy must differ from the production one in `script-src` and
`connect-src` **only** — every other directive byte-identical, and still
nonce-based rather than `'unsafe-inline'`.

`proxy.ts`'s matcher also stopped intercepting `/_next/hmr`: it is a WebSocket
upgrade, and answering it with an ordinary HTTP response broke hot reload. It
carries no session and names no exam path.

This is recorded here rather than folded in silently because it is a change to a
security control, and because it is why none of the UI work above could have
been verified in a browser without it.

---

## 3. Tests

| suite | what it covers |
| --- | --- |
| `tests/unit/pdf-structure.test.ts` (+4) | tight typesetting parses; `12.5 kg` and `B.2.3` still do not become questions |
| `tests/unit/import-sample-document.test.ts` (6, new) | the sample is a real PDF; it parses into the four questions it advertises; PDF and text produce identical rows; both answer-key routes are exercised and nothing is left blocking; the screen's rules are all demonstrated |
| `tests/unit/candidate-welcome-email.test.ts` (6, new) | the welcome email names the sign-in page and username, offers the link when there is one and falls back honestly when there is not, escapes markup, and **never carries a password** (50 rounds) |
| `tests/unit/security-guards.test.ts` (+2) | the default CSP has no `'unsafe-eval'`; dev differs in two directives only |
| `tests/integration/candidate-provisioning.test.ts` (27, new) | below |

The integration file asserts, against live Supabase: the scope function admits
an administrator and refuses **both** a student and an examiner (an examiner, so
a predicate reading `is_staff()` would fail the test); a refused request creates
no identity; `anon` has EXECUTE on none of the three functions and
`authenticated` on all three; one candidate produces a profile in the right org
with the right name and phone, exactly one `student` grant scoped to the org
with `granted_by` = the administrator, and one audit row naming them; **the new
candidate can sign in with the password printed beside their name**; a repeat
address is skipped with the existing profile byte-for-byte unchanged and no
second audit row; the credential CSV quotes a name containing a comma and a
quote and carries a BOM; a bulk sheet flags a duplicate, two unusable rows and
an existing account in the preview and creates nothing; a commit is refused
while a row is in error; a clean commit creates exactly the promised rows with
distinct passwords and one audit row each; a mismatched fingerprint is a 409; an
examiner is refused the bulk path; `.xlsm` is refused by name; **the roster
templates parse back through the reader**; headers match in any order and
spelling and a duplicated header is refused; `provision_candidate()` refuses a
non-existent id (`P0002`) and a mismatched address (`22023`) and leaves the
administrator's own profile untouched; and the temporary password always carries
all three character classes, never an ambiguous glyph, never repeats over 500
draws, and **appears in no table** — not the audit row, not the profile, not
`auth.users.encrypted_password`.

---

## 4. Gate status

| gate | result |
| --- | --- |
| `npm run typecheck` | green |
| `npm run lint` (eslint + SQL DML) | green |
| unit (`tests/unit` + `lib`) | **2 329 passed**, 66 files |
| integration (`tests/integration`) | **639 passed, 3 failed** — see below |
| `npm run build` | green; the one Turbopack warning is pre-existing |

### The integration failures are pre-existing, and are one defect

All of them are in `tests/integration/coding.test.ts`, and all fail with our own
run rate limiter (`too_soon`, minimum interval 3 s) because each test in that
block sleeps `3_200 ms` against a database-side 3 s window — a **200 ms
margin**. Which two or three of them land on the wrong side of it varies by
machine load, which is the signature.

Proved pre-existing by stashing every change in this pass and running the same
file against the untouched tree, where it failed **three** of thirty. Not
touched here: widening a sleep in an unrelated suite so that this pass's gate
reads green is the wrong trade, and the margin is the real defect — it wants
either a longer sleep or a clock the test controls, which is a decision about
that suite.

**One environmental note worth recording:** running the integration suite with
the worker process live fails 32 tests across four files — the sweepers finalise
and grade the suites' own attempts underneath them. Stop the worker before
`vitest run tests/integration`.
