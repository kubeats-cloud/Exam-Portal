# UI/UX design brief — KU Exam360

> **SUPERSEDED for tokens, assets, icons and the class vocabulary.**
>
> This file records the design system Pass 14 built from the reference sheets in
> `docs/design/ref-*.png`. Those sheets were drawings of a design; the deployed
> portal's own source package is now in `docs/design/prototype/`, and
> `app/globals.css` is its `style.css` reproduced verbatim.
>
> Where this brief and the prototype disagree — and on every colour, every
> class name and every asset path they now do — **the prototype is the design**.
> See `docs/PROTOTYPE-PORT-VERIFICATION.md` for what was ported, what was
> deliberately not, and why.
>
> What is still worth reading here: the ACCESSIBILITY rules (§10's three
> channels per state, the focus ring, the 44px targets, the A−/A/A+ control) and
> the judgements behind them. Those survived the port intact and are the part of
> this document the prototype does not restate.

---

## 1. Tokens

Two layers, both in `app/globals.css`. This separation is the whole reason the
brand is swappable.

### 1.1 Primitives — `--ku-*`

Karnavati University's values. The only place a KU colour is written down.

| Token | Value | Role |
|---|---|---|
| `--ku-red` | `#B8232F` | Primary: buttons, active nav, hero, the flame's base |
| `--ku-navy` | `#24425F` | Hero grounds, avatars, scores, wordmark |
| `--ku-blue` | `#3567A3` | Links, focus rings, hover borders |
| `--ku-ink` | `#212B37` | Headings and body text |
| `--ku-muted` | `#637083` | Secondary text, table headers |
| `--ku-line` | `#E1E6EB` | Borders and rules |
| `--ku-bg` | `#F5F7FA` | Page ground |
| `--ku-white` | `#fff` | Surfaces |
| `--ku-green` | `#21804C` | Answered, pass, success |
| `--ku-amber` | `#94650D` | Warning, negative marking |
| `--ku-gold` | `#FFC72C` | Flame terminus, hero eyebrow — **decorative only** |
| `--ku-orange` | `#EF4B29` | Flame midpoint — **decorative only** |
| `--ku-purple` | `#7252A4` | Marked for review |
| `--ku-teal` | `#167D83` | Informational |

Plus `--ku-shadow` (`0 2px 8px rgb(39 31 28 / 4.5%)`), `--ku-shadow-lifted` for
overlays, and the two flame gradients.

### 1.2 Semantics

What the application reads: `--accent`, `--accent-text`, `--accent-soft`,
`--link`, `--danger`, `--ok`, `--warn`, `--info`, `--bg`, `--surface`,
`--surface-sunken`, `--border`, `--border-strong`, `--text`, `--muted`,
`--shadow`, `--radius*`, `--font-*`.

**No component and no inline style references a `--ku-*` primitive.** Passes
0–13 had already written the semantic names into components and inline styles;
Pass 14 changed what they point at, not what they are called. That is why no
behavioural test moved.

### 1.3 Light theme only

`color-scheme: light`, and there is no `prefers-color-scheme` block. An
examination hall is a controlled, lit environment; two themes are two sets of
contrast guarantees to prove on exam day; and the reference design is a light
interface. The Pass 0 dark block was removed, not merely overridden.

### 1.4 Type

`--font-sans` names `Inter` first and falls through to the platform UI face.
CSP is `font-src 'self'` (`next.config.ts`), so a webfont CDN is blocked — by
design, and **Pass 14 did not touch the policy**. To pin Inter exactly, drop its
`.woff2` files into `public/assets/fonts/` and add an `@font-face`; nothing else
changes.

`--font-base` is `18px` (§10) and is what the runner's A−/A/A+ control moves.
Everything is in `rem`, so one property rescales the whole paper.

### 1.5 Radius

`--radius-sm` 6px · `--radius` 8px · `--radius-lg` 12px · `--radius-pill` 999px.

---

## 2. The flame

Karnavati's accent motif: `--ku-red` → `--ku-orange` → `--ku-gold`.

It appears as a hairline at the top of the app header, a 4px rule under every
page `<h1>`, the left edge of a feature card, the foot of a hero, the active
tab's underline, the progress-bar fill, and a 2px line under the runner header.

**It never carries information.** It is not used to distinguish a state, and
nothing on screen requires the user to perceive it. Orange and gold fail AA on
white (3.7 and 1.6), which is precisely why they are confined to this motif.

---

## 3. Brand assets

Three swappable slots in `public/assets/brand/`, named once in
`app/_components/brand.tsx` (`BRAND_ASSETS`):

| Slot | Used by |
|---|---|
| `ku-flame-logo.svg` | App header, login panel, exam brand bar, favicon |
| `naac-a-plus-badge.svg` | Beside the wordmark, and on the login panel |
| `campus-hero.svg` | Student dashboard hero, login aside |

The shipped files are **placeholders** — hand-drawn SVGs in the KU palette, with
the right shapes and aspect ratios so layout and contrast can be measured
against artwork of the correct proportions. `public/assets/brand/README.md`
documents dimensions and how to swap, including changing a file extension.

Names live in `BRAND_TEXT` (institution, product, portal, accreditation) for the
same reason colours live in tokens.

---

## 4. Component library

| Component | Classes |
|---|---|
| Buttons | `.btn`, `.btn-secondary`, `.btn-outline`, `.btn-danger`, `.btn-small`, `.btn-block`, `.btn-row` |
| Cards | `.card`, `.card-feature` (flame edge), `.card-grid` |
| Stat tiles | `.tiles`, `.tile` + `data-tone="accent\|ok\|warn\|info"`, `.tile-icon/-value/-label` |
| Status badges | `.badge` + `data-tone="live\|ok\|warn\|info\|review\|neutral"` |
| Pills | `.pill` |
| Tabs | `.tabs`, `.tab` + `aria-selected` |
| Stepper | `.stepper` + `aria-current="step"` / `data-done` |
| Alerts | `.alert`, `.alert-ok`, `.alert-warn`, `.alert-info` |
| Tables | `table`, `.table-scroll`, `.live-board` |
| Forms | `.field`, `.field-hint`, `fieldset`/`legend` |
| App chrome | `.app-header`, `.brand*`, `.avatar`, `.console`, `.sidebar*`, `.page-head` |
| Hero | `.hero`, `.hero-media`, `.hero-eyebrow` |
| Auth | `.auth-layout`, `.auth-aside`, `.auth-main`, `.auth-panel`, `.auth-points`, `.or-rule` |
| Exam cards | `.exam-cards`, `.exam-card*` |
| Overlays | `.modal-backdrop`, `.modal`, `.modal-actions`, `.integrity-modal` |
| Runner | `.exam-shell/-header/-body/-main/-actions/-submit-row`, `.exam-timer`, `.zoom-control`, `.save-chip`, `.question*`, `.option*`, `.marks-badge` |
| Palette | `.palette-sheet`, `.palette`, `.palette-grid`, `.palette-cell`, `.palette-key`, `.palette-legend` |
| Utility | `.sr-only`, `.muted` |

---

## 5. The question palette — five states, three channels

Every state carries a **colour**, a **silhouette** and a **glyph**, and the
question number is always present. No single channel is load-bearing (§10).

| State | Colour | Silhouette | Glyph |
|---|---|---|---|
| Not visited | neutral, on white | square | — |
| Not answered | `--ku-red` | square with a clipped corner | ✕ |
| Answered | `--ku-green` | rounded square | ✓ |
| Marked for review | `--ku-purple` | circle | ⚑ |
| Answered **&** marked | `--ku-purple` + green badge | circle with a corner ✓ badge | ⚑ |

The last row is the one that matters: a marked answer is **still evaluated**.
The purple says it is flagged; the green badge says it is answered. The two are
distinguishable without colour (the badge is a shape), without the badge (the
`aria-label` names the state in words), and in greyscale.

`is-closed` (Pass 10 — a locked section, or a question linear navigation has
left behind) adds a diagonal stripe as well as dimming, and the cell stays on
screen: hiding it would hide how long the paper is.

---

## 6. Two visual registers

**The student runner is calm and focus-first.** White ground, quiet chrome, one
large timer. KU red appears on exactly three things: the primary action, the
timer once it is running out, and the unanswered palette state. The flame is
reduced to a 2px line. Nothing competes with the question.

**The consoles carry the brand.** Red primary actions, red active navigation,
the flame under every heading, campus hero on the student dashboard, stat tiles
with toned values.

---

## 7. Accessibility

Contrast measured against `--ku-white`:

| Token | Ratio | Verdict |
|---|---|---|
| `--ku-ink` | 14.2 | AA / AAA |
| `--ku-red` | 6.3 | AA (also as a white-on-red ground) |
| `--ku-purple` | 6.0 | AA |
| `--ku-blue` | 5.8 | AA |
| `--ku-amber` | 5.1 | AA |
| `--ku-muted` | 5.0 | AA |
| `--ku-green` | 4.9 | AA |
| `--ku-teal` | 4.9 | AA |
| `--ku-orange` | 3.7 | **decorative only** |
| `--ku-gold` | 1.6 | **decorative only** |

Rules this pass commits to:

- **Colour is never the only signal.** Palette states (shape + glyph), presence
  dots (glyph), section tabs (strikethrough), sidebar current item (left bar +
  weight), badges (leading glyph), code tests (✓/✕ + border), timer (pulse).
- **Visible focus everywhere.** `:focus-visible` is a 3px `--ku-blue` ring with
  2px offset, never removed.
- **44px targets**, in the consoles as well as the runner.
- **Semantics**: tabs are `role="tablist"`/`tab`/`tabpanel` with roving
  `tabIndex`; the stepper uses `aria-current="step"`; the palette sheet toggle
  uses `aria-expanded`/`aria-controls`; the zoom buttons use `aria-pressed` with
  an `.sr-only` name; `aria-current="page"` marks the sidebar item.
- **Alt text on question images stays enforced at four layers** (Pass 7). This
  pass did not touch that and must not.
- **`prefers-reduced-motion`** disables the timer pulse and every transition.
- **No interactive content inside a `<label>`** — the login show/hide button is
  a sibling tied by `htmlFor`.

---

## 8. Responsive

**Runner — mobile-first.**

- ≤48rem: palette becomes a fixed bottom sheet, collapsed by default, with the
  question/answered/marked summary on its always-visible strip. Action row is
  sticky above it. Timer shrinks but stays in the sticky header.
- 48–64rem: palette drops below the paper.
- \>64rem: palette is a sticky 19rem aside.

**Consoles — desktop → tablet.**

- \>64rem: sidebar + content.
- ≤64rem: sidebar becomes a horizontal scrolling nav strip above the content.
- ≤52rem: NAAC badge and the header's user text collapse (CSS only — the markup,
  and therefore the accessibility tree and every selector, is identical at all
  widths).

**Login** — ≤62rem the campus aside is hidden, so the form is never pushed below
the fold on the one screen that must work immediately.

### Why the bottom sheet is not a `<details>`

A closed `<details>` hides its content through the UA shadow tree, which a
desktop media query cannot reliably override — so a candidate who collapsed the
sheet on a phone and then rotated to a wide layout would have no palette at all.
`data-sheet-open` is simply not read above 48rem.

---

## 9. What Pass 14 did NOT do

- **No logic, schema, auth or security change.** No migration, no new RPC or
  SQL function, no change to `next.config.ts`'s CSP, no change to `proxy.ts`.
- **No new question types.** The reference sheets show twelve; at the time of
  this pass the engine had **ten**. "Image comprehension" on the sheets is an
  MCQ carrying a figure, which Pass 7 already supports and which is styled here.
  "Fill in the blanks" was not a built type, and adding it — an engine handler,
  a registry entry, grading, import mapping and QTI export — was a feature pass
  rather than a design one.

  > **Superseded by Pass 15**, which built `fill_in_blank` exactly as described
  > above. The engine now has **eleven** types; the inline-gap styling
  > (`.fib-stem`, `.blank-input`) was added to this design system in that pass
  > and follows every rule in §7. "Image comprehension" remains a styled MCQ and
  > is still not a separate handler, so the sheets' twelfth type does not exist
  > and is not planned.
- **No new dashboard queries.** Every stat tile counts rows the page already
  fetched. A dashboard figure that costs an extra round trip on every load is an
  operational decision, and this was not the pass to spend it in.
- **The exam builder did not become a wizard.** Its stage rail is
  informational and hides nothing: hiding stages would change how the builder is
  operated and would put elements an E2E spec drives out of the DOM.

---

## 10. Changing the brand

1. **Colour** — edit the `--ku-*` block in `app/globals.css`. Re-check §7's
   contrast table; the decorative-only rule applies to whatever the new light
   accents are.
2. **Artwork** — replace the three files in `public/assets/brand/`. If an
   extension changes, edit `BRAND_ASSETS`.
3. **Names** — edit `BRAND_TEXT`.
4. **Nothing else.** If a re-skin needs a component change, the component is
   reading the wrong layer.
