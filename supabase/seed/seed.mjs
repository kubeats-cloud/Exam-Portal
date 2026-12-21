/**
 * Demo seed — one organisation, one user per role.
 *
 *   npm run db:seed
 *
 * Users are created through the Auth Admin API rather than by inserting into
 * auth.users, so passwords get Supabase's Argon2id hashing (docs/BUILD-SPEC.md
 * §13) and the on_auth_user_created trigger mirrors each one into profiles.
 *
 * This script is one of the sanctioned service-role callers (§5): provisioning
 * organisations and role grants must bypass RLS by definition. It is idempotent.
 */
import { createClient } from '@supabase/supabase-js';
import { config as loadEnv } from 'dotenv';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_KEY) {
  console.error(
    'Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY.\n' +
      'Run `supabase start`, then copy the values into .env.local (see .env.example).',
  );
  process.exit(1);
}

const ORG_NAME = process.env.SEED_ORG_NAME ?? 'Demo Institute of Technology';
const ORG_SLUG = process.env.SEED_ORG_SLUG ?? 'demo-institute';
const DOMAIN = process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test';
const PASSWORD = process.env.SEED_PASSWORD ?? 'DemoExam2026';

const COHORT_NAME = 'BTech CSE 2026 — Section A';

/** One user per role, matching the four role-gated route groups. */
const DEMO_USERS = [
  { key: 'super_admin', local: 'superadmin', name: 'Sana Super Admin', group: 'admin' },
  { key: 'org_admin', local: 'admin', name: 'Asha Org Admin', group: 'admin' },
  { key: 'examiner', local: 'examiner', name: 'Ravi Examiner', group: 'examiner' },
  { key: 'reviewer', local: 'reviewer', name: 'Riya Reviewer', group: 'examiner' },
  /**
   * Pass 8. The `grader` role has existed in `public.roles` since Pass 0 and had
   * nothing to do until manual marking arrived; a demo account for it exists now
   * because the blind-marking guarantees are only testable with a real session
   * that holds the role and nothing else.
   */
  { key: 'grader', local: 'grader', name: 'Gita Grader', group: 'examiner' },
  { key: 'invigilator', local: 'invigilator', name: 'Imran Invigilator', group: 'invigilator' },
  /**
   * Integration pass. The `analyst` role has been in `public.roles` since Pass 0
   * and in `app.is_results_staff()` since Pass 4, and had NO route group until
   * now — so it signed in and landed on `/no-access`. "Every role has a usable
   * UI" is only testable with a session holding that role and nothing else: an
   * administrator's session reaches the same screen for a different reason and
   * would pass even with the analyst locked out entirely. Same reasoning that
   * gave Pass 8 a grader account and Pass 9 a second candidate.
   */
  { key: 'analyst', local: 'analyst', name: 'Anil Analyst', group: 'examiner' },
  { key: 'student', local: 'student', name: 'Sita Student', group: 'student' },
  /**
   * Pass 9. A SECOND candidate.
   *
   * "A candidate cannot reach another candidate's captures" is the central
   * privacy claim of §15.1, and it is only testable with two real sessions
   * holding the student role — asserting it with a grader's or an examiner's
   * session tests a different predicate (staff reach) and would pass even if
   * candidate-to-candidate isolation were broken. Same reasoning that gave Pass 8
   * a `grader` account.
   */
  { key: 'student', local: 'student2', name: 'Dev Student', group: 'student' },
];

const supabase = createClient(SUPABASE_URL, SERVICE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function die(step, error) {
  console.error(`✗ ${step}: ${error?.message ?? error}`);
  process.exit(1);
}

/** Finds an auth user by email, paging through the admin list. */
async function findAuthUser(email) {
  for (let page = 1; page <= 10; page += 1) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) die('list auth users', error);
    const match = data.users.find((u) => u.email?.toLowerCase() === email);
    if (match) return match;
    if (data.users.length < 200) return null;
  }
  return null;
}

async function upsertOrg() {
  const { data: existing, error: readError } = await supabase
    .from('orgs')
    .select('id, name, slug')
    .eq('slug', ORG_SLUG)
    .maybeSingle();
  if (readError) die('read org', readError);
  if (existing) return existing;

  const { data, error } = await supabase
    .from('orgs')
    .insert({ name: ORG_NAME, slug: ORG_SLUG, status: 'active' })
    .select('id, name, slug')
    .single();
  if (error) die('create org', error);
  return data;
}

async function upsertUser(spec, orgId) {
  const email = `${spec.local}@${DOMAIN}`;

  let user = await findAuthUser(email);
  if (!user) {
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      user_metadata: { full_name: spec.name, org_id: orgId },
    });
    if (error) die(`create user ${email}`, error);
    user = data.user;
  }

  // The auth trigger inserts the profile; make sure org and name are current.
  // Qualified UPDATE (eq on the primary key) — never an unfiltered update.
  const { error: profileError } = await supabase
    .from('profiles')
    .update({ org_id: orgId, full_name: spec.name, status: 'active' })
    .eq('id', user.id);
  if (profileError) die(`update profile ${email}`, profileError);

  // Role grant. super_admin is global; everything else is scoped to the org.
  const grant =
    spec.key === 'super_admin'
      ? { user_id: user.id, role_key: 'super_admin', scope_type: 'global', scope_id: null }
      : { user_id: user.id, role_key: spec.key, scope_type: 'org', scope_id: orgId };

  const { error: roleError } = await supabase
    .from('user_roles')
    .upsert(grant, { onConflict: 'user_id,role_key,scope_type,scope_id', ignoreDuplicates: true });
  if (roleError) die(`grant ${spec.key} to ${email}`, roleError);

  return { ...spec, email, id: user.id };
}

async function upsertCohort(orgId, createdBy, studentIds) {
  const { data: existing, error: readError } = await supabase
    .from('cohorts')
    .select('id')
    .eq('org_id', orgId)
    .eq('name', COHORT_NAME)
    .maybeSingle();
  if (readError) die('read cohort', readError);

  let cohortId = existing?.id;
  if (!cohortId) {
    const { data, error } = await supabase
      .from('cohorts')
      .insert({ org_id: orgId, name: COHORT_NAME, created_by: createdBy })
      .select('id')
      .single();
    if (error) die('create cohort', error);
    cohortId = data.id;
  }

  if (studentIds.length > 0) {
    const { error } = await supabase.from('cohort_members').upsert(
      studentIds.map((id) => ({ cohort_id: cohortId, user_id: id, added_by: createdBy })),
      { onConflict: 'cohort_id,user_id', ignoreDuplicates: true },
    );
    if (error) die('add cohort members', error);
  }

  return cohortId;
}

async function main() {
  console.log(`Seeding ${SUPABASE_URL} …`);

  const org = await upsertOrg();
  console.log(`✓ org ${org.name} (${org.slug}) ${org.id}`);

  const users = [];
  for (const spec of DEMO_USERS) {
    users.push(await upsertUser(spec, org.id));
    console.log(`✓ ${spec.key.padEnd(12)} ${spec.local}@${DOMAIN}`);
  }

  const admin = users.find((u) => u.key === 'org_admin');
  const students = users.filter((u) => u.key === 'student').map((u) => u.id);
  const cohortId = await upsertCohort(org.id, admin?.id ?? null, students);
  console.log(`✓ cohort ${COHORT_NAME} ${cohortId}`);

  console.log('\nDemo credentials (password is the same for all):');
  console.table(
    users.map((u) => ({ role: u.key, console: `/${u.group}`, email: u.email, password: PASSWORD })),
  );
}

main().catch((cause) => die('seed', cause));
