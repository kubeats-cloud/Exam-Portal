# Pass 11 — High-stakes access: SEB lockdown + SSO · verification

Built to `docs/BUILD-SPEC.md` §14, on top of Pass 10.

> **Pass 11 — High-stakes access:** SEB lockdown (server-side key verification) +
> SSO (OIDC/SAML; final IdP wiring at deploy).

---

## 0. The one-sentence summary

A per-exam Safe Exam Browser requirement that the server re-verifies on **every**
exam request by recomputing `SHA-256(request URL + key)` from a key no session can
read, and an OIDC login that provisions an institutional identity as a **student**
and will not read a single claim for authorisation until the token's signature,
issuer, audience, nonce and expiry have all been checked.

---

## 1. What was built

| Layer | What |
| --- | --- |
| `lib/engine/seb/` | `resolveSebSettings()`, `validateSebSettings()`, `sebPublishReadiness()`, `describeSebAssurance()`; `verifySebRequest()`, `sebRequestHash()`, `timingSafeHexEqual()`, `gatedAttemptId()`; `.seb` config generation and the plist serialiser — pure, 55 unit tests |
| `lib/engine/sso/` | `validateIdTokenClaims()`, `toVerifiedIdentity()`, `readGroupClaim()`; `authorizationUrl()`, `pkceChallenge()`, `readCallbackParams()`, `loginStateIsFresh()`; `provisioningDecision()`, `canElevateFromClaim()`, `safeRedirectTarget()` — pure, 67 unit tests |
| `supabase/migrations/0014_seb_sso.sql` | `exam_seb_configs` (no grant at all), `sso_identities`, `sso_role_mappings` + RLS; 2 `app.*` predicates; 10 RPCs |
| `supabase/migrations/rollback/0014_…down.sql` | Reverses all of it, refusing while a SEB-required schedule is still open |
| `lib/services/seb/` | The one reader of the keys, the request gate, the coalesced verdict record, the staff config path, the `.seb` download |
| `lib/services/sso/` | The provider registry (environment), `node:crypto` JWKS/RS256 verification, the signed login-state cookie, the callback orchestration, JIT provisioning, the session bridge |
| `proxy.ts` | The gate itself — every exam request, no handler to forget |
| `app/seb-required/page.tsx` | What a refused candidate sees, outside the gated paths by design |
| `app/login/page.tsx` | The institutional sign-in buttons, server-rendered from the registry |
| `app/api/v1/auth/sso/{providers,start,callback}` | The flow |
| `app/api/v1/exam-versions/[id]/seb-config{,/download}`, `app/api/v1/attempts/[id]/seb` | The staff path and what the runner may know |
| `app/api/v1/admin/sso/role-mappings`, `app/api/v1/admin/users/[id]/roles` | The configurable claim mapping, and the explicit admin elevation |
| `tests/support/mock-oidc.ts`, `tests/e2e/mock-idp.ts` | A real RS256 identity provider for the suites — never in the application bundle |
| `tests/` | 122 engine unit tests, 17 guard/vector unit tests, 30 integration tests, 7 E2E specs |

Totals after this pass: **2288 unit + integration tests green, 31 E2E specs green,
`npm run verify` green.**

---

## 2. The decisions, and why

### 2.1 The gate is in the proxy, because a handler can be forgotten

SEB has to be verified on **every** exam request. There are twenty-five
attempt-scoped endpoints and the runner page; adding a check to each would mean
one missed handler is one hole, discovered by whoever finds it first.

`proxy.ts` runs on every request, so the gate is path-shaped instead:
`gatedAttemptId()` extracts the attempt id from `/exam/:id` and
`/api/v1/attempts/:id/...`, and is unit-tested against both the paths it must
cover and the ones it must **not** — the Pass 8 phone capture hand-off (a phone
cannot run SEB and gating it would make a photo answer impossible), the portal,
the login page, and the refusal page itself.

### 2.2 The key is protected by a missing GRANT, not by a careful query

`exam_seb_configs` has no grant to `authenticated` at all — not even `SELECT`.
This is Pass 1's answer-key rule and Pass 6's "protect bytes with a table": a
candidate who can read the Config Key can compute a valid request hash from an
ordinary browser, which makes the lockdown decorative.

So the key is read by exactly one function, holding the service-role client with a
logged reason, and `tests/unit/seb-key-containment.test.ts` fails the build if the
table is named anywhere else in `app/` or `lib/`. The status endpoint returns
`hasConfigKey`, never `configKey`; the audit row records *that* the keys changed
and never *what they are*; and the generated `.seb` file contains no key either —
SEB derives the Config Key **from** the configuration, so putting one inside would
hand every lab machine the secret it exists to prove it holds.

### 2.3 Policy is frozen with the exam; keys are rotatable

Two homes for one feature, deliberately:

* `settings_jsonb.seb` holds `require_seb` and is frozen with the version, so a
  published paper's lockdown cannot change under the candidates sitting it.
* `exam_seb_configs` holds the keys and is **not** frozen, because a Browser Exam
  Key changes when the lab upgrades Safe Exam Browser. An exam season that could
  not add the new key would have to be re-published — a new version, new
  schedules, and for an exam already sat, an impossibility. Every change is
  audited instead.

### 2.4 The hash is over the URL the BROWSER asked for

SEB hashes the absolute request URL. A standalone Node server binds `0.0.0.0`, so
`new URL(request.url)` yields `http://0.0.0.0:3100/...` — a URL no candidate ever
typed, and a hash that therefore never matches. `publicRequestUrl()` resolves the
public origin first (`APP_BASE_URL` → `x-forwarded-*` → `Host` → the request URL,
the Pass 8 chain).

This is the single most likely cause of "SEB refuses every candidate" in a new
deployment, so it is stated in the engine function's own documentation, in the
`.env.example`, and here. `tests/unit/seb-hash.test.ts` asserts the failure
directly: a hash computed over the socket URL is refused.

### 2.5 The crypto is injected, and not reimplemented

`lib/engine` may not import a Node builtin, and SHA-256 is not something to write
by hand to satisfy a lint rule — a digest that is subtly wrong would make this
control silently accept or silently reject everything, which is the worst failure
mode a security check has.

So the **engine decides** (which headers carry a hash, which keys to try, how the
URL is canonicalised, what a refusal says) and the **caller hashes**. The unit
tests drive the decisions with a stub hasher, so every branch is reachable on
purpose; `tests/unit/seb-hash.test.ts` pins the real digest against the published
NIST vectors; and the integration suite drives the whole thing against keys in the
database. The same split applies to SSO: the claim rules are pure and exhaustively
tested, and RS256 verification is `node:crypto` against the provider's JWKS.

### 2.6 "Verified" is an argument, not an assumption

`provisioningDecision()` takes `verified: boolean` explicitly and reads **no
claim at all** when it is false. It would have been easy to let it take claims and
trust them; the whole point of the pass is that nothing does. The one place that
passes `true` does so after the signature, issuer, audience, nonce and expiry have
all been checked, and the line says so.

Three refusals are structural rather than configurable, and are enforced at three
layers each (Zod schema → engine → SQL function, plus a CHECK constraint on the
table):

* `super_admin` is never claim-grantable — it is the role that can grant roles in
  every org, so sourcing it from a directory group would make whoever edits that
  group the owner of the deployment;
* a **global** scope is never claim-grantable — a directory speaks for one
  institution, not for every tenant on the deployment;
* a mapping cannot reach into another organisation than the provider's.

### 2.7 The safe default is a student, and it needs an organisation

A first login provisions `student`, scoped to the provider's org, and nothing
else. Not the role an email domain suggests, not the role the IdP sent.

It is **not** re-granted on a return visit, because an administrator who
deliberately removed a role should not find it back the next morning — that would
make the admin console a lie.

### 2.8 Secrets in the environment, policy in the database

The client secret is configuration: a database dump, a backup or an over-broad
admin console must not be able to yield something that impersonates this
application to the university's IdP. The role-provisioning policy is data: an
administrator has to change it, and every change has to be audited. So they live
in different places, and `SSO_CLAIM_ELEVATION` is **off** unless a deployment
switches it on — an institution that has not decided which groups mean "examiner"
should not find out by somebody becoming one.

### 2.9 What SEB does not prove, said where the decision is made

A Config Key can be reproduced by anyone holding the `.seb` file, because it is
derived from the configuration itself. One leaked copy lets a determined candidate
compute valid hashes from an ordinary browser.

`describeSebAssurance()` returns that sentence, the staff console renders it, and
a unit test asserts it still says "supervised invigilation" and "rather than
relying on it alone". A control that claims more than it enforces is Pass 6's
inert-security-option mistake; this pass states the limit in the place the
decision to switch it on is taken.

**For the highest stakes, SEB is paired with supervised invigilation — Pass 5's
integrity signals and live board, Pass 9's identity capture — and never relied on
alone.**

---

## 3. Defects found and closed in this pass

### 3.1 The safe default produced a grant the database refused

`defaultGrantFor(null)` fell back to `scopeType: 'global'` when a provider had no
organisation configured. `provision_sso_identity()` then refused that grant —
correctly, since a global role is never claim-grantable — so the user was created
with **no role at all** and landed on `/no-access` with nothing to explain it.

Two layers disagreeing about the same rule is the failure this codebase keeps
warning about. Fixed by making the layers agree: `defaultGrantFor()` takes a
non-null org, `provisioningDecision()` records a refusal when there is none, and
the service refuses the login with the missing configuration named. A provider may
now identify its org by slug as well as by id, because a deployment knows "these
logins belong to the Demo Institute" long before it knows that org's UUID.

Found by the end-to-end run, which is the only test that follows the redirect all
the way to a console.

### 3.2 The callback redirected to `0.0.0.0`

The login redirect was built from `new URL(path, request.url)`, so on the
standalone server it pointed at `http://0.0.0.0:3100/...` and the browser reported
`ERR_ADDRESS_INVALID`. This is the Pass 8 QR-code lesson for the third time — the
capture link, the SEB request hash, and now the login redirect — and the rule is
now written where all three can see it: `publicOrigin()` in `lib/services/http.ts`,
with the request URL last **because it is the one that is wrong in production**.

The Pass 8 copy of that helper was deleted and the route now imports the shared
one.

### 3.3 A mock identity provider cannot be proxied

The first mock listened on an ephemeral port with a fixed port forwarded to it.
Every login was refused with `issuer_mismatch` — correctly: an ID token's `iss` is
the signing server's own origin, so the token said one port and the application had
been told to expect another. The issuer is not a thing a proxy can rewrite, so the
mock takes the fixed port itself.

### 3.4 A CHECK constraint may not contain a subquery

`not exists (select … from unnest(browser_exam_keys))` is rejected outright by
Postgres (`0A000`) at migration time. The array is validated by joining it and
matching one regex instead. Noted because the obvious formulation looks right and
fails only when applied.

### 3.5 Adding a parameter creates a second function — in a *draft* too

Re-emitting `set_exam_seb_config()` with an extra parameter during development left
the six-argument version in the local database alongside the seven-argument one,
and the generated types grew two overloads. This is Pass 8's lesson
(`create or replace` matches on the argument list) applying to iteration, not just
to releases: the fix was a clean `db reset`, and the probe that catches it is
`select count(*) … where proname = 'set_exam_seb_config'` — asserted in §4.

---

## 4. Exit checks

| Check | Result |
| --- | --- |
| A SEB-required exam REFUSES a normal browser | ✅ E2E: the page redirects to `/seb-required`; the API answers `403` with `reason: no_seb_header` |
| …and ACCEPTS a session with a valid Config Key hash | ✅ E2E: the hash a real client would compute is accepted on the API and the runner page renders |
| Verified server-side on EVERY request | ✅ E2E: a hash valid for one URL is refused for the next (the URL is hashed), and the correct hash for that URL is accepted. The gate is in `proxy.ts`, which no route can bypass |
| A forged or absent hash is refused | ✅ E2E + integration + 55 engine tests, including a stale Browser Exam Key, a wrong-URL hash, a non-digest header, and `no_keys_configured` |
| SSO login via the mock IdP provisions with the safe default role | ✅ E2E: `sso_identities` links the subject, `user_roles` holds exactly `student`, `audit_log` holds `sso.provision` + `sso.role_grant` |
| …and maps correctly on return visits | ✅ E2E: the same subject resolves to the same `user_id`, `login_count` increments, no new role is granted |
| Role mapping/elevation works and is audited | ✅ E2E: no mapping → no elevation; an admin maps the group → the next login grants `invigilator`, audited with `source: claim` and the claim value. Integration asserts the explicit admin path with its reason |
| No IdP claim grants authority without server verification | ✅ `provisioningDecision({ verified: false })` reads no claim at all (engine test); the signature, issuer, audience, nonce and expiry are each asserted to refuse (integration, against a real RS256 key pair); `alg: none` is refused by allow-list |
| `npm run verify` green | ✅ typecheck · lint · 2288 tests (67 files) · build |
| Migration proven both directions | ✅ `npm run db:rollback` then `npm run db:migrate`, with the schema probed after each: 0 Pass 11 objects after the rollback (and `attempt_sections` still present), 3 tables + 10 functions + exactly 1 `set_exam_seb_config` after the re-apply |
| Anon-callability guard green | ✅ static guard (97 assertions) and the live probe: `has_function_privilege('anon', …)` over every function in `public` is **0**; `exam_seb_configs` is unreadable by `authenticated` and `anon` alike |

### The security patterns, carried forward

| Pattern | How this pass honours it |
| --- | --- |
| `SECURITY DEFINER` guards use `app.is_system_caller()`, never `current_user` | All 10 new functions; the static guard enumerates the four that are system-only |
| BOTH named and PUBLIC grants revoked | `revoke all … from public, anon` on every new function; the four SSO functions revoke `authenticated` too |
| No new anon surface | Live probe: zero anon-executable functions in `public` |
| SSO tokens verified server-side | Signature (JWKS, RS256/ES256 allow-list, `none` refused), issuer (exact), audience (+ `azp` when multiple), nonce (constant-time), `exp`/`iat`/max-age, PKCE `S256`, signed state cookie |
| No IdP claim trusted for authorization without verification | `verified` is an explicit argument; three structural refusals at four layers |
| Zod on every input | `SetExamSebConfigInput`, `SsoStartQuery`, `SsoCallbackQuery`, `SsoLoginState`, `OidcTokenResponse`, `JwkSet`, `SetSsoRoleMappingInput`, `GrantUserRoleInput` |
| Pure decision logic in `lib/engine` | Both halves; the purity guard passes with the crypto injected |
| No business logic in components | The login page renders a registry; `/seb-required` renders sentences the engine wrote |
| Service-role only where RLS must be bypassed | Three narrow readers, each with a logged reason: the key read, the `.seb` download (authorised first by the caller's own RPC), and the SSO provisioning path (which runs before a session exists) |
| No unqualified DML in `authenticated` SQL | `npm run lint:sql` green |
| Append-only `audit_log` | `sso.provision`, `sso.login`, `sso.role_grant`, `sso.mapping_set`/`_remove`, `role.grant`, `role.revoke`, `seb.config_set`, `seb.accept`, `seb.refuse` — the SEB verdicts coalesced in SQL so a three-hour sitting writes one acceptance row rather than four thousand |

---

## 5. Reach, in one line per actor

| Actor | What they can do |
| --- | --- |
| candidate | see **that** their exam requires SEB and what to open; nothing about any key. Cannot read `exam_seb_configs`, cannot record a verdict, cannot reach the SSO identity layer, cannot grant themselves a role |
| examiner / author | set and rotate the keys for their own org's exams, read whether a key exists, download the `.seb` file. Never read a key back |
| org admin | all of the above, plus the claim→role mappings for their org and explicit grants and revocations within it — never `super_admin`, never a global role |
| super admin | the global grants, and only through the explicit audited RPC |
| the server | read the keys (one function, logged reason), record the verdicts, provision an SSO identity |
| `anon` | nothing. No function in migration 0014 is granted to it |

---

## 6. Deployment-step verifications (manual, noted honestly)

These cannot be asserted by this suite and are listed so nobody mistakes green
tests for them:

1. **A real Safe Exam Browser client.** The headless browser computes the hash
   with the same arithmetic the kiosk does, and the suite proves the server's half
   exactly — but only a real SEB client proves that SEB sends what we expect, and
   only against a real `.seb` file produced by the SEB Config Tool. **The Config
   Key must be taken from that tool**, for the generated file: this application
   verifies with the key it is given and deliberately does not derive it, because
   a key that is subtly wrong would refuse every correctly configured machine on
   exam morning.
2. **The university's identity provider.** The mock exercises the protocol, the
   signature and every claim rule; the real IdP brings its own discovery document,
   its own group claim name, and a registered `redirect_uri` that must match
   `APP_BASE_URL` byte for byte.
3. **`APP_BASE_URL` in production.** Load-bearing twice over once SEB is required:
   the request hash and the OIDC redirect URI are both computed from it.
4. **A lab upgrade drill.** Add the new Browser Exam Key *before* the lab is
   upgraded. An exam holding only the old key refuses every candidate on the
   upgraded machines, which `describeSebAssurance()` warns about and no test can.

---

## 7. Still out of scope

- **SAML and LDAP adapters.** The identity-mapping layer is protocol-agnostic by
  construction — an adapter's only job is to arrive at a verified
  `(provider, subject)` pair and a set of claims, after which
  `linkAndProvision()` is the same code — but only OIDC is built and tested here,
  which is what §14 asks for.
- **Supabase Auth's own SSO provider registration.** The flow is implemented in
  this application's route handlers and bridges into a Supabase session through
  the admin API, because Supabase's built-in SSO is SAML-only and requires
  project-level configuration that does not exist on a local stack. Nothing in
  the identity-mapping layer would change if a deployment later registered the
  IdP with Supabase instead.
- **Automatic DEMOTION from a disappearing claim.** A group a person has lost
  does not revoke their role; removal is an explicit admin action. Automatic
  revocation would let a directory outage lock the invigilators out of a live
  exam.
- **Judge0, QTI, the UI/UX pass, the security-hardening pass and deployment** —
  Passes 12 onwards, as before.
