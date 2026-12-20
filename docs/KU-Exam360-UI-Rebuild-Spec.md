# KU Exam360 — UI Rebuild Spec

**Goal:** rebuild the portal UI to match the KU Exam360 reference prototype exactly — same shell, same components, same KU theme — replacing the current generic scaffold. Light theme only.

**Golden rule:** every page shares ONE app shell and ONE component kit. Build those first, then each page just composes them. The current UI looks "AI/basic" because each page was styled ad hoc. Consistency is the whole point.

> Put every reference screenshot in `docs/design/reference/` and look at the matching one while building each page. The screenshots are the source of truth; this spec codifies the tokens and component structure behind them.

---

## 1. Design tokens (put in globals.css / Tailwind theme)

**Colors**
- `--ku-red: #B8232F` — primary: buttons, active nav, hero base, title accents
- `--ku-red-dark: #9E1E28` — button hover
- `--ku-gold: #FFC72C` / chart bars `#D9A520`→`#C08F1C` — accents, hero underline, bar charts
- `--ink: #1F2733` — headings
- `--text: #374151` — body
- `--muted: #6B7280` — subtitles, captions, table labels
- `--bg: #F5F6F8` — page background
- `--card: #FFFFFF` — card surface
- `--line: #EAECEF` — borders / dividers
- Status chips:
  - green (Active, Verified, Resolved, Completed, Enrolled, Published, Upcoming-positive): bg `#E7F6EC`, text `#1E7E45`
  - amber (Warning, Flagged, Pending, Draft): bg `#FDF3D7`, text `#8A6D1A`
  - red (Suspended): bg `#FBE4E4`, text `#B3261E`
  - neutral meta tag (e.g. "30 questions", "Remote"): bg `#EEF2F7`, text `#3A4A5E`

**Type:** Inter (or system-ui). Page title ~32px/700 ink. Subtitle ~15px/400 muted. Card title ~18px/600. Sidebar section label ~12px/600 uppercase tracked muted. Numbers in stat cards ~30px/700.

**Shape:** cards radius 16px, 1px `--line` border, shadow `0 1px 2px rgba(16,24,40,.05)`, padding 24–28px. Inputs/buttons radius 10px. Chips fully rounded. Toggles pill, green when on.

---

## 2. App shell (build once: `AppShell` wrapping all authenticated pages)

**Top header** (white, full-width, ~72px, border-bottom `--line`):
- Left: KU flame logo · thin divider · **NAAC A+** badge · thin divider · wordmark **"Exam360"** (bold) over "Examination Portal" (small muted).
- Right: **"Demo workspace"** pill (for production: the org name), bell icon with red dot, avatar circle (initials on tinted bg) + name (bold) over role/ID (muted). Student shows ID (e.g. KU-24018); staff shows "<Role> account".

**Left sidebar** (~260px, white, border-right):
- `WORKSPACE` label → role switcher box showing current role.
- `<ROLE> WORKSPACE` label → nav list: each item = outline icon + label. **Active = solid `--ku-red`, white text/icon, radius 10px.** Hover = light gray.
- Bottom: divider, "Login preview" (arrow icon), caption "KU Exam360 · UI prototype" (for production: version/tagline).
- Nav is **driven by a per-role config object** (see §4), not hardcoded per page.

**Content area** (`--bg`): breadcrumb row (home icon › Workspace › Page) → **PageHeader** (big title + muted subtitle, optional right-aligned primary/secondary action) → page content → centered muted footer "Karnavati University · KU Exam360 · …".

---

## 3. Component kit (build once, reuse everywhere)

1. **PageHeader** — title, subtitle, optional actions slot (right).
2. **Breadcrumb** — home icon + segments.
3. **StatCard** — label + small tinted square icon (top-right) + big number + caption. Tint color is a prop (green/amber/red/purple).
4. **StatusBadge** — variant: success | warning | danger | neutral.
5. **DataTable** — card wrapper with title + optional search box; gray header row; hoverable rows; cells support StatusBadge; right action column (eye/pencil icon + label link or outline button). Used by nearly every list page.
6. **Hero** (student dashboard / practice) — red gradient surface, optional campus photo blended right, gold short underline accent, eyebrow label, big title, meta pill row, CTA buttons.
7. **Button** — `primary` (solid red), `secondary` (white + border + icon), both with optional leading icon.
8. **Toggle**, **FormField** (label + input/select with chevron), **FileDrop** (upload card with cloud icon + "Choose File" + demo button).
9. **Wizard** (create examination) — left vertical numbered steps (active = amber/red), "Step n of 8" + progress bar, content card with 2-col form grid, Previous/Continue.
10. **Progress bar** (gold), **BarChart** (gold bars) for dashboards, **FAQAccordion**, **InfoNote** (muted rounded box with lock/shield icon).

---

## 4. Pages per role (nav config + what each page composes)

Build each page by matching its screenshot; all use AppShell + the kit above.

**Auth — Login** (`docs/design/reference/login.*`): split screen. Left = campus photo (gold diagonal accent at corner). Right = KU + NAAC logos, "Examination Portal" (gold underline), subtitle, "Preview role" select, "Student / Staff ID" input (person icon), "Password" input (lock + eye toggle), "Forgot password?", solid red "Sign in".

**Student** — nav: Dashboard, My examinations, Exam schedule, My results, Practice test, My profile, Help centre.
- Dashboard: Hero (next exam, date/time/mode pills, "Prepare for examination" + proctored tag) → 4 StatCards (Upcoming / Completed / Results published / Readiness) → "My examinations" DataTable + "Exam schedule" date-rail → "Upcoming assessments" cards.
- My examinations: tabs (All/Upcoming/Completed) + exam cards (icon, status chip, code·semester, date, time·duration, mode + question-count chips, "View examination").
- Exam schedule: DataTable (Examination, Date, Time, Duration, Mode, Status, Details) + "Export schedule".
- My results: 3 StatCards + "Published results" DataTable (Exam, Score, Grade, Status, Scorecard).
- Practice test: "Interactive practice assessment" red Hero (course · demo paper, questions·minutes, "Launch practice test") + InfoNote.
- My profile: card with avatar + identity, 2-col form (Display name, Student ID, Department, Semester), "Save profile".
- Help centre: campus-photo banner "Before your examination" + FAQAccordion + "Contact support".
- **Exam runner** (reskin the existing NTA-style palette to these tokens — not shown in refs; keep the palette, apply the shell-less exam chrome in KU red/gold, white bg).

**Invigilator** — nav: Live overview, Incident review, Identity verification, Student sessions, Proctoring policies, Help centre.
- Live overview: 4 StatCards (Active/Flagged/Suspended/Submitted) → student session cards (camera placeholder, name, ID, status chip, warnings) + "Recent integrity events" rail.
- Incident review: "Incident timeline" DataTable (Time, Student, Event, Status chip, Inspect).
- Identity verification: DataTable (Student, ID card, Photograph, Status, Review).
- Student sessions: search + DataTable (Student, Student ID, State, Warnings n/3, Inspect).
- Proctoring policies: 2-col — "Warning configuration" (Allowed warnings, When-limit-exceeded select, toggles) + "Policy preview" (amber note, exception handling, "Try warning simulator"). "Save policy" top-right.
- Help centre: same pattern as student.

**Admin / super_admin** — nav: Overview, Examinations, Create examination, Question bank, Import questions, Student management, Schedules & batches, Proctoring policies, Live proctoring, Identity reviews, Evaluation, Results & analytics, System settings, Audit logs.
- Overview ("Examination command centre"): "Create examination" top-right → 4 StatCards → "Examination participation" gold BarChart + "Operational overview" progress bars → "Upcoming examinations" DataTable + "Recent activity" rail.
- Examinations: search + "Export" + DataTable (Examination, Date, Duration, Mode, Questions, Status, Manage) + "Create examination".
- Create examination: Wizard (8 steps: Basic information, Question paper, Marking scheme, Schedule & eligibility, Proctoring settings, Answer upload settings, Results & release, Review & publish). Step 1 = 2-col form (name, course code, delivery mode, department, semester, exam type).
- Question bank: "Import questions" + "Add question" → 4 StatCards (Total/Image/Handwritten/Descriptive) → "All questions" search + DataTable (ID, Question, Type chip, Difficulty, Marks, Preview/Edit) + "Export bank".
- Import questions: 2 FileDrop cards (Structured spreadsheet CSV/XLSX; PDF-assisted) + "Download CSV template".
- Student management: "Add student" → "Student directory" search + DataTable (avatar+Student, Student ID, Department, Status, View profile) + "Export roster".
- Schedules & batches: 3 StatCards (Eligible cohorts/Campus/Remote) + "Scheduled sittings" DataTable.
- Evaluation ("Answer evaluation"): 2-col — "Student response" (attachment preview) + "Evaluation workspace" (student, question, rubric rows with marks, marks input) + "Next student".
- Results & analytics: "Export results" → 4 StatCards → "Performance distribution" BarChart + "Result publication" (note + "Publish sample results").
- System settings: 2-col — "General configuration" (Institution, Timezone, Default duration) + "Platform preferences" (toggles) + "Save settings".
- Audit logs: "Export audit" → "Event logs" search + DataTable (Timestamp, Actor/student, Event, Status).

**Examiner** reuses the admin component set for its subset (Question bank, Import, Exam builder, Evaluation, Schedules, Results) via its own nav config.

---

## 5. Build order (for Claude Code)

1. Tokens in globals.css + Tailwind theme.
2. AppShell (header + sidebar + content wrapper) + role nav config.
3. Component kit (§3) with Storybook-free manual check.
4. Reskin pages role by role against the screenshots: Student → Invigilator → Admin → Examiner. Exam runner last.
5. Keep all existing data wiring / server components intact — this is a presentational reskin, not a logic change. Don't touch auth, RLS, or API calls.
6. Verify: `npm run build` green, Playwright E2E still passing (update selectors only where markup changed), and each page visually matches its reference screenshot.
