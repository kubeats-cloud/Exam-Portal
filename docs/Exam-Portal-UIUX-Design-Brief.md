# Exam Portal — UI/UX Design Brief

*A complete description of the interface to design. Paste this (whole or by section) into a design/UI-generation AI. Every screen and component below corresponds to functionality that is already built, so the design must cover these exact flows — don't invent new ones or drop any.*

---

## 1. What the product is

A university online examination portal. Universities conduct exams two ways on the same system: **on-campus** (students on lab PCs, controlled room) and **online** (students on their own laptops/phones, logging in with a university ID). It supports many question types and the full exam lifecycle: authoring a question bank → building and scheduling an exam → students sitting it with a timer and integrity controls → automatic and manual grading → releasing results. It handles ~500–600 students taking the same exam at once.

The visual identity is **its own, fresh and neutral-academic** (not yet branded to a specific university). Use a **placeholder wordmark/logo** — the real name and brand come later. Build everything on **design tokens** (colour, type, spacing, radius, elevation, motion) so a university's real colours and logo can be swapped in by changing tokens, not redrawing screens.

---

## 2. Design direction (the mood)

- **Modern and vibrant across the staff consoles** (admin, examiner, invigilator, dashboards, results) — real colour, gradient accents, energy, personality. These should feel like a polished modern SaaS product.
- **Calm and focus-first on the student exam runner** — this is the screen a student stares at for two hours under stress. Low-distraction, high-contrast, generous spacing, large readable text, vibrancy only as a restrained accent. Nothing on this screen should compete with the question.
- **Light and dark themes**, both required, both meeting WCAG AA contrast.
- Clean, confident, trustworthy — it's an exam system, so it must read as reliable and official, never gimmicky.

---

## 3. Accessibility & responsive requirements (non-negotiable)

- **WCAG 2.1 AA**: text contrast ≥ 4.5:1 in both themes; visible focus rings; full keyboard operation of every interaction; correct semantics (real radio/checkbox groups, labelled controls, ARIA where needed).
- **Colour is never the only signal.** Every status that uses colour also uses a shape, icon, or label (critical for the question palette and all status pills).
- **Readable by default**: base body text ~16–18px; the exam runner offers an A−/A/A+ text-size control.
- **Responsive**: the student runner is mobile-first and must work on a phone (palette becomes a bottom sheet, timer sticky on top, actions in a sticky bottom bar). Staff consoles are desktop-first but usable on a tablet.
- **Motion**: subtle; respect `prefers-reduced-motion`.
- Alt text is required on any image a question uses.

---

## 4. Roles (who sees what)

Seven roles, each with its own navigation and permitted screens:

1. **Student** — takes exams, sees own results.
2. **Examiner / Faculty** — builds and runs their own exams and question banks; grades written answers.
3. **Admin** (org-admin / super-admin) — everything examiners have, plus user & role management, org settings, branding, audit log, full monitoring.
4. **Invigilator** — live monitoring and control of an ongoing exam; identity verification.
5. **Grader** — the manual-grading queue only.
6. **Reviewer / Moderator** — read-only access to question banks (to vet questions before publish).
7. **Analyst** — read-only analytics and reports.

Navigation: staff roles use a **left sidebar** (grouped sections); the student uses a simple top bar on desktop and a **bottom nav** on mobile. Each role sees only its permitted nav items.

---

## 5. Screens to design

### 5.1 Authentication & entry
- **Login** — university ID or email + password, show/hide password toggle, optional one-time-code (OTP) field, an **"Sign in with university SSO"** button, clear error states (wrong password, locked-out-with-countdown, account disabled). Clean, centered, branded with the placeholder logo.
- **SSO redirect/callback** — a brief "signing you in…" state.
- **Account states** — "no access / not assigned any exam," "your account is locked, contact your invigilator."

### 5.2 Student
- **Student dashboard** — cards/list of exams: *available now*, *upcoming* (with date/time + countdown), *completed* (with result status: awaiting release / released). A clear primary "Start exam" affordance on an available exam.
- **Pre-exam flow** (before the timer starts):
  - **System check** — browser, connection, screen-size, camera (if proctored) checks with pass/fail ticks.
  - **Instructions & marking scheme** — rules, the palette legend, marking (e.g. +4 / −1), duration.
  - **Declaration** — a checkbox ("I understand I can't change answers after submitting"), then a prominent **"I'm ready — start"** button. The timer only starts here.
  - **Identity capture** (only when proctoring is on) — a **consent screen** stating exactly what's captured, why, and retention, with a **decline button of equal visual weight** that leads to a real alternative (e.g. sit in a lab). On consent: upload an ID-card photo + capture a webcam photo (live preview, capture button that's disabled until the camera is ready).
- **The exam runner** (the most important screen — design it carefully):
  - **Header**: exam name + subtitle (section, question count), a **large server-synced timer** (shows mm:ss / hh:mm:ss, turns amber at 10 min, red at 5 min), and an **autosave status chip** ("All answers saved ✓ 10:42:13" / "Saving…" / "Offline — stored on this device" (amber) / "Sync failed — retrying" (red)).
  - **Section tabs** (when the exam has sections) — the active section highlighted; locked/expired sections shown as locked.
  - **Question area**: question number, marks shown explicitly (+4 / −1), the question stem (may contain an image and math), and the answer input (varies by question type — see §6). Options are large, full-width, easy tap targets (≥44px tall); the selected one clearly highlighted.
  - **Question palette** (right rail on desktop, bottom sheet on mobile): a grid of numbered cells with **five states, each by colour AND shape**:
    - Not visited — neutral/grey square
    - Not answered (visited) — red, with a "!" / distinct shape
    - Answered — green, with a ✓
    - Marked for review — purple circle, with a flag
    - Answered & marked — purple circle + a green ✓ badge (a note must state this **is still evaluated**)
    - Plus a **legend with live counts** per state.
  - **Footer actions**: Previous · Mark for review & Next · Clear response · **Save & Next** (primary) · **Submit** (visually separated so it's never clicked by accident).
  - **Per-section timer** when the exam uses per-section timing; a clear **locked-section** state when a section's time runs out.
  - **Integrity warning overlay** (when enabled): a blocking modal on tab-switch / leaving fullscreen, stating the count ("Warning 2 of 3 — return to the exam"). Design the exceeded state too ("Your exam has been suspended").
  - **Submit flow**: a **summary modal** (answered / not-answered / marked counts, time remaining, list of unanswered questions as links back), a confirmation, then a **receipt screen** (submission time + an attempt reference ID + a calm "you're done" state).
  - **Offline/reconnect banner**.
- **Results**:
  - **Results list** — each exam with status (awaiting release / released) and score when released.
  - **Result detail** — a score display (a score ring/number), **pass/fail badge**, **section-by-section breakdown** with per-section bars, negative-marking line, and — when the exam allows it and results are released — an **answer review** (per-question, showing the student's answer and the correct answer).
- **Phone capture page** (for photo-answer QR-to-phone) — a minimal, cookie-less mobile page reached by scanning a QR on the desktop runner: take/upload a photo, see it upload, done. Must be dead simple on a phone.

### 5.3 Examiner / Faculty
- **Dashboard** — vibrant stat cards (live exams, students sitting, questions in bank, average score), a recent-exams table with status pills (Live / Scheduled / Draft), a prominent "New exam" button.
- **Question bank** — a list/table of questions with search and filters (type, topic/tags, difficulty, status); create/edit a question (authoring UI per type — see §6); question versions.
- **Import** — upload **XLSX / PDF / QTI**; a **dry-run review screen** showing parsed questions row by row with per-row validation errors flagged, an exclude toggle for unsupported items, and a "nothing imports until you confirm" guarantee; then commit.
- **Exam builder** — create an exam; add sections; add questions as **fixed** picks or **pool-draw rules** ("draw N from a pool filtered by tag/difficulty"); set the **marking scheme** (per-section scoring, negative marking, partial-credit policies); set **navigation** (free / linear / sectional) and **timing** (global / per-section); set the **integrity tier** and options (fullscreen, max-warnings, SEB-required, proctoring); **preview**; **publish** (which freezes an immutable version).
- **Scheduling** — set an exam window (opens/closes, timezone), **assign** to cohorts or individuals, set **per-student accommodations** (extra-time multiplier).
- **Grading queue** (shared with Grader role) — a list of pending manual items; open an item to see the response (essay rich text / uploaded file / photo), apply a **rubric**, enter a score + feedback; **blind marking** by default (no student identity shown); optional **double-marking** with a reconcile step.
- **Results & analytics** for own exams.

### 5.4 Admin
Everything the examiner has, plus:
- **Users & roles** — list/search users; bulk-import students (by batch/programme/department from a spreadsheet, with a preview); assign roles (scoped); manage **SSO role mappings** (map an IdP group → a portal role).
- **Org settings & branding** — upload logo, set brand colours (these feed the design tokens), org name.
- **Audit log** — a searchable, append-only log of staff/invigilator actions and attempt transitions.
- **Monitoring** — overview of all live exams.

### 5.5 Invigilator
- **Live board** — a near-real-time view of a schedule's attempts: each candidate's presence, progress (questions answered / time left), and **integrity flags**; sortable/filterable. Vibrant but information-dense.
- **Actions per candidate** (each needs a confirm + a reason field): **pause / resume**, **extend** (add time), **reopen** (a submitted or suspended attempt), **unlock** (a rate-limited login). All audited.
- **Identity verification** — review each candidate's ID-card photo + webcam capture side by side; **verify / reject** with a note.
- **Snapshot review** (when live proctoring is on) — a timeline of periodic webcam snapshots with flags.

### 5.6 Analyst
- **Analytics dashboards** — score distributions, per-question **difficulty** (percent correct) and discrimination, pass rates, per-cohort comparisons. **Accessible charts** (never colour-only; include labels/patterns). Exportable.

---

## 6. Question types — the UI for each (student view + authoring)

Design both the **student-facing input** and the **authoring form** for every type:

1. **MCQ — single answer** — radio options, full-width.
2. **MCQ — multiple answers** — checkbox options; show it clearly allows multiple.
3. **True / False** — two large choices.
4. **Numerical** — a number field with an **on-screen keypad**; authoring sets a tolerance.
5. **Fill in the blank** — one or more inline blanks.
6. **Matching** — a **two-column pairing UI** (prompts ↔ targets), drag-to-connect or dropdowns; accessible without a mouse.
7. **Ordering** — arrange items into the correct **sequence** (drag-reorder, keyboard-reorderable).
8. **Essay / descriptive** — a **rich-text editor** with an optional word-limit counter.
9. **File upload** — a **dropzone** (drag-drop + browse), file-type/size hints, upload progress.
10. **Photo answer** — three capture methods the student chooses: **upload a file**, **take a photo with the computer camera** (live preview + capture), or **scan a QR to use their phone** (shows the QR; the phone page uploads back). Show captured images as thumbnails with a retake option.
11. **Coding** — a **code editor** with a language selector and starter code, a **"Run visible tests"** button showing a per-test pass/fail result panel, and submit. (Hidden tests and the reference solution are never shown.)
12. **Image-based / comprehension** — questions whose stem carries an image, and **passage/comprehension groups** (a shared stimulus with several child questions).

Authoring for each: stem (rich text + image attach with required alt text), the type-specific answer config, marks, negative marks, tags, difficulty — all with inline validation.

---

## 7. Component inventory (design these as a reusable system)

- **Buttons** — primary, secondary, ghost/tertiary, destructive, icon-only; sizes (sm/md/lg); loading and disabled states.
- **Form controls** — text input, number input, textarea, **searchable select / combobox**, multi-select, checkbox, radio, toggle switch, **date & time picker** (with timezone), slider, **file dropzone**, **rich-text editor**, **code editor**. All with label, help text, error, and focus states.
- **Cards** — plain content cards and **vibrant gradient stat cards** (big number + label + subtle icon).
- **Tables** — sortable headers, pagination, row actions, status pills, empty/loading (skeleton) states.
- **Tabs & segmented controls** — including the exam **section tabs** and a screen/segment switcher.
- **Modals / dialogs** — confirmation, form, and the exam **submit-summary** modal.
- **Toasts / inline alerts / banners** — success, warning, error, info; plus the persistent **offline banner** and **consent banner**.
- **Badges / pills** — exam status (Live / Scheduled / Draft / Closed), result (Pass / Fail / Awaiting), role badges.
- **The question palette** — the 5-state colour+shape grid + legend + counts (described in §5.2).
- **Timer** — large, tabular-numeral, with amber/red threshold styles; a compact per-section variant.
- **Autosave status chip** — the four states in §5.2.
- **Progress indicators** — linear bars (section scores), a **score ring**, step indicators (the pre-exam flow).
- **Warning overlay** — the integrity-warning blocking modal with a count.
- **Rubric panel** — criteria with score inputs, used in grading.
- **QR display** and **camera capture** components.
- **Navigation** — sidebar (grouped, collapsible), student top bar, student mobile bottom nav, breadcrumb where useful.
- **Empty states, loading skeletons, error states, and a 404/no-access page** — for every list and screen.
- **Charts** — accessible bar/distribution/difficulty charts (colour + non-colour encoding).

---

## 8. Key states to show in the design

So the generated screens cover reality, include these states:
- **Exam status**: Draft → In review → Published → Scheduled → Open → Closed → Grading → Results released → Archived.
- **Attempt status**: not started → in progress → paused (by invigilator) → submitted / auto-submitted (timeout) / **suspended** (integrity) → graded → **results released**.
- **Results hidden until released** — before release a student sees only a receipt, never a score.
- **Integrity warnings** — normal, warning-issued, suspended.
- **Offline / reconnecting** — the runner keeps working and syncs on reconnect.

---

## 9. How to use this brief

Feed this whole document (or a role's section at a time) to the design/UI generation tool. Ask it for: a **token-based design system** (light + dark, AA contrast) first, then the screens in §5, using the components in §7, respecting the direction in §2 and the accessibility rules in §3. The **student exam runner** and the **admin dashboard** are the two screens to get right first — one calm, one vibrant. Everything here maps to built functionality, so the design should fit these flows exactly.
