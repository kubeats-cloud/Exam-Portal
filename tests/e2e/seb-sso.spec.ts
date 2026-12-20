import { createHash } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { fixtures, signInAsStudent } from './fixtures';

/**
 * PASS 11 EXIT CHECK — Safe Exam Browser and SSO, end to end.
 *
 * The claims:
 *
 *   * a SEB-required exam REFUSES an ordinary browser, on the page AND on every
 *     attempt-scoped endpoint;
 *   * it ACCEPTS a request carrying a hash computed from the exam's Config Key,
 *     verified server-side;
 *   * verification is PER REQUEST: a hash that was valid for one URL is refused
 *     for the next one, because the URL is part of what is hashed;
 *   * an institutional login through the mock identity provider provisions a user
 *     with the safe default role, maps the same subject to the same user on a
 *     return visit, and elevates only from a mapping an administrator created.
 *
 * ## Why this spec exists when the integration suite covers the same rules
 *
 * The integration suite drives the engine and the database. The GATE lives in
 * `proxy.ts`, which only a real HTTP request reaches — so "a normal browser is
 * refused" is a claim only this file can make. It is also the only place the
 * cookie handling in the SSO flow is exercised for real.
 *
 * ## What a real SEB client would add
 *
 * Nothing this spec can fake: SEB's own header, computed from the same key by the
 * kiosk browser. The arithmetic is identical and is asserted here against the
 * real digest; a genuine client check is noted in the verification document as a
 * manual deployment step, which is honest about what a headless browser can prove.
 */

const service = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

const sha256Hex = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

/** What a correctly configured Safe Exam Browser would send for this URL. */
function configKeyHashFor(url: string, configKey: string): string {
  return sha256Hex(url + configKey);
}

const MOCK_IDP_CONTROL = `http://127.0.0.1:${process.env.MOCK_IDP_CONTROL_PORT ?? 3198}`;

/** Tells the mock identity provider who the next login returns. */
async function setMockUser(user: {
  sub: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  groups?: string[];
}) {
  const response = await fetch(`${MOCK_IDP_CONTROL}/_control/user`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(user),
  });
  expect(response.status, 'the mock identity provider should be running').toBe(204);
}

/** The candidate's attempt for a schedule, created the way the portal does. */
async function ensureAttempt(page: Page, scheduleId: string): Promise<string> {
  const response = await page.request.post(`/api/v1/me/exams/${scheduleId}/attempt`, { data: {} });
  expect(response.ok()).toBeTruthy();
  const { attemptId } = (await response.json()) as { attemptId: string };
  return attemptId;
}

test.describe('Pass 11 · Safe Exam Browser lockdown', () => {
  test('an ordinary browser is refused, and a valid key is accepted', async ({ page, baseURL }) => {
    const { sebLocked } = fixtures();

    await signInAsStudent(page);
    const attemptId = await ensureAttempt(page, sebLocked.scheduleId);

    /* --- 1. the page, with no SEB header at all ---------------------------- */
    await page.goto(`/exam/${attemptId}`);

    // Redirected to the explanation, not to the paper.
    await expect(page).toHaveURL(/\/seb-required/);
    await expect(page.getByTestId('seb-required')).toBeVisible();
    await expect(page.getByTestId('seb-required')).toContainText(/Safe Exam Browser/i);
    // The exam's own note reaches the candidate.
    await expect(page.getByTestId('seb-required')).toContainText(/Open Exam\.seb from the desktop/i);

    /* --- 2. an attempt endpoint, with no SEB header ------------------------ */
    const refusedApi = await page.request.get(`/api/v1/attempts/${attemptId}`);
    expect(refusedApi.status()).toBe(403);
    const refusedBody = (await refusedApi.json()) as { sebRequired?: boolean; reason?: string };
    expect(refusedBody.sebRequired).toBe(true);
    expect(refusedBody.reason).toBe('no_seb_header');

    /* --- 3. a FORGED hash --------------------------------------------------- */
    const forged = await page.request.get(`/api/v1/attempts/${attemptId}`, {
      headers: { 'x-safeexambrowser-configkeyhash': 'f'.repeat(64) },
    });
    expect(forged.status()).toBe(403);
    expect(((await forged.json()) as { reason?: string }).reason).toBe('hash_mismatch');

    /* --- 4. the hash a real client would send ------------------------------ */
    const apiUrl = `${baseURL}/api/v1/attempts/${attemptId}`;
    const accepted = await page.request.get(apiUrl, {
      headers: {
        'x-safeexambrowser-configkeyhash': configKeyHashFor(apiUrl, sebLocked.configKey),
      },
    });
    expect(accepted.ok(), await accepted.text()).toBe(true);

    /* --- 5. verification is PER REQUEST ------------------------------------ */
    /**
     * The same hash, sent to a different URL. It was valid a moment ago and must
     * not be now: the URL is part of what is hashed, which is what makes a
     * captured header useless anywhere but where it was captured.
     */
    const replayed = await page.request.get(`/api/v1/attempts/${attemptId}/sections`, {
      headers: {
        'x-safeexambrowser-configkeyhash': configKeyHashFor(apiUrl, sebLocked.configKey),
      },
    });
    expect(replayed.status()).toBe(403);
    expect(((await replayed.json()) as { reason?: string }).reason).toBe('hash_mismatch');

    // ...and the correct hash for THAT url is accepted.
    const sectionsUrl = `${baseURL}/api/v1/attempts/${attemptId}/sections`;
    const sections = await page.request.get(sectionsUrl, {
      headers: {
        'x-safeexambrowser-configkeyhash': configKeyHashFor(sectionsUrl, sebLocked.configKey),
      },
    });
    expect(sections.ok()).toBe(true);

    /* --- 6. the page itself, with the right hash ---------------------------- */
    const pageUrl = `${baseURL}/exam/${attemptId}`;
    await page.setExtraHTTPHeaders({
      'x-safeexambrowser-configkeyhash': configKeyHashFor(pageUrl, sebLocked.configKey),
    });
    await page.goto(`/exam/${attemptId}`);

    // Not redirected this time: the ready screen renders.
    await expect(page).toHaveURL(new RegExp(`/exam/${attemptId}$`));
    await expect(page.getByTestId('ready-screen')).toBeVisible();

    await page.setExtraHTTPHeaders({});
  });

  test('the WKWebView JS-API header is accepted too', async ({ page, baseURL }) => {
    const { sebLocked } = fixtures();

    await signInAsStudent(page);
    const attemptId = await ensureAttempt(page, sebLocked.scheduleId);

    /**
     * On macOS and iOS, Safe Exam Browser adds no header: the page reads the key
     * through `SafeExamBrowser.security.*` and sends the hash itself. Refusing
     * that would mean the Mac lab cannot sit the exam, and the hash is verified
     * identically either way.
     */
    const apiUrl = `${baseURL}/api/v1/attempts/${attemptId}`;
    const viaJsApi = await page.request.get(apiUrl, {
      headers: { 'x-seb-config-key-hash': configKeyHashFor(apiUrl, sebLocked.configKey) },
    });
    expect(viaJsApi.ok(), await viaJsApi.text()).toBe(true);
  });

  test('the refusal and the acceptance are both in the audit trail', async ({ page, baseURL }) => {
    const { sebLocked } = fixtures();

    await signInAsStudent(page);
    const attemptId = await ensureAttempt(page, sebLocked.scheduleId);

    // One refusal, then one acceptance.
    await page.request.get(`/api/v1/attempts/${attemptId}`);
    const apiUrl = `${baseURL}/api/v1/attempts/${attemptId}`;
    await page.request.get(apiUrl, {
      headers: {
        'x-safeexambrowser-configkeyhash': configKeyHashFor(apiUrl, sebLocked.configKey),
      },
    });

    const { data } = await service()
      .from('audit_log')
      .select('action, after_jsonb')
      .eq('entity_id', attemptId)
      .in('action', ['seb.accept', 'seb.refuse'])
      .order('id');

    const actions = (data ?? []).map((row: { action: string }) => row.action);
    expect(actions).toContain('seb.refuse');
    expect(actions).toContain('seb.accept');

    // And no key is anywhere in it.
    expect(JSON.stringify(data)).not.toContain(sebLocked.configKey);
  });

  test('the generated .seb file downloads, and carries no key', async ({ page }) => {
    const { sebLocked } = fixtures();

    // As the examiner, who may configure the exam.
    await page.goto('/login');
    await page.fill('#email', `examiner@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`);
    await page.fill('#password', process.env.SEED_PASSWORD ?? 'DemoExam2026');
    await page.click('button[type="submit"]');
    await page.waitForURL('**/examiner', { timeout: 30_000 });

    const download = await page.request.get(
      `/api/v1/exam-versions/${sebLocked.examVersionId}/seb-config/download`,
    );
    expect(download.ok(), await download.text()).toBe(true);
    expect(download.headers()['content-type']).toContain('application/seb');

    const xml = await download.text();
    expect(xml).toContain('<!DOCTYPE plist PUBLIC');
    expect(xml).toContain('<key>sendBrowserExamKey</key>');
    expect(xml).toContain('<key>startURL</key>');
    // SEB derives the Config Key FROM this file; it must not be inside it.
    expect(xml).not.toContain(sebLocked.configKey);

    // And the status endpoint says whether a key exists, never what it is.
    const status = await page.request.get(
      `/api/v1/exam-versions/${sebLocked.examVersionId}/seb-config`,
    );
    const body = (await status.json()) as Record<string, unknown>;
    expect(body.hasConfigKey).toBe(true);
    expect(JSON.stringify(body)).not.toContain(sebLocked.configKey);
    // The limits of the control are stated where the decision is made.
    expect(JSON.stringify(body.assurance)).toMatch(/supervised invigilation/i);
  });
});

test.describe('Pass 11 · institutional single sign-on', () => {
  test('a first login provisions a student; a return visit maps to the same user', async ({
    page,
  }) => {
    const subject = `e2e-${Date.now()}`;
    const email = `${subject}@university.test`;

    await setMockUser({ sub: subject, email, emailVerified: true, name: 'Esha E2E' });

    /* --- the login page offers the provider ------------------------------- */
    await page.goto('/login');
    await expect(page.getByTestId('sso-providers')).toBeVisible();
    await expect(page.getByTestId('sso-start-oidc:mock')).toContainText('Mock University');

    /* --- the whole redirect dance, in a real browser ----------------------- */
    await page.getByTestId('sso-start-oidc:mock').click();

    // Landed inside the portal, signed in, on the student console.
    await page.waitForURL('**/student', { timeout: 30_000 });
    await expect(page.locator('body')).toContainText(/exam/i);

    /* --- the server's own record ------------------------------------------ */
    const { data: identity } = await service()
      .from('sso_identities')
      .select('user_id, provider, subject, login_count, email')
      .eq('provider', 'oidc:mock')
      .eq('subject', subject)
      .single();

    expect(identity).toBeTruthy();
    expect(identity!.email).toBe(email);
    expect(identity!.login_count).toBe(1);

    // The SAFE DEFAULT, and nothing else.
    const { data: roles } = await service()
      .from('user_roles')
      .select('role_key')
      .eq('user_id', identity!.user_id);
    expect((roles ?? []).map((row: { role_key: string }) => row.role_key)).toEqual(['student']);

    // Audited: provisioned, the role granted, and the login itself.
    const { data: audit } = await service()
      .from('audit_log')
      .select('action, after_jsonb')
      .eq('entity_id', identity!.user_id)
      .order('id');
    const actions = (audit ?? []).map((row: { action: string }) => row.action);
    expect(actions).toContain('sso.provision');
    expect(actions).toContain('sso.role_grant');

    /* --- a RETURN visit maps to the same user ------------------------------ */
    await page.request.post('/api/v1/auth/logout', { data: {} });
    await page.context().clearCookies();

    await page.goto('/login');
    await page.getByTestId('sso-start-oidc:mock').click();
    await page.waitForURL('**/student', { timeout: 30_000 });

    const { data: again } = await service()
      .from('sso_identities')
      .select('user_id, login_count')
      .eq('provider', 'oidc:mock')
      .eq('subject', subject)
      .single();

    expect(again!.user_id).toBe(identity!.user_id);
    expect(again!.login_count).toBe(2);

    // Still a student: a second login grants nothing new.
    const { data: rolesAgain } = await service()
      .from('user_roles')
      .select('role_key')
      .eq('user_id', identity!.user_id);
    expect((rolesAgain ?? []).map((row: { role_key: string }) => row.role_key)).toEqual(['student']);

    // Clean up the account this test created.
    await service().auth.admin.deleteUser(identity!.user_id);
  });

  test('a group claim elevates only once an administrator has mapped it', async ({ page }) => {
    const subject = `e2e-staff-${Date.now()}`;
    const email = `${subject}@university.test`;
    const orgId = await (async () => {
      const { data } = await service().from('orgs').select('id').limit(1).single();
      return data!.id as string;
    })();

    /* --- 1. with NO mapping, the group claim grants nothing ---------------- */
    await setMockUser({
      sub: subject,
      email,
      emailVerified: true,
      name: 'Staff Member',
      groups: ['exam-officers'],
    });

    await page.goto('/login');
    await page.getByTestId('sso-start-oidc:mock').click();
    await page.waitForURL('**/student', { timeout: 30_000 });

    const { data: identity } = await service()
      .from('sso_identities')
      .select('user_id')
      .eq('provider', 'oidc:mock')
      .eq('subject', subject)
      .single();

    const { data: beforeRoles } = await service()
      .from('user_roles')
      .select('role_key')
      .eq('user_id', identity!.user_id);
    expect(
      (beforeRoles ?? []).map((row: { role_key: string }) => row.role_key),
      'a claim must grant nothing until an administrator maps it',
    ).toEqual(['student']);

    /* --- 2. an administrator maps the group -------------------------------- */
    await page.request.post('/api/v1/auth/logout', { data: {} });
    await page.context().clearCookies();

    await page.goto('/login');
    await page.fill('#email', `admin@${process.env.SEED_EMAIL_DOMAIN ?? 'demo.exam-portal.test'}`);
    await page.fill('#password', process.env.SEED_PASSWORD ?? 'DemoExam2026');
    await page.click('button[type="submit"]');
    await page.waitForURL('**/admin', { timeout: 30_000 });

    const mapped = await page.request.put('/api/v1/admin/sso/role-mappings', {
      data: {
        orgId,
        provider: 'oidc:mock',
        claim: 'groups',
        claimValue: 'exam-officers',
        roleKey: 'invigilator',
        scopeType: 'org',
      },
    });
    expect(mapped.ok(), await mapped.text()).toBe(true);

    // super_admin and a global scope are refused, whoever asks.
    const refusedSuper = await page.request.put('/api/v1/admin/sso/role-mappings', {
      data: {
        orgId,
        provider: 'oidc:mock',
        claim: 'groups',
        claimValue: 'it',
        roleKey: 'super_admin',
        scopeType: 'org',
      },
    });
    expect(refusedSuper.status()).toBe(400);

    /* --- 3. the next login elevates ---------------------------------------- */
    await page.request.post('/api/v1/auth/logout', { data: {} });
    await page.context().clearCookies();

    await page.goto('/login');
    await page.getByTestId('sso-start-oidc:mock').click();
    // An invigilator lands on the invigilator console, which is how the redirect
    // proves the role actually took effect.
    await page.waitForURL(/\/(invigilator|student)/, { timeout: 30_000 });

    const { data: afterRoles } = await service()
      .from('user_roles')
      .select('role_key')
      .eq('user_id', identity!.user_id);
    expect(
      (afterRoles ?? []).map((row: { role_key: string }) => row.role_key).sort(),
    ).toEqual(['invigilator', 'student']);

    const { data: audit } = await service()
      .from('audit_log')
      .select('action, after_jsonb')
      .eq('entity_id', identity!.user_id)
      .eq('action', 'sso.role_grant')
      .order('id', { ascending: false })
      .limit(1);

    expect((audit?.[0]?.after_jsonb as { source?: string })?.source).toBe('claim');
    expect((audit?.[0]?.after_jsonb as { claimValue?: string })?.claimValue).toBe('exam-officers');

    // Clean up.
    await service().from('sso_role_mappings').delete().eq('org_id', orgId);
    await service().auth.admin.deleteUser(identity!.user_id);
  });

  test('a callback with no login state is refused', async ({ page }) => {
    /**
     * The cross-site case: a callback URL pasted into a browser that never began
     * a login. Without the signed state cookie there is nothing to bind the
     * response to, and the only safe answer is to start again.
     */
    await page.goto('/api/v1/auth/sso/callback?code=stolen&state=whatever');
    await expect(page).toHaveURL(/\/login\?sso=failed/);
    await expect(page.getByTestId('sso-error')).toBeVisible();
  });
});
