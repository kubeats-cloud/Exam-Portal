# Pass 0 — verification record

Everything below was executed on this machine against local Supabase
(Postgres 17.12, Supabase CLI 3.6.0, Node 24 host / Node 22 in the images).

## Exit check 1 — pipeline green

| Step | Command | Result |
| --- | --- | --- |
| Typecheck | `npm run typecheck` | clean, `strict` + `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes` |
| Lint | `npm run lint` | 0 errors, 0 warnings (eslint flat config, `next/core-web-vitals` + `next/typescript`) |
| SQL DML guard | `npm run lint:sql` | every `DELETE`/`UPDATE` in `supabase/` is qualified |
| Tests | `npm run test` | **6 files, 77 tests passed** |
| Build | `npm run build` | 13 routes compiled, `output: 'standalone'` |
| App image | `docker build -f docker/Dockerfile.app` | built |
| Worker image | `docker build -f docker/Dockerfile.worker` | built, boots, heartbeats |

Test breakdown: 49 unit (contracts, role gating, engine purity, engine result)
and **28 integration against local Supabase** (RLS on five tables + the
append-only audit log).

### The guards were proven to fail, not just to pass

- `lint:sql` was fed `update public.profiles set full_name = 'x';` and
  `delete from public.cohort_members;` → both reported, exit 1.
- The eslint rule was fed a component importing `@/lib/db/service` → reported
  `'@/lib/db/service' import is restricted … never from app/ or components`.

## Exit check 2 — login works for each role

`npm run smoke:login` against `npm run dev`, all checks passing:

```
wrong password        → 401
malformed input       → 400 (rejected by Zod, not by Supabase)
anonymous /admin      → 307 /login?redirectTo=%2Fadmin

super_admin  login 200 → /admin         · /student denied 307 → /admin?denied=student
org_admin    login 200 → /admin         · /student denied 307 → /admin?denied=student
examiner     login 200 → /examiner      · /admin denied 307 → /examiner?denied=admin
invigilator  login 200 → /invigilator   · /examiner denied 307 → /invigilator?denied=examiner
student      login 200 → /student       · /admin denied 307 → /student?denied=admin
```

For each role the test also asserted the session cookie renders the console at
HTTP 200, that `GET /api/v1/me` reports the expected grant, and that logout
returns 200.

## Exit check 3 — audit_log records an action

Each of the five logins incremented that user's `auth.login` count by exactly one
(`0 → 1`), verified by reading `audit_log` back with the service-role client.
`/admin/audit` renders the trail: `auth.login`, `auth.logout`, `cohort.create`,
`role.grant`.

Append-only is enforced three ways and each is asserted in
`tests/integration/audit-log.test.ts`:

1. **RLS** — insert-with-check `actor_id = auth.uid()`, select scoped to own
   actions or own org; deliberately **no** update or delete policy.
2. **Grants** — `revoke update, delete, truncate … from authenticated, service_role`.
3. **Triggers** — statement-level `before update/delete/truncate` raising `42501`,
   which fires even for the service role and even for a zero-row statement.

Tests confirm an `UPDATE` and a `DELETE` on `audit_log` both fail *as the service
role*, and that a forged `actor_id` is rejected.

## Migration applies and rolls back on local Supabase

```
supabase start                → Applying migration 0001_init.sql …  ✓
  7 tables · RLS enabled on all 7 · 22 policies · 7 app.* predicates · migrations: 0001

npm run db:rollback           → COMMIT ✓   (DELETE 5 demo users, DELETE 1 migration row)
  public tables: (none) · app schema: absent · policies: 0 · migrations: (none)

supabase migration up         → Applying migration 0001_init.sql …  ✓
npm run db:seed               → org + 5 users + cohort ✓
  7 tables · RLS enabled on all 7 · 22 policies · migrations: 0001
npm run test:integration      → 28 passed ✓
```

The first rollback attempt **failed** — it dropped `app.is_org_admin()` while
eight policies still referenced it. The fix (tables before functions) is
documented in the header of `supabase/migrations/rollback/0001_init.down.sql`.
This is exactly what exercising a rollback locally is for.

## RLS evidence

Asserted with an anon client carrying a real user JWT — the same path the app
takes, so the policies are genuinely under test:

| Claim | Test |
| --- | --- |
| A student reads only their own profile | returns exactly 1 row, equal to their own id |
| An examiner gets no org-wide profile read | returns exactly 1 row |
| An org admin reads their whole org | ≥ 5 rows, scoped via `user_roles` |
| A student cannot read another profile by id | 0 rows for a known-existing id |
| Anonymous reads nothing | 0 rows |
| A student cannot change their `org_id` | error — column grant is `full_name`, `status` only |
| A student cannot grant themselves a role | error |
| An org admin cannot mint a `super_admin` | error |
| Nobody writes the `roles` catalogue | error |
| A student sees only their own cohort membership | own rows only |
| A student cannot create a cohort | error |
| A user sees only their own org | exactly 1 row |
| All five roles sign in with email + password | each returns the right user |
| A wrong password is rejected | error |

## Deviations from the brief

1. **`orgs` table added.** The brief lists six tables, but `profiles.org_id` and
   `cohorts.org_id` need a referent and the seed needs "one demo org". `orgs`
   (id, name, slug, status, created_at) is the tenant boundary; RLS restricts a
   user to their own org.
2. **Spec file moved** from `Exam-Portal-Build-Spec.md` at the repo root to
   `docs/BUILD-SPEC.md`, the path the spec itself asks for and the brief cites.
3. **Rollback lives in `supabase/migrations/rollback/`,** not beside the forward
   file. The Supabase CLI treats every `<digits>_name.sql` directly in
   `migrations/` as a migration to apply, so a sibling `0001_init.down.sql` would
   be picked up and run forward. A subdirectory is ignored by the CLI.
4. **`middleware.ts` → `proxy.ts`.** Next 16 deprecates the `middleware`
   convention; the build warns and directs to `proxy`.
5. **`lib/db/database.types.ts` is generated,** not hand-written. A hand-written
   `Database` type did not satisfy supabase-js 2.120's expected shape and made
   every query resolve to `never`. Regenerate with `npm run db:types`.
6. **The worker runs from TypeScript via `tsx`** rather than a separate compiled
   artefact, so the app and the worker always execute the identical
   `lib/engine` source. `tsx` is therefore a runtime dependency, and the worker
   image gates on `npm run typecheck` during build.
