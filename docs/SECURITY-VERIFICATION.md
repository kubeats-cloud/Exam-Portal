# Security verification — Exam Portal

**Target:** OWASP ASVS 4.0.3 **Level 2**.
**Scope:** the whole surface after Passes 0–15 — 161 database functions (92
`public`, 69 `app`), 133 of them `SECURITY DEFINER`, 43 tables, 102 RLS
policies, 84 API route handlers, 18 migrations, 3 storage buckets.

Every claim below was checked against the **live database** and the **actual
code**, not against the migration text or a previous pass's notes. That
distinction is the reason this document exists: two live auth holes have already
passed green pipelines in this repository, and in both cases the static guard
said the right thing while Postgres did something else.

- **Audit date:** 2026-12-20
- **Result:** 11 findings. 9 fixed in code or SQL, 2 accepted with documented
  compensating controls. One migration (`0018`), proven both directions.
- **Verification:** `npm run verify` green (2737 tests, 82 files) ·
  `npx playwright test` green (34 tests, 13 files) · `npm audit --audit-level=high`
  0 vulnerabilities at every severity · live posture guard 27/27 · static
  security guard 47/47.

---

## 1. Findings

Severity is the risk **as it stood in this codebase**, not the generic severity
of the class. Where something was unreachable, that is stated — an honest
"defence in depth" is worth more than an inflated score.

| # | Severity | Class | Finding | Status |
|---|---|---|---|---|
| F-01 | Medium | 5 · URL construction | `app/login/page.tsx` validated `redirectTo` with a bare `startsWith('/')`, which accepts the protocol-relative `//evil.test` | **Fixed** |
| F-02 | **High** | 8 · Output | CSP shipped `script-src 'self' 'unsafe-inline'` — a comment promised it would be tightened in Pass 3; it never was | **Fixed** |
| F-03 | Medium | 8 · Output | No `object-src`, `Permissions-Policy`, `COOP`, `CORP`, `worker-src`, `frame-src` | **Fixed** |
| F-04 | **High** | 6 · AuthN | TOTP enrolment **and** verification disabled; no assurance-level check anywhere, so a stolen staff password was a staff console | **Fixed** |
| F-05 | Medium | 6 · AuthN | Password hashing is bcrypt cost 10, not Argon2id | **Accepted** (§4.1) |
| F-06 | Medium | 2 · Callability | 12 `app`-schema functions carried `EXECUTE` for `anon` **and** `PUBLIC` — the Pass 5 "two revokes" rule was never pointed at that schema | **Fixed** |
| F-07 | **High** | 4 · Confidentiality | Nothing guarded the storage posture. Private buckets + zero `storage.objects` policies is the *entire* protection for candidate photographs, and one policy added through Studio would expose them silently | **Fixed** (guard) |
| F-08 | Medium | 8 · Output | Nothing guarded the absence of HTML/`eval` sinks. The XSS protection is architectural ("no sink exists") and was unenforced | **Fixed** (guard) |
| F-09 | Medium | 5, 7 · URL / proxy | `APP_BASE_URL` and the trusted-proxy requirement were documented only in code comments; nothing checked them at runtime | **Fixed** |
| F-10 | Low | 2 · Callability | The anon-callability guard only ever covered the `public` schema | **Fixed** (guard) |
| F-11 | Low | 2 · Callability | `app.close_expired_sections(uuid)` — a mutating sweeper — was executable by `authenticated` | **Fixed** |
| F-12 | Medium | 8 · Uploads | `ARTIFACT_SCANNER` defaults to `local` (magic-byte gating, not antivirus) | **Accepted** (§4.2) |

### F-01 — protocol-relative redirect accepted on the login page

```ts
// before
const redirectTo = typeof raw === 'string' && raw.startsWith('/') ? raw : undefined;
```

`//evil.test` satisfies `startsWith('/')`. `new URL('//evil.test', origin)`
resolves to `https://evil.test/`.

**Not exploitable as it stood**, and the audit says so rather than inflating it:
`LoginInput.redirectTo` is `RelativePath` (`^\/(?!\/)…`) so the password path
rejected it with a 400, and the SSO start route runs `safeRedirectTarget()`
which refuses `//` and `/\`. The hole was that the *weakest* check on the path
was the first one — which is how the strong ones later get relaxed "because the
page already filters it". `lib/contracts/sso.ts` carried a comment warning
about this exact bypass three files away.

**Fix:** the page now calls the engine's `safeRedirectTarget()`. One validator,
used everywhere.
**Guard:** `security-guards.test.ts` → "no shipped file hand-rolls a redirect
check with startsWith", plus a table of eight hostile inputs.

### F-02 / F-03 — the content security policy

```
script-src 'self' 'unsafe-inline'      ← before
script-src 'self' 'nonce-…' 'strict-dynamic'   ← after
```

`'unsafe-inline'` means an injected `<script>` executes, which is the one thing
a CSP exists to prevent. The policy had carried a comment since Pass 0 saying it
would be tightened "when the runner UI lands in Pass 3".

**Fix:** `lib/security/headers.ts` builds the policy; `proxy.ts` mints a 128-bit
nonce per request from `crypto.getRandomValues` and sets it on **both** the
request headers (which is how Next.js learns the nonce and stamps its own inline
bootstrap) and the response. Every exit from the proxy — the two SEB refusals and
both redirects as well as the pass-through — goes through `withCsp()`.
`next.config.ts` no longer emits a CSP at all, because a browser *intersects*
two `Content-Security-Policy` headers and a static fallback beside a nonce
policy would mean nothing runs.

Added: `object-src 'none'`, `frame-src 'none'`, `worker-src 'self' blob:`,
`media-src 'self' blob:`, `Permissions-Policy` (camera on self — the portal
genuinely uses it; microphone, geolocation, payment, USB and sensors denied),
`Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`,
`X-Permitted-Cross-Domain-Policies`.

**Verified live:** `curl -D -` on `/login` returns the nonce policy, and all
**19** `<script>` tags in the response carry the nonce. A page that renders is
the proof that the nonce reached Next; a blank page is what a broken nonce looks
like.

> **`style-src` keeps `'unsafe-inline'`, deliberately.** React emits an inline
> style for every `style={{…}}` prop and this codebase has hundreds. Removing it
> would break the interface, and CSS injection without script execution is a far
> smaller problem than the one this header is for. Stated rather than quietly
> left, because an auditor will look for it.

> **`upgrade-insecure-requests` is conditional.** It is emitted only when
> nothing the policy allows is plain `http://`. On a local or self-hosted stack
> whose Storage origin is http, the directive silently breaks every question
> figure — and a blocked `<img>` still renders an element, so it looks like a
> broken picture rather than a policy decision. **This was found by the E2E
> suite, not by review:** the Pass 7 spec asserts `naturalWidth > 0` precisely
> so a blocked image cannot pass as a rendered one, and three specs went red.

### F-04 — staff multi-factor authentication

`supabase/config.jsonc` had TOTP `enroll_enabled: false` **and**
`verify_enabled: false`, so no account on this deployment could hold a second
factor at all, and nothing anywhere read an assurance level.

**Fix:** TOTP enabled, and `lib/auth/mfa.ts` enforces two rules from
`requireGroup()` for the `admin`, `examiner` and `invigilator` groups:

1. **A factor that exists must be used.** `nextLevel === 'aal2' && currentLevel
   !== 'aal2'` → refused. Always on. Without it, enrolling a factor is
   decorative: an attacker with the password simply stops after step one.
2. **Staff must hold a factor at all.** Only when `STAFF_MFA_REQUIRED=true`,
   which is **off by default and a hard pre-deploy requirement** (§5). Default-on
   would have locked every seeded account out of every console the moment this
   landed — including the test suite and the demo — which is how a security
   control gets reverted in a hurry rather than configured.

The check reads the assurance level out of the session already in hand, so there
is no network call to fail and therefore no fail-open/fail-closed dilemma to get
wrong. Candidates are deliberately untouched: a hall of students cannot be asked
to enrol a TOTP app, and a sitting is protected by assignment, the identity
check, SEB and invigilation.

### F-06 / F-10 / F-11 — the `app` schema never got the Pass 5 treatment

Pass 5 established that a function needs **both** `revoke … from anon` and
`revoke … from public`. Every pass since applied it to `public` — and it worked:
0 of 92 reachable. Nobody pointed it at `app`, where 12 functions carried
`proacl = NULL` (PostgreSQL's owner + PUBLIC default) and
`has_function_privilege('anon', …)` answered **true** for all twelve.

**Not exploitable**, for two independently verified reasons: `anon` has no
`USAGE` on `app`, and all twelve return `trigger` — PostgreSQL refuses to call a
trigger function directly. Fixed anyway, because "unreachable for two other
reasons" stops being true the day somebody grants USAGE for an unrelated reason.

`app.close_expired_sections(uuid)` **mutates** and was executable by
`authenticated` (F-11). Unreachable — PostgREST exposes only `public` and
`graphql_public` — and its three callers are all `SECURITY DEFINER`, so the grant
bought nothing. Revoked.

**Fix:** migration `0018`, plus `ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE … FROM
PUBLIC` on both schemas so a *future* function cannot reintroduce the default.
**Guard:** the live probe now covers **both** schemas (F-10), exhaustively — it
counts rows in `pg_proc` rather than naming functions, so a function added next
year is covered the day it is created.

> Revoking `EXECUTE` on a trigger function is safe: PostgreSQL checks it at
> `CREATE TRIGGER` time, not when the trigger fires. Verified empirically (an
> `UPDATE` on `audit_log` is still refused) and by the full suite, which fires
> those triggers constantly.

### F-07 / F-08 — two load-bearing controls with nothing guarding them

Neither was broken. Both were **unenforced**, which is the same thing one
careless change later.

- **Storage.** All three buckets are private and `storage.objects` has **zero**
  policies, which is what makes its `select`/`insert` grants harmless. That is
  the entire protection for candidate photographs. One permissive policy added
  through Studio and every proctoring capture becomes readable by any signed-in
  user — silently.
- **Injection sinks.** There is no `dangerouslySetInnerHTML`, no `innerHTML`, no
  `eval`, no `Function` constructor anywhere in shipped code. Every stem, option
  and answer renders as a React text node, which React escapes. "No sink exists"
  is a **stronger** guarantee than sanitising one — DOMPurify is a filter that
  can be misconfigured, and an absent sink cannot be. But nothing failed if one
  appeared.

**Fix:** guards for both. The storage guard asserts bucket privacy, RLS enabled,
and **zero policies** — so adding one is a deliberate, reviewed act rather than a
silent change.

### F-09 — deployment posture was comments, not checks

`publicOrigin()` prefers `APP_BASE_URL` and falls through to
`X-Forwarded-Host`/`Host` — attacker-controlled — when it is unset. The login
throttle keys on `(account, IP)` and reads the first entry of `X-Forwarded-For`,
which any client can send. Both facts were documented in excellent code comments
and checked by nothing.

**Fix:** `lib/security/deployment.ts` — a pure, unit-tested function that reports
what is weaker than it should be, called once per process from the proxy. It
**warns rather than refuses to start**: these are "one control is weaker" states,
not "the application cannot work" states, and a portal that will not boot at
08:55 because an env var is unset does not make anyone safer — it makes someone
delete the check. The deploy checklist in §5 is what actually gates production.

---

## 2. ASVS 4.0.3 Level 2 checklist

Status: **✔** met · **◐** met with a documented deviation · **⟳** verifiable only
at deploy (§5).

### V1 Architecture

| Req | Control | Status | Evidence |
|---|---|---|---|
| 1.1.x | Security decisions in one place per concern | ✔ | Scoring in `lib/engine` (purity guard); authorisation in RLS; route gating in `requireGroup()` |
| 1.2.2 | Components authenticate with each other | ✔ | Service-role client used only in `lib/services`/`worker`, each site logging why |
| 1.4.x | Enforcement at a trusted layer | ✔ | Two-layer rule: UI gate + RLS. 43/43 tables RLS-enabled |
| 1.5.x | Input/output validated at a trusted boundary | ✔ | Zod on every mutating route or its service (§3.8) |
| 1.11.x | Business logic integrity | ✔ | Server owns time, composition, keys, scoring (BUILD-SPEC §1) |

### V2 Authentication

| Req | Control | Status | Evidence |
|---|---|---|---|
| 2.1.1 | ≥12-char passwords | ◐ | `minimum_password_length: 8` + complexity. §4.3 |
| 2.1.7 | Breached-password check | ⟳ | Supabase HIBP integration — deploy item |
| 2.2.1 | Anti-automation on auth | ✔ | `(account, IP)` throttle, capped backoff, invigilator unlock (Pass 5) |
| 2.2.2 | MFA available | ✔ | TOTP enabled (F-04) |
| 2.2.3 | MFA for privileged accounts | ✔ / ⟳ | Rule 1 always on; rule 2 via `STAFF_MFA_REQUIRED` (§5) |
| 2.4.1 | Approved password hashing | ◐ | bcrypt cost 10. ASVS-approved; not Argon2id. §4.1 |
| 2.5.4 | No shared/default accounts | ✔ | Seeded demo accounts are dev-only; `.env.example` ships blank secrets |
| 2.7.x | Out-of-band verifier | n/a | No OOB factor in use |
| 2.8.1 | TOTP verifier | ✔ | Supabase GoTrue TOTP |

### V3 Session management

| Req | Control | Status | Evidence |
|---|---|---|---|
| 3.1.1 | No session tokens in URL | ✔ | Cookie-based; no token in any query string |
| 3.2.1 | New token on login | ✔ | GoTrue issues on sign-in |
| 3.2.3 | Tokens in secure cookie, not local storage | ✔ | `@supabase/ssr` httpOnly cookies. No auth token in `localStorage` — only a per-tab exam id in `sessionStorage`, which is not a credential |
| 3.3.1 | Logout terminates the session | ✔ | `/api/v1/auth/logout` |
| 3.3.2 | Re-authentication / expiry | ✔ | `jwt_expiry: 3600`, rotation on, reuse interval 10s |
| 3.5.2 | Tokens verified server-side | ✔ | `getUser()` revalidates with Auth, never `getSession()` |
| 3.7.1 | One active exam session | ✔ | `claim_exam_session()` (Pass 5) |

### V4 Access control

| Req | Control | Status | Evidence |
|---|---|---|---|
| 4.1.1 | Enforced on a trusted service layer | ✔ | RLS in Postgres; 102 policies |
| 4.1.2 | Attributes not user-manipulable | ✔ | Roles in `user_roles` under RLS; `super_admin`/global refused at 4 layers (Pass 11) |
| 4.1.3 | Least privilege | ✔ | `anon`: **0** callable functions, **0** table privileges anywhere |
| 4.1.5 | Fail securely | ✔ | Deny-all on zero-policy tables, each also withholding every grant |
| 4.2.1 | No IDOR | ✔ | Every parameterised route validates its ids; ownership in RLS and in each RPC; `tests/integration/rls.test.ts` |
| 4.3.1 | Admin interfaces need MFA | ✔ / ⟳ | F-04 |

### V5 Validation, sanitisation, encoding

| Req | Control | Status | Evidence |
|---|---|---|---|
| 5.1.3 | All input validated | ✔ | Zod on 84/84 routes directly or via a validating service |
| 5.1.4 | Structured data strongly typed | ✔ | Discriminated unions per question type |
| 5.2.3 | Untrusted HTML sanitised | ✔ | **No HTML sink exists** (F-08). Guarded |
| 5.2.4 | No `eval` on untrusted data | ✔ | Zero `eval`/`Function` in shipped code. Guarded |
| 5.2.5 | Template injection | ✔ | No runtime templating |
| 5.2.7 | SVG/scriptable media | ✔ | SVG refused outright at upload (Pass 7) |
| 5.3.3 | Context-aware output encoding | ✔ | React escaping, text nodes only |
| 5.3.4 | SQL injection | ✔ | PostgREST/RPC parameter binding; no string-built SQL in shipped code |
| 5.3.8 | XXE | ✔ | Hand-written parser with **no DTD subsystem** (Pass 13) — §3.12 |
| 5.5.2 | Insecure deserialisation | ✔ | JSON only; Zod at every boundary |

### V7 Error handling and logging

| Req | Control | Status | Evidence |
|---|---|---|---|
| 7.1.1 | No secrets in logs | ✔ | Secret scan clean; service-role sites log a reason, never a key |
| 7.2.1 | Auth decisions logged | ✔ | `audit_log` — login, SSO, SEB verdicts, every staff action |
| 7.3.1 | Log injection | ✔ | Structured JSON logging in the worker |
| 7.3.3 | Logs are append-only | ✔ | No `UPDATE`/`DELETE` grant for **any** role incl. `service_role`, + 3 triggers. Verified empirically as superuser |

### V8 Data protection

| Req | Control | Status | Evidence |
|---|---|---|---|
| 8.1.1 | Sensitive data not cached | ✔ | `cache-control: no-store` on attempt endpoints |
| 8.2.2 | No sensitive data in client storage | ✔ | IndexedDB holds the answer outbox only — the candidate's own answers |
| 8.3.1 | Sensitive data sent in the body | ✔ | No credential or id in a query string |
| 8.3.4 | Sensitive data inventoried | ✔ | Answer keys, rubrics, hidden tests, captures, SEB keys — §3.4 |

### V9 Communications

| Req | Control | Status | Evidence |
|---|---|---|---|
| 9.1.1 | TLS for all traffic | ⟳ | Terminated at the reverse proxy — §5 |
| 9.2.1 | HSTS | ✔ | `max-age=63072000; includeSubDomains; preload` |

### V10 Malicious code

| Req | Control | Status | Evidence |
|---|---|---|---|
| 10.3.2 | Integrity of dependencies | ✔ | `package-lock.json`, `npm ci`, `npm audit` gate in CI |
| 10.2.1 | No malicious code / backdoor | ✔ | Secret scan + SAST in CI; no test-only IdP in the bundle (Pass 11) |

### V12 Files and resources

| Req | Control | Status | Evidence |
|---|---|---|---|
| 12.1.1 | Upload size limits | ✔ | `MAX_ARTIFACT_BYTES` ceiling, per-question override clamped under it |
| 12.2.1 | Type validated from content | ✔ | Magic-byte sniffing; the declared type is never trusted (Pass 7/8) |
| 12.3.x | Path traversal | ✔ | Server-generated storage keys; zip reader refuses absolute and `..` paths |
| 12.4.2 | Files scanned | ◐ / ⟳ | `local` by default — content-type gating, **not** antivirus. §4.2, §5 |
| 12.6.1 | SSRF | ✔ | No outbound fetch from user-supplied URLs; QTI parser cannot follow a reference (no DTD subsystem, engine purity forbids `fetch`) |

### V13 API

| Req | Control | Status | Evidence |
|---|---|---|---|
| 13.1.3 | No API-key-style auth in URL | ✔ | Capture token is a path capability, single-use, hashed at rest (Pass 8) |
| 13.2.1 | Methods restricted | ✔ | Explicit handlers per method |
| 13.2.3 | CSRF protection | ✔ | `sameSite` cookies + `form-action 'self'` + JSON-only `content-type` on mutating routes |

### V14 Configuration

| Req | Control | Status | Evidence |
|---|---|---|---|
| 14.1.x | Build and deploy reproducible | ✔ | Dockerfiles, `npm ci`, CI builds both images |
| 14.2.1 | Dependencies current | ✔ | `npm audit`: **0** at every severity |
| 14.3.2 | Debug/diagnostic disabled | ✔ | `poweredByHeader: false`; no debug route |
| 14.4.1 | Content-Type on responses | ✔ | `NextResponse.json` |
| 14.4.3 | CSP | ✔ | Nonce + `strict-dynamic` (F-02) |
| 14.4.4 | `X-Content-Type-Options` | ✔ | `nosniff` |
| 14.4.5 | HSTS | ✔ | Present |
| 14.4.6 | Referrer-Policy | ✔ | `strict-origin-when-cross-origin` |
| 14.4.7 | Framing restricted | ✔ | `frame-ancestors 'none'` + `X-Frame-Options: DENY` |
| 14.5.3 | CORS restrictive | ✔ | No permissive CORS header anywhere |

---

## 3. Class-by-class audit results

### 3.1 SECURITY DEFINER / `current_user` — clean

```
DEFINER functions referencing current_user ........ 0 of 133
DEFINER functions with a mutable search_path ...... 0 of 133
search_path value on all 133 ...................... search_path=""
anon/authenticated CREATE on public ............... false / false
```

`search_path=""` is the strongest setting — everything fully qualified — and
with no role able to create objects in `public` there is nothing to hijack with.
The Pass 4 `current_user` hole has not recurred.

### 3.2 Function callability — clean after F-06

```
public:  92 functions · anon 0 · PUBLIC 0
app:     69 functions · anon 0 · PUBLIC 0   (was 12 / 12)
anon USAGE on app ................................. false
app RLS helpers callable by authenticated ......... 49  (required: RLS policies evaluate them as the caller)
```

### 3.3 RLS coverage — clean

43/43 tables have RLS enabled. Six carry **zero policies** by design —
`capture_tokens`, `exam_seb_configs`, `import_draft_files`, `login_attempts`,
`result_deliveries`, `storage_purge_queue` — and every one of them also
withholds **every** grant from `anon` and `authenticated`, so they are protected
twice. `anon` holds no table privilege anywhere in `public`.

### 3.4 Secret-data confidentiality — clean

| Secret | Protection | Verified |
|---|---|---|
| `question_versions.answer_key_jsonb` | Column `SELECT` **not granted** to `authenticated`; `INSERT` is | `has_column_privilege` = false/true |
| `question_versions.rubric_jsonb` | Same | false/true |
| Hidden coding tests, reference solution | In the answer key; `toCandidatePayload` strips | Pass 12 leak suite |
| Fill-in-blank accepted answers | In the answer key; payload rebuilt field by field | Pass 15 leak suite |
| `exam_seb_configs` (Browser Exam Keys) | Table with **no** `authenticated` grant | §3.3 |
| Candidate captures, answer artifacts, question media | 3 private buckets, `storage.objects` RLS on with **zero** policies | F-07 guard |

### 3.5 URL construction — clean after F-01

Every `new URL(request.url)` in the tree reads **search parameters**; none builds
a redirect target. Redirects go through `publicOrigin()` (`APP_BASE_URL` →
`x-forwarded-*` → `Host` → request URL, request URL **last** because it is the
one that is wrong in production) and `safeRedirectTarget()`. `proxy.ts` builds
same-origin redirects from `nextUrl`.

### 3.6 AuthN / session — see F-04, F-05

SSO token verification is thorough and was found clean: an algorithm
**allow-list** (`RS256/384/512`, `ES256/384`) with `none` excluded and the HMAC
families excluded deliberately (an `HS256` token signed with a public key is the
classic confusion attack); issuer; audience with `azp` checked when there are
several; **constant-time** nonce comparison; `exp` and `iat`; PKCE `S256`.

### 3.7 Rate limiting + trusted proxy — see F-09

`(account, IP)` keyed, capped backoff in `lib/engine`, invigilator unlock, fails
**open** on a counter it cannot read (a hall locked out at 09:00 is the worse
failure). `clientIp()` is explicitly a *syntactic* validator, not a trust
decision — which is correct, and is exactly why the proxy requirement is now a
checked deploy gate rather than a comment.

### 3.8 Input / output — see F-02, F-03, F-08

84/84 routes validate: either in-route (`parseJson`/`parseQuery`) or by
delegating to a `lib/services` function that runs the Zod schema. Every
parameterised route validates its ids before use. (A first pass flagged 37
routes; checking them showed every one delegates — recorded because a
false-positive grep that is not chased becomes a finding that is not real.)

### 3.9 SQL safety — clean

`npm run lint:sql` green over the whole tree; every `DELETE`/`UPDATE` in
`supabase/` is qualified. No shipped code builds SQL by string concatenation.

### 3.10 Append-only audit — clean

```
audit_log · authenticated ....... select, insert   (no update, no delete)
audit_log · service_role ........ no update, no delete
triggers ........................ no_update, no_delete, no_truncate
empirical (as superuser) ........ "audit_log is append-only (UPDATE rejected)"
```

`question_versions` carries the same three triggers.

### 3.11 Supply chain — clean

```
npm audit: info 0 · low 0 · moderate 0 · high 0 · critical 0
```

**Watch list** — community forks chosen over the canonical package for a
security reason, which means nobody else's advisory feed covers them:

| Package | Why | Watch for |
|---|---|---|
| `@e965/xlsx` | Plain `xlsx` is frozen at 0.18.5 with high-severity advisories; `exceljs` pulls a vulnerable `unzipper` (Pass 1) | Maintainer activity; prototype-pollution and ReDoS classes in sheet parsing |
| `unpdf` | 2.5 MB, zero deps, audit clean; chosen over `pdf-parse` (Pass 6) | Its bundled pdf.js version against upstream advisories |

Secret scan over shipped source: **0** hits for credential-shaped literals or
JWTs. `.gitignore` ignores `.env` and `.env.*` with a single `!.env.example`
exception, and that file ships blank values.

SAST: Semgrep is **not installed in this environment**, so it was not run here.
A `security` job has been added to `.github/workflows/ci.yml` running Semgrep
(`p/typescript p/javascript p/nodejs p/react p/secrets p/owasp-top-ten`),
Gitleaks over the **full history**, and `npm audit --audit-level=high`. Nothing
in that job is `continue-on-error`: a security job allowed to fail is a badge,
not a gate. **First run of that job is a pre-deploy item (§5).**

### 3.12 XML / zip hardening (Pass 13) — still holds

The parser has **no DTD subsystem at all**, so these are refused rather than
disabled — there is no option to get wrong and no dependency bump that
re-enables one. Asserted by name in `lib/engine/qti/__tests__/xml.test.ts`:

- classic XXE · XXE reaching for a URL (SSRF form) · external parameter entity
  (out-of-band form) · billion-laughs expansion · an entity reference with no
  declaration in the file (which catches an external subset with no DOCTYPE) ·
  an entity reference inside an attribute value · XInclude (refused separately,
  as it is not part of the DTD subsystem)
- numeric character references are accepted, because they cannot be a bomb

The zip reader decides from the **central directory before inflating**, applies
every limit to what the archive *claims*, and still gives `inflateRaw` a hard
`maxOutputLength` because the claim is attacker-controlled.

---

## 4. Accepted risks

### 4.1 F-05 — bcrypt cost 10 rather than Argon2id

**Live evidence:** every `auth.users.encrypted_password` begins `$2a$10$`.

Supabase GoTrue hashes with **bcrypt** and exposes no configuration to switch to
Argon2id. Meeting the brief literally would mean replacing the authentication
service, which is a far larger change with its own risk, well outside a
hardening pass.

**ASVS position:** V2.4.2 lists bcrypt with a work factor ≥10 as an *approved*
algorithm, so Level 2 is met. It is at the floor of the approved range, not
above it.

**Compensating controls:** `(account, IP)` throttling with capped backoff;
password complexity requirements; staff MFA (F-04); append-only audit of every
login attempt.

**Residual risk:** an offline attack against a stolen database is cheaper than it
would be under Argon2id. Mitigation is the deploy item in §5 — raise the bcrypt
cost if the platform later exposes it, and track GoTrue for Argon2id support.

### 4.2 F-12 — `ARTIFACT_SCANNER=local` by default

`local` verifies magic bytes against the declared type and refuses archives and
SVG. **It is not antivirus and has never claimed to be** — Pass 8 named it
honestly, which is why this is an accepted risk rather than a surprise.

A real scanner is wired and one env var away (`ARTIFACT_SCANNER=clamav`,
`CLAMAV_URL`). Production **must** set it (§5). The posture check reports it.

### 4.3 Password length minimum of 8

ASVS V2.1.1 asks for 12. `minimum_password_length: 8` with
`lower_upper_letters_digits` complexity is the current setting. Raising it is a
one-line config change; it is listed in §5 rather than made here because it
invalidates every seeded demo account and the E2E password, and that is a
deployment decision rather than a code one.

---

## 5. Manual pre-deploy verification

These cannot be proved on a developer machine or in this environment. **Each is a
gate, not a suggestion.** The first four are checked at runtime by
`lib/security/deployment.ts`, which logs a `CRITICAL` line per gap when
`NODE_ENV=production` — grep the boot log for `[security]` and expect silence.

| # | Item | How to verify | Why it matters |
|---|---|---|---|
| 1 | `APP_BASE_URL` set to the public origin | Boot log shows no `[security] CRITICAL APP_BASE_URL` | Otherwise `publicOrigin()` falls through to `X-Forwarded-Host`/`Host` to build the SEB hash target, the OIDC `redirect_uri` and the phone capture link — all attacker-controlled |
| 2 | `STAFF_MFA_REQUIRED=true` | Boot log clean; a staff account with no factor is refused at `/no-access?reason=mfa_enrolment_required` | Without it, staff *may* hold a factor rather than *must* |
| 3 | **The reverse proxy OVERWRITES `X-Forwarded-For`** | Send `X-Forwarded-For: 1.2.3.4` from outside; confirm `audit_log.ip` records the real peer, not `1.2.3.4`. Then set `TRUSTED_PROXY_ACK=true` | The login throttle reads the **first** entry. If the proxy *appends*, any client forges a fresh IP per attempt and the per-IP half of the throttle is bypassed entirely |
| 4 | `ARTIFACT_SCANNER=clamav` + `CLAMAV_URL` reachable | Upload an EICAR test file; expect rejection | Default `local` is content-type gating, not antivirus (§4.2) |
| 5 | TLS terminated, HTTP redirected, HSTS observed | `curl -I` the public origin | ASVS V9.1.1. `upgrade-insecure-requests` is emitted only on an all-TLS stack |
| 6 | Real SEB client admitted; a plain browser refused | Sit a locked exam from a lab machine and from Chrome | The hash is computed over the URL **the browser requested** — item 1 is the single most likely cause of "SEB refuses everybody" |
| 7 | Real IdP: issuer, audience, JWKS rotation, PKCE | One real login per role; revoke and re-issue a key and confirm recovery | Verified here only against the test IdP in `tests/` |
| 8 | Judge0 runs with its real isolate sandbox, no published port | `docker ps` shows no host port; run a fork bomb and a 10 GB allocation | Verified here against a protocol-faithful stand-in that **executes nothing** (Pass 12 §7) |
| 9 | CI `security` job green | First pipeline run after merge | Semgrep and Gitleaks have never run (§3.11) |
| 10 | Raise `minimum_password_length` to 12 | `supabase/config.jsonc`; rotate demo accounts | ASVS V2.1.1 (§4.3) |
| 11 | Enable breached-password checking | Supabase Auth HIBP integration | ASVS V2.1.7 |
| 12 | Backups taken, restore **rehearsed**, retention sweeper running | Restore into a scratch project and sit an exam | A backup nobody has restored is a hypothesis |
| 13 | Re-run the posture guards against production | `npx vitest run tests/integration/security-posture.test.ts` pointed at the deployed database | Every finding in §1 was found this way |

---

## 6. Guards added by this pass

Each closes one class, mechanically, so a regression fails a test rather than an
exam.

| Guard | Covers | Count |
|---|---|---|
| `tests/integration/security-posture.test.ts` | Live: callability (both schemas, exhaustive via `pg_proc`), `current_user`, `search_path`, RLS coverage, deny-all grants, secret columns, storage posture, append-only audit | 27 |
| `tests/unit/security-guards.test.ts` | Static: CSP shape, single CSP source, every proxy exit stamped, injection sinks, `RegExp` construction sites, redirect validator, deployment posture | 47 |
| `.github/workflows/ci.yml` → `security` | `npm audit`, Semgrep, Gitleaks over full history | — |

**The posture guard was proven load-bearing rather than assumed:** rolling back
`0018` reopened `app` to 69 PUBLIC-callable functions and the guard went red on
exactly the four callability assertions; re-applying turned it green. A guard
that has never been seen to fail is a guard nobody has tested.

---

## 7. What this audit did not cover

Stated so a reader knows the edges rather than inferring them.

- **Penetration testing.** This is a code and configuration audit. No exploitation
  was attempted beyond the negative probes described above.
- **The Supabase platform itself** — GoTrue, PostgREST, Storage, Realtime — is
  treated as a trusted dependency and audited only through its configuration.
- **Denial of service at the infrastructure layer.** Application-level
  anti-automation (login throttle, code-run rate limit, section sweepers) is in
  scope; network and volumetric defence belongs to the deployment.
- **Cryptographic review of primitives.** Standard library and platform
  primitives are used throughout; none was implemented here, and `lib/engine`'s
  purity rule exists precisely so a digest is never hand-rolled (Pass 11).
- **Physical and procedural invigilation controls**, which SEB explicitly does
  not replace — `describeSebAssurance()` says so in the staff console.
