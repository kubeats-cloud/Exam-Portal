# KU Exam360 prototype port — verification

The deployed KU Exam360 portal's own source package is now this application's
design specification, and every screen of the portal has been ported to it.

> **Provenance.** `docs/design/prototype/` is the extracted
> `KU_Exam360_Complete_Desktop_Prototype.zip` — the exact deployed static
> application, byte for byte, including `pages/app.js` (every screen, component
> and demo behaviour), `styles/style.css` (the authoritative stylesheet),
> `pages/SCREEN_INDEX.txt` (the route → function map for all four roles) and the
> five original raster assets. It supersedes `docs/design/ref-*.png` and the
> indigo/violet reference sheets Pass 14 worked from: those were drawings of a
> design; this is the design, running.
>
> The archive itself is deliberately not committed (`.gitignore`); the extracted
> tree is, because that is what anyone reads.

---

## 1. What was ported, and what it replaces

| Layer | Before | Now |
| --- | --- | --- |
| Tokens | A two-layer `--ku-*` / semantic system, hand-derived from reference screenshots | `style.css` reproduced VERBATIM — all four of its cascade layers — with one URL edit, plus a bridge naming its effective values as the semantic tokens |
| Assets | Three stock campus photographs of other institutions and two hand-drawn SVG marks | The five original deployed rasters, digests checked against the package manifest |
| Icons | 29 hand-drawn SVGs | The prototype's own 34 path strings, verbatim |
| Class vocabulary | `.card` / `.chip` / `.stat-card` / `.btn-primary` … | `.panel` / `.badge` / `.metric` / `.btn.primary` … — the reference's |
| Screens | 24 routes | 45 routes, covering every screen in `SCREEN_INDEX.txt` |

### 1.1 The stylesheet is a port, not an interpretation

`app/globals.css` contains `styles/style.css` unmodified between its two
banner comments, including every rule a later layer overrides. The prototype's
README is explicit that the cascade is the specification and that replacing it
with a flattened token list changes the rendering, so it is not flattened. The
single edit is the campus hero's `url()`, repointed from the prototype's
`assets/` webroot to this application's `/assets/brand/`.

Two sections below it are ours and are marked as such:

* **PORTAL BRIDGE** names the effective values — `#b51e29` · `#f8f8f8` ·
  `#1c2129` · `#e5e5e5` · `#65686e` · `#237c40` · `#9b6807` · `#ffc72c` ·
  `#ef4b29` · `#74519d` · `#227a74` · `#303a48` · `#415d75` · shadow
  `0 2px 6px #14141406` — as the semantic tokens Passes 0–15 wrote into
  components and inline styles. An inline `style={{ color: 'var(--ok)' }}` from
  Pass 3 renders the prototype's green with no edit to that file.
* **PORTAL EXTENSIONS** is the vocabulary the prototype has no equivalent for,
  because it has no such features: matching, ordering, fill-in-the-blank,
  coding answers, answer artifacts, the phone hand-off, section clocks, the
  live board, the candidate palette's extra states.

To re-sync after a prototype release: re-copy `style.css`, re-apply the one URL
edit, leave the two sections below it alone.

---

## 2. Screen coverage

Every entry in `pages/SCREEN_INDEX.txt`, and where it now lives.

### 2.1 Shared

| Reference | Route |
| --- | --- |
| `login` — sign-in split screen | `/login` |
| `shell` — header, sidebar, workspace switcher, breadcrumb, notifications, modals, toasts | `app/_components/app-shell.tsx`, `app-header.tsx`, `sidebar-nav.tsx`, `notifications-bell.tsx`, `overlay.tsx` |

### 2.2 Student

| Reference | Route |
| --- | --- |
| `student` — dashboard | `/student` |
| `myexams` — my examinations | `/student/exams` |
| `schedule` — exam schedule | `/student/schedule` (+ `/export`) |
| `myresults` — my results | `/student/results` |
| `practice` — practice test | `/student/practice` |
| `profile` — my profile | `/student/profile` |
| `help` — help centre | `/student/help` |
| `examdetail` — examination details | `/student/exams/[scheduleId]` |
| `readiness` — six steps | `/exam/[attemptId]` (ready screen + identity check) |
| `runner` — all question types | `/exam/[attemptId]` |
| `uploader` — file, camera, phone QR | `app/_components/answer-controls.tsx` · `/capture/[token]` |
| `submission` — review and receipt | `SummaryModal` · `Receipt` |

### 2.3 Invigilator

| Reference | Route |
| --- | --- |
| `proctor` — live overview | `/invigilator` |
| `incidents` — incident review | `/invigilator/incidents` |
| `identity` — identity verification | `/invigilator/identity` |
| `sessions` — student sessions | `/invigilator/sessions` |
| `policies` — proctoring policies | `/invigilator/policies` |
| `help` — help centre | `/invigilator/help` |
| *(no reference)* live board, one candidate's record | `/invigilator/schedules/[id]` · `/invigilator/attempts/[id]` |

### 2.4 Administrator

| Reference | Route |
| --- | --- |
| `admin` — overview | `/admin` |
| `exams` — examinations | `/admin/exams` (+ `/export`) |
| `builder` — create examination, 8 steps | `/admin/exams/new` |
| `bank` — question bank | `/admin/banks` |
| `import` — import questions | `/admin/import` |
| `students` — student management | `/admin/students` (+ `/export`) |
| `batches` — schedules & batches | `/admin/schedules` |
| `policies` — proctoring policies | `/invigilator/policies` † |
| `proctor` — live proctoring | `/invigilator` † |
| `identity` — identity reviews | `/invigilator/identity` † |
| `evaluation` — evaluation | `/admin/grading` |
| `results` — results & analytics | `/admin/results` |
| `settings` — system settings | `/admin/settings` |
| `audit` — audit logs | `/admin/audit` (+ `/export`) |

† The three invigilation items link into the invigilation workspace rather than
being duplicated behind `/admin/`. That console is six screens with a hall, a
live board and five audited actions; the reference merges them only because it
has one flat page list and no notion of a hall. An administrator holds the
invigilator group, so the links work and the workspace switcher brings them
back.

### 2.5 Faculty

| Reference | Route |
| --- | --- |
| `faculty` — faculty overview | `/examiner` |
| `bank` — question bank | `/examiner/banks` |
| `builder` — create examination | `/examiner/exams/new` |
| `import` — import questions | `/examiner/import` |
| `evaluation` — answer evaluation | `/examiner/grading` |
| `results` — results & analytics | `/examiner/results` |
| `exams` — examinations | `/examiner/exams` |
| *(added)* schedules & batches | `/examiner/schedules` |

Schedules is in the Faculty menu though the reference's is not: here an
examiner schedules their own sitting, and a menu that hid it would mean a
published paper nobody could sit.

### 2.6 The six screens shared by two workspaces

Examinations, Question bank, Import questions, Evaluation, Schedules and
Results are ONE component each in `app/_screens/`, rendered by a three-line
route under `(admin)` and another under `(examiner)`. The reference's two menus
overlap on them and they are the same screen in both — and here also the same
SQL under the same RLS policies, returning different rows. A second copy would
be a second place for a column to be added, and the first time somebody edited
one and not the other, an administrator and a faculty member would disagree
about a question bank.

The DEEP editors below them — a bank's contents, the question composer, an exam
version's sections, one marking task, one import draft, one sitting's results —
exist once, under `(examiner)`, and both workspaces link to them. A workspace is
a MENU; a user following a link into an already-scoped editor is not surprised
to find the editor's own chrome, and duplicating eleven editors to keep the
sidebar identical would be eleven more places to drift.

---

## 3. Where the port deliberately differs, and why

Every one of these is a case where copying the reference would have made the
software describe itself falsely. They are listed so the next person can see
they were decisions.

| Reference behaviour | What this portal does | Why |
| --- | --- | --- |
| Login's "Preview role" select | Absent | A role is a grant in `user_roles` resolved by `requireGroup()`. A control that appeared to let somebody choose one at the sign-in screen would misdescribe the one thing a login form must not. |
| Login's "Campus lab access code" | Absent | There is no lab-code grant. A button opening a dialog that cannot sign anybody in is worse than its absence. |
| Login's "Forgot password?" | Kept | There IS something true to say: the IT help desk handles resets, which is what the reference's own dialog says. |
| `students()` — Add student | Absent | A candidate is an auth user provisioned by the directory or on first institutional sign-in. Inventing accounts from an examination console is not a capability it should grow. |
| `policies()` — editable toggles | Read-only | A proctoring policy is frozen with the published exam version so a paper's rules cannot move under the candidates sitting it. The screen shows what is in force and names who can change it. |
| `settings()` — editable toggles | Read-only facts | Every setting there is either deployment configuration (a deploy) or examination policy (a new published version). Both are auditable acts; a console switch would make neither. |
| `builder()` step 4 — schedule | Picks the cohort, carries it to Schedules | A sitting can only be scheduled against a PUBLISHED version — a trigger enforces it. |
| `builder()` step 6 — upload toggles | States the facts | Which capture methods an answer offers is a property of the question TYPE, not of the examination. |
| `warningMenu()` — warning simulator | Absent | The warning count is the server's, taken in the transaction that records the event. A control injecting one would corrupt the audit trail and could end a real candidate's paper. |
| `readiness()` — a six-step wizard | A six-step informational RAIL beside the content | Every panel is something a candidate is entitled to read before the timer starts, and a step that has to be clicked through is a step somebody skips. |
| `evaluation()` — script beside the marking form | Queue, then a marking screen | A marking workspace needs the answer, the rubric and a claim on the task; showing it beside a list would load an artifact for a row nobody opened. |
| Demo data everywhere | Real rows, through RLS | The portal has no demo mode. |
| `csv()` built in the browser | Server routes, `no-store` | A download built from a page's props drifts from the database; a server route re-reads under the caller's own permissions, so a file cannot hold a row its console could not show. |

Two things the reference lacks that this portal must show, and therefore added:

* A **Sign out** control in the header. The reference has "Login preview" in the
  sidebar instead, which is a demo affordance.
* **Live**, as a status. The reference has no concept of a window that is open
  right now, and it is the single most important thing a candidate's list can
  say.

---

## 4. Assets

Five files, the deployed portal's own bytes, digests checked against
`deployment/SOURCE_MANIFEST.json`:

```
bde404e3…1bb495  ku-naac.webp        1036x367   the brand lockup
925e7339…382b5a  campus-evening.webp 1171x579   sign-in
02cb05db…c5d334  campus-aerial.webp   842x625   dashboard hero
11990e91…fbc73c  campus-day.webp     1000x600   help banner
68abdf5c…0d27f6  campus-collage.png  1672x941   readiness
```

The emblem, the wordmark and the NAAC Grade A+ badge are ONE composite raster,
which is what the deployed portal ships; `BRAND_ASSETS` therefore has no
separate logo slot, and the two hand-drawn SVG marks are deleted.

`tests/unit/brand-asset-guards.test.ts` is kept and tightened: four campus
slots instead of three, and NO vector file is permitted in the folder at all —
the drawn-SVG exemption is gone because there is nothing left to exempt.

---

## 5. Icons and emoji

`app/_components/icons.tsx` is generated from the `icons` object at
`docs/design/prototype/pages/app.js:2`. All 34 path strings are verbatim; `Icon`
reproduces the reference's `ic()` exactly — one `<path>` at 24×24, stroke 1.7,
round caps and joins.

There is no emoji anywhere in the application. The eleven that existed
(👥 🎓 🗒 📅 🗂 📄 ✍ ⚖ ⚠ ◉ ◎ and two arrow glyphs) are icons or plain words now.

The typographic state marks the palette and the test results carry — ✓ ✕ ⚑ —
stay. They are the documented second channel beside colour (§10: three channels
per state, none load-bearing), not decoration, and no icon replaces them without
losing that.

---

## 6. What was verified, and how

| Check | Result |
| --- | --- |
| `npm run typecheck` | clean |
| `npm run lint` (+ `lint:sql`) | clean |
| `npx vitest run tests/unit lib` | 63 files, 2222 tests, all passing |
| `npm run build` | compiles, 45 routes |
| Sign-in rendered side by side with the running reference | identical apart from the two deliberately-absent controls |
| Console shell, dashboard, hero, tables, cards rendered against the real stylesheet | identical to the reference's dashboard |
| Runner chrome, question panel, palette, session monitoring | rendered and corrected |
| Classes used in TSX but not defined in CSS | swept to zero (eleven found and written properly) |
| Asset digests | match the package manifest |

### 6.1 What rendering actually caught

"Render the page before believing the stylesheet" (Pass 14) earned its place
three times:

* `.shell` — the standalone refusal, consent and capture screens had no rule at
  all after the vocabulary change, and were rendering as a 500px column against
  the viewport's left edge. Nothing in the CSS, the typecheck or the build could
  have said so.
* Every nav item, tab, step and button-link carried the UA's underline and link
  colour, because the reference builds them from `<button>` and a real portal
  builds them from `<a>`.
* The A− / A / A+ control rendered as three identical letters: the SIZE is the
  label, and the three size rules had been left behind with the old stylesheet.

### 6.2 What was NOT verified here

The integration and E2E suites need a running Supabase stack and Docker, which
is not available in this environment. They are unmodified and every
`data-testid` the suites drive is unchanged — that was a constraint on every
edit, not an outcome — but they have not been executed against this port. Run
`npm run test:integration` and `npm run test:e2e` before deploying.

---

## 7. Conventions this pass establishes

* **A design port copies the cascade, not the tokens.** A stylesheet's
  overridden rules are part of what it specifies; flattening it to a token list
  is a redesign wearing the original's colours.
* **A screen in two menus is one component.** Two copies are two places for a
  column to be added, and the first divergence is two users disagreeing about
  the same data.
* **Where the reference shows something the application does not have, build
  what it does have and say what happened to the rest.** Every such case is in
  §3; none of them is silent.
* **A control that cannot do what it appears to do is worse than no control.**
  Applied to the role selector, the lab code, Add student, the policy toggles,
  the settings switches and the warning simulator.
* **An export is a server route.** A file built from a page's props is a file
  that drifts from the database.
* **Sweep for classes used but not defined.** The check takes seconds, it is
  mechanical, and it is the only thing that finds a screen that lost its layout
  when a vocabulary changed.
