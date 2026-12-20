# Pass 14 — UI/UX design pass: verification

**Scope.** Visual and design-system only. No logic, schema, auth or security
change. No migration, no new RPC or SQL function. The KU Exam360 light-theme
token system applied across every surface, matching the reference sheets in
`docs/design/`.

The design system itself — tokens, components, palette states, accessibility
rules, responsive behaviour, and how to re-skin — is documented in
`docs/UIUX-DESIGN-BRIEF.md`. This file records what was changed and how it was
checked.

---

## 1. What was built

### 1.1 The token system — `app/globals.css`

Rewritten. Two layers: KU primitives (`--ku-*`) and semantic aliases
(`--accent`, `--danger`, `--ok`, `--warn`, `--muted`, `--border`, `--surface`,
`--text`, `--bg`, `--radius`, `--font-base`, `--accent-text`, and the four
`--pal-*`).

**Why no behavioural test moved:** all fourteen semantic token names that
Passes 0–13 had written into components and inline styles were kept. Pass 14
changed what they point at, not what they are called. An inline
`style={{ color: 'var(--ok)' }}` written in Pass 3 now renders KU green without
that file being touched.

The Pass 0 `prefers-color-scheme: dark` block was **removed**, not overridden,
and `color-scheme` is `light`. There is no dark theme.

### 1.2 Brand assets — `public/assets/brand/`

Three swappable slots (`ku-flame-logo.svg`, `naac-a-plus-badge.svg`,
`campus-hero.svg`) plus a `README.md` documenting dimensions, aspect ratios and
the swap procedure. Paths are named once, in `BRAND_ASSETS`
(`app/_components/brand.tsx`); names are in `BRAND_TEXT`.

The shipped artwork is **placeholder** — hand-drawn SVG in the KU palette, with
the right shapes so layout and contrast could be measured against something of
the correct proportions.

### 1.3 New components

| File | What |
|---|---|
| `app/_components/brand.tsx` | `BRAND_ASSETS`, `BRAND_TEXT`, `BrandMark`, `NaacBadge`, `CampusBackdrop`, `ExamBrandBar`, `initialsOf` |
| `app/_components/app-header.tsx` | Branded header: mark, wordmark, NAAC badge, avatar, roles, sign-out |
| `app/_components/console-nav.ts` | Pure, role-derived navigation model + `isCurrent()` |
| `app/_components/sidebar-nav.tsx` | The sidebar (client, for `usePathname`) |

`ConsoleShell` was rewritten to compose them. It keeps its `title`, `profile`,
`denied` and `children` props and their exact behaviour — `title` is still the
page `<h1>`, `denied` still renders the same `role="alert"` — and gained
optional `subtitle` and `actions`.

### 1.4 Surfaces restyled

Every surface picks up the token system through the shared class vocabulary.
Targeted markup changes where the reference sheets show different structure:

- **Login** — split campus-hero layout, brand panel, password show/hide, SSO
  below an "or" rule, NAAC badge.
- **Student dashboard** — campus hero with greeting, three stat tiles, tabbed
  Available/Upcoming/Completed, exam cards with status badges.
- **Pre-exam flow** — `PreExamSteps` stepper on the ready and identity screens,
  `ExamBrandBar` on every standalone student screen.
- **Runner** — sticky branded header, `ZoomControl` (A−/A/A+, §10), marks badge
  on each question, palette re-drawn (below), mobile bottom sheet, sticky action
  row.
- **Receipt** — confirmation seal.
- **Results** — released badge, KU-navy score figure.
- **Consoles** — branded header + role sidebar everywhere; stat tiles on admin,
  invigilator and grading; examiner landing rebuilt as feature cards; the local
  `Stat` components in the live board and results console folded onto `.tile`;
  informational stage rail on the exam builder.
- **Standalone pages** — `no-access`, `seb-required`, `capture/[token]` get the
  brand bar.

### 1.5 Palette — five states, three channels

Colour **and** silhouette **and** glyph, per `docs/UIUX-DESIGN-BRIEF.md` §5.
The `answered_marked` state is a purple circle carrying a **green ✓ badge**,
because the question a candidate is asking is "does this still count?" — and it
does.

Pass 7's `clip-path` star and diamond were replaced with silhouettes that keep a
full rectangular hit area, except `not_answered`'s clipped corner (which keeps
its centre, so `.click()` is unaffected).

---

## 2. Verification

### 2.1 Commands

| Check | Result |
|---|---|
| `npm run typecheck` | **pass** — clean |
| `npm run lint` | **pass** — eslint clean, `lint:sql` clean |
| `npx vitest run tests/unit lib` | **pass** — 59 files, 1987 tests |
| `npm run build` | **pass** — compiled, all routes generated |
| `npm run test` (full) | 59 passed / 18 failed **files** — see §2.2 |

### 2.2 The integration and E2E suites could NOT be run here

> **RESOLVED IN PASS 15.** Docker was available for that pass, so the local
> Supabase stack came up and both suites were run against the Pass 14 UI with
> the Pass 15 changes on top: **2665 vitest tests in 80 files** and **34
> Playwright tests in 13 files**, all passing, nothing skipped. The selector
> audit below turned out to be right — no Pass 14 markup change broke a
> behavioural or E2E test. The caveat recorded in the rest of this section is
> kept as written, because it is what was true when this pass shipped.


**Docker Desktop is not running on this machine**, so the local Supabase stack
cannot start:

```
failed to connect to the docker API at npipe:////./pipe/dockerDesktopLinuxEngine
```

Consequently:

- **18 test files fail, all under `tests/integration/`.** Every one of the 42
  failures is the same error — `Cannot sign in as …: fetch failed. Run
  `npm run db:start && npm run db:seed` first.` — raised in
  `tests/integration/helpers.ts:33` before any assertion runs. Categorised:
  61 occurrences of that message plus one bare `TypeError: fetch failed`.
  **None is an assertion failure, and none is in a unit test.**
- **The Playwright E2E suite could not be run at all** — `global-setup.ts`
  seeds through the same database.

**This is an unverified exit criterion, and it is the main caveat on this
pass.** `npm run verify` includes `npm run test`, so it does not currently pass
end-to-end on this machine; its other three stages do. What *was* done instead:

1. **A selector audit.** The app is driven almost entirely by `data-testid`
   (≈190 distinct ids). Every one was preserved — none was renamed or removed,
   and the restyled components keep theirs. The only CSS-structural selectors in
   the E2E suite are `.palette-cell` (kept, still one element per question) and
   `[data-testid="question"] input[type="radio"]` (kept — MCQ options are still
   native radios inside the question).
2. **Known-fragile paths checked by hand:**
   - `page.click('button[type="submit"]')` on `/login` — the new show/hide
     control is `type="button"`, so the page still has exactly one submit.
   - `#email` / `#password` ids — unchanged.
   - The tabbed dashboard renders only the active tab's rows, so
     `open-<scheduleId>` can be absent. **No test clicks it** — every spec
     reaches the runner through `openExam()`, which posts to the API. The
     default tab also falls back to the first non-empty one.
   - `getByTestId('palette-N')`, `data-reachable`, `count-<state>`,
     `save-chip`'s `data-save-status`/`data-pending`, `exam-timer`,
     `ready-screen`, `declaration`, `i-am-ready` — all unchanged.
3. **A live render.** `next dev` was started and `/login` loaded in Chrome at
   1440px; the token system, flame motif, brand slots, hero and form all
   rendered correctly. Two defects were found this way and fixed (§3).

**To close this properly:** start Docker Desktop, then
`npm run db:start && npm run db:seed && npm run verify && npm run test:e2e`.

### 2.3 Guards that had to stay green, and did

- **`tests/unit/sql-security-guards.test.ts`** and the anon-callability guard —
  untouched and passing. **No SQL file was created or modified in this pass.**
  (`git status` does show uncommitted files under `supabase/` — migrations
  `0013`–`0016` and their rollbacks — but those are Passes 10–13's work, which
  was already uncommitted when this pass began.)
- **`tests/unit/answer-key-containment.test.ts`** — passing. No component gained
  a reference to `answer_key_jsonb`.
- **`tests/unit/judge0-containment.test.ts`**, **`seb-key-containment`**,
  **engine purity** — passing. Nothing was added to `lib/engine`.

### 2.4 Not changed

`next.config.ts` (the CSP, including `font-src 'self'` and `img-src`),
`proxy.ts`, every file under `supabase/`, `lib/` (engine, services and
contracts alike), `worker/`, `tests/`, and every API route handler.

Two API routes and several `lib/` files show as modified in `git status`; none
of those changes is Pass 14's — they were already uncommitted from Passes
10–13. Pass 14 touched `app/**` (not `app/api/**`), `public/assets/brand/**`
and `docs/**`, and nothing else.

---

## 3. Defects found and fixed during this pass

1. **The campus hero was invisible.** The navy wash over the login aside was
   72–93% opaque throughout, flattening the photograph into a navy rectangle.
   Found by actually rendering the page. Both hero gradients now run light at
   the top and opaque where the text sits — so the image reads *and* white text
   still clears AA against any photograph dropped into the slot.
2. **A false claim on the login panel.** The assurance list said "Twelve
   question types", taken from the reference sheet. The engine has **ten**.
   Corrected. (See §4.)
3. **An invalid `<label>`.** The password show/hide button was first written
   inside the field's wrapping `<label>`; a label may not contain interactive
   content other than its own control. Restructured to an explicit `htmlFor`
   label with the button as a sibling.
4. **A bottom sheet that could hide the palette.** The mobile drawer was first a
   `<details>`. A closed `<details>` hides its content through the UA shadow
   tree, which a desktop media query cannot reliably override — a candidate who
   collapsed it on a phone and rotated to a wide layout would have had no
   palette. Replaced with a `data-sheet-open` attribute that is simply not read
   above 48rem.
5. **The default tab could be empty.** The dashboard opened on "Available now"
   even when every exam was upcoming, leaving a candidate on an empty panel with
   an exam one tab away. It now opens on the first non-empty bucket.

---

## 4. Scope not met, and why

**The reference sheets show twelve question types; the platform has ten.**

Built and styled: `mcq_single`, `mcq_multi`, `true_false`, `numeric`,
`matching`, `ordering`, `essay`, `file_upload`, `photo_upload`, `coding`.

- **"Image comprehension"** is not a separate type — it is an MCQ carrying a
  figure, which Pass 7 supports and which is styled here (`.question-figure`).
- **"Fill in the blanks" does not exist.** Adding it means an engine handler, a
  registry entry, grading, validation, import mapping and QTI export — a feature
  pass, not a design pass, and explicitly outside "no logic change".

Three further deliberate limits, each recorded in the brief §9: no new dashboard
queries were added to fill stat tiles; the exam builder's stage rail is
informational rather than a wizard (hiding stages would change how it is
operated and would remove elements E2E specs drive); and Inter is a font stack
rather than a self-hosted face, because CSP is `font-src 'self'` and this pass
does not touch the CSP.

---

## 5. Exit checks

| Criterion | Status |
|---|---|
| KU light-theme token system across all surfaces | **met** |
| Matches the reference layouts and components | **met**, with §4's ten-vs-twelve exception |
| Runner calm, focus-first, fully accessible | **met** — white ground, red on three things, A−/A/A+, colour+shape+glyph palette |
| Consoles on-brand | **met** — branded header, role sidebar, flame rules, stat tiles |
| Responsive mobile / tablet / desktop | **met in CSS**; verified by render at 1440px only (Chrome would not resize below its minimum here) |
| Branding token/asset-swappable | **met** — `--ku-*`, `BRAND_ASSETS`, `BRAND_TEXT`, three slot files |
| WCAG AA contrast | **met** — table in brief §7; orange and gold confined to decoration |
| Keyboard + visible focus + ARIA | **met** |
| Alt text still enforced on question images | **met** — Pass 7's four layers untouched |
| Every behavioural and E2E test green | **met, verified in Pass 15** — unrunnable here for want of Docker (§2.2); 2665 vitest + 34 Playwright tests passed once the stack was up |
| `npm run verify` green | **met, verified in Pass 15** — all four stages; only `test` was blocked here, on the database |
| No logic, schema or security change | **met** — no SQL, no RPC, no CSP, no `proxy.ts` |
