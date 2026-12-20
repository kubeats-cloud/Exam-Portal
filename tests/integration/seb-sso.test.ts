import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { setSebKeys } from './helpers-seb';
import { startMockOidc, type MockOidc } from '../support/mock-oidc';
import {
  provisioningDecision,
  resolveSebSettings,
  sebRequestHash,
  toVerifiedIdentity,
  validateIdTokenClaims,
  verifySebRequest,
  type IdTokenClaims,
} from '@/lib/engine';
import { verifyIdTokenSignature } from '@/lib/services/sso/crypto';

/**
 * Pass 11 — Safe Exam Browser and SSO, against local Supabase.
 *
 * The claims under test, each asserted against the SERVER:
 *
 *   · the Config Key is unreachable from any session, by grant
 *   · a SEB-required exam accepts a valid hash and refuses a forged or absent one
 *   · the staff path writes keys and audits the change without ever logging a key
 *   · an SSO login provisions a user with the SAFE DEFAULT role and maps the same
 *     subject to the same user on return
 *   · a group claim elevates only when an administrator mapped it AND the token
 *     was verified — and never to `super_admin` or a global scope
 *   · nothing this pass added is reachable without the right session
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const sha256Hex = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

const CONFIG_KEY = 'a1b2'.repeat(16);
const BEK = 'c3d4'.repeat(16);

describeDb('Pass 11 · SEB lockdown and SSO', () => {
  let service: SupabaseClient<Database>;

  beforeAll(() => {
    service = serviceClient();
  });

  /* -------------------------------------------------------------------------
   * 1 · the key is unreachable
   * ---------------------------------------------------------------------- */
  describe('1 · the Config Key cannot be read from a session', () => {
    let fixture: DeliveryFixture;

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'seb-keys', questionCount: 2 });
      await setSebKeys({ examVersionId: fixture.examVersionId, configKey: CONFIG_KEY });
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('refuses a candidate reading exam_seb_configs at all', async () => {
      const student = await signInAs('student');
      try {
        const { error } = await student.from('exam_seb_configs').select('config_key');
        // No grant at all: this is `permission denied`, not an empty result set.
        expect(error).toBeTruthy();
        expect(`${error?.code} ${error?.message}`).toMatch(/42501|permission denied|schema cache/i);
      } finally {
        await signOutLocal(student);
      }
    });

    it('refuses an EXAMINER reading it too — the table has no grant for anyone', async () => {
      const examiner = await signInAs('examiner');
      try {
        const { error } = await examiner.from('exam_seb_configs').select('config_key');
        expect(error).toBeTruthy();
      } finally {
        await signOutLocal(examiner);
      }
    });

    it('tells staff only WHETHER a key exists', async () => {
      const examiner = await signInAs('examiner');
      try {
        const { data, error } = await examiner.rpc('get_exam_seb_status', {
          p_exam_version_id: fixture.examVersionId,
        });
        expect(error).toBeNull();

        const status = data as Record<string, unknown>;
        expect(status.hasConfigKey).toBe(true);
        expect(status.browserExamKeyCount).toBe(0);
        // The shape IS the discipline.
        expect(JSON.stringify(status)).not.toContain(CONFIG_KEY);
        expect(Object.keys(status)).not.toContain('configKey');
      } finally {
        await signOutLocal(examiner);
      }
    });

    it('refuses a candidate asking for the status of an exam they are sitting', async () => {
      const student = await signInAs('student');
      try {
        const { error } = await student.rpc('get_exam_seb_status', {
          p_exam_version_id: fixture.examVersionId,
        });
        expect(error?.code).toBe('42501');
      } finally {
        await signOutLocal(student);
      }
    });
  });

  /* -------------------------------------------------------------------------
   * 2 · the gate accepts and refuses
   * ---------------------------------------------------------------------- */
  describe('2 · verification, against the real digest and the stored key', () => {
    let fixture: DeliveryFixture;
    const url = 'https://exams.university.test/exam/8a0e1f2c-0000-4000-8000-000000000001';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'seb-gate',
        questionCount: 2,
        seb: { require_seb: true },
        // Without a key the exam cannot be PUBLISHED at all: see
        // `sebPublishReadiness()`. That refusal is asserted in §6.
        sebKeys: { configKey: CONFIG_KEY, browserExamKeys: [BEK] },
      });
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it("reads the exam's requirement from its frozen settings", async () => {
      const { data } = await service
        .from('exam_versions')
        .select('settings_jsonb')
        .eq('id', fixture.examVersionId)
        .single();

      const settings = resolveSebSettings(
        (data?.settings_jsonb as { seb?: unknown } | null)?.seb ?? null,
      );
      expect(settings.require_seb).toBe(true);
    });

    it('ACCEPTS a request carrying the hash a configured client computes', async () => {
      const { data: config } = await service
        .from('exam_seb_configs')
        .select('config_key, browser_exam_keys')
        .eq('exam_version_id', fixture.examVersionId)
        .single();

      const verdict = verifySebRequest({
        url,
        hashes: { configKeyHash: sebRequestHash(url, config!.config_key as string, sha256Hex) },
        keys: {
          configKey: config!.config_key,
          browserExamKeys: config!.browser_exam_keys,
        },
        settings: { ...resolveSebSettings({ require_seb: true }) },
        sha256: sha256Hex,
      });

      expect(verdict).toMatchObject({ required: true, accepted: true, matched: 'config_key' });
    });

    it('REFUSES a forged hash and an absent one', async () => {
      const { data: config } = await service
        .from('exam_seb_configs')
        .select('config_key, browser_exam_keys')
        .eq('exam_version_id', fixture.examVersionId)
        .single();

      const keys = {
        configKey: config!.config_key,
        browserExamKeys: config!.browser_exam_keys,
      };
      const settings = resolveSebSettings({ require_seb: true });

      const forged = verifySebRequest({
        url,
        hashes: { configKeyHash: 'f'.repeat(64) },
        keys,
        settings,
        sha256: sha256Hex,
      });
      expect(forged).toMatchObject({ accepted: false, reason: 'hash_mismatch' });

      const absent = verifySebRequest({ url, hashes: {}, keys, settings, sha256: sha256Hex });
      expect(absent).toMatchObject({ accepted: false, reason: 'no_seb_header' });
    });

    it('records the verdict in the append-only audit log, coalesced', async () => {
      const { data: attempt } = await service
        .from('attempts')
        .insert({
          schedule_id: fixture.scheduleId,
          user_id: fixture.studentId,
          exam_version_id: fixture.examVersionId,
          org_id: fixture.orgId,
          status: 'PRECREATED',
          seed: '42' as never,
          duration_sec: 600,
        })
        .select('id')
        .single();

      const attemptId = attempt!.id;

      const first = await service.rpc('record_seb_decision', {
        p_attempt_id: attemptId,
        p_accepted: false,
        p_reason: 'no_seb_header',
        p_detail: { path: '/exam/x' } as never,
      });
      expect((first.data as { recorded?: boolean })?.recorded).toBe(true);

      // Same decision inside the window: not written again.
      const repeat = await service.rpc('record_seb_decision', {
        p_attempt_id: attemptId,
        p_accepted: false,
        p_reason: 'no_seb_header',
        p_detail: {} as never,
      });
      expect((repeat.data as { recorded?: boolean })?.recorded).toBe(false);

      // A CHANGE of decision always writes: "this candidate got in" is the event.
      const changed = await service.rpc('record_seb_decision', {
        p_attempt_id: attemptId,
        p_accepted: true,
        p_reason: 'config_key',
        p_detail: {} as never,
      });
      expect((changed.data as { recorded?: boolean })?.recorded).toBe(true);

      const { data: rows } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('entity_id', attemptId)
        .in('action', ['seb.accept', 'seb.refuse'])
        .order('id');

      expect((rows ?? []).map((row) => row.action)).toEqual(['seb.refuse', 'seb.accept']);
      // And no key is anywhere in the trail.
      expect(JSON.stringify(rows)).not.toContain(CONFIG_KEY);
      expect(JSON.stringify(rows)).not.toContain(BEK);
    });

    it('refuses a candidate recording a verdict for themselves', async () => {
      const student = await signInAs('student');
      try {
        const { error } = await student.rpc('record_seb_decision', {
          p_attempt_id: '00000000-0000-4000-8000-000000000000',
          p_accepted: true,
        });
        expect(error).toBeTruthy();
      } finally {
        await signOutLocal(student);
      }
    });
  });

  /* -------------------------------------------------------------------------
   * 3 · the staff path
   * ---------------------------------------------------------------------- */
  describe('3 · setting keys is an audited staff action', () => {
    let fixture: DeliveryFixture;

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'seb-staff', questionCount: 2 });
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('lets the examiner set keys, and audits WITHOUT the key', async () => {
      const examiner = await signInAs('examiner');
      try {
        const { data, error } = await examiner.rpc('set_exam_seb_config', {
          p_exam_version_id: fixture.examVersionId,
          p_config_key: CONFIG_KEY,
          p_browser_exam_keys: [BEK],
          p_start_url: 'https://exams.university.test/student',
        });

        expect(error).toBeNull();
        expect((data as { keyCount?: number })?.keyCount).toBe(2);

        const { data: audit } = await service
          .from('audit_log')
          .select('action, after_jsonb, before_jsonb')
          .eq('entity_id', fixture.examVersionId)
          .eq('action', 'seb.config_set')
          .order('id', { ascending: false })
          .limit(1);

        expect(audit?.[0]?.action).toBe('seb.config_set');
        expect((audit?.[0]?.after_jsonb as { hasConfigKey?: boolean })?.hasConfigKey).toBe(true);
        // The log says THAT the keys changed, never what they are.
        expect(JSON.stringify(audit)).not.toContain(CONFIG_KEY);
        expect(JSON.stringify(audit)).not.toContain(BEK);
      } finally {
        await signOutLocal(examiner);
      }
    });

    it('refuses a candidate setting keys on the exam they are sitting', async () => {
      const student = await signInAs('student');
      try {
        const { error } = await student.rpc('set_exam_seb_config', {
          p_exam_version_id: fixture.examVersionId,
          p_config_key: 'e'.repeat(64),
        });
        expect(error?.code).toBe('42501');
      } finally {
        await signOutLocal(student);
      }
    });

    it('refuses a Config Key that is not a 64-hex digest', async () => {
      const examiner = await signInAs('examiner');
      try {
        const { error } = await examiner.rpc('set_exam_seb_config', {
          p_exam_version_id: fixture.examVersionId,
          p_config_key: 'not-a-key',
        });
        expect(error?.code).toBe('22023');
        expect(error?.message).toMatch(/64 lowercase hex/i);
      } finally {
        await signOutLocal(examiner);
      }
    });

    it('keeps the quit password when only the keys are rotated', async () => {
      const examiner = await signInAs('examiner');
      try {
        await examiner.rpc('set_exam_seb_config', {
          p_exam_version_id: fixture.examVersionId,
          p_config_key: CONFIG_KEY,
          p_quit_password_hash: sha256Hex('let me out'),
        });

        // A later call that says nothing about the password must not drop it:
        // that is what `p_clear_quit_password` exists to distinguish.
        await examiner.rpc('set_exam_seb_config', {
          p_exam_version_id: fixture.examVersionId,
          p_config_key: CONFIG_KEY,
          p_browser_exam_keys: [BEK],
        });

        const { data } = await examiner.rpc('get_exam_seb_status', {
          p_exam_version_id: fixture.examVersionId,
        });
        expect((data as { hasQuitPassword?: boolean })?.hasQuitPassword).toBe(true);

        // And an explicit clear does remove it.
        await examiner.rpc('set_exam_seb_config', {
          p_exam_version_id: fixture.examVersionId,
          p_config_key: CONFIG_KEY,
          p_clear_quit_password: true,
        });
        const { data: cleared } = await examiner.rpc('get_exam_seb_status', {
          p_exam_version_id: fixture.examVersionId,
        });
        expect((cleared as { hasQuitPassword?: boolean })?.hasQuitPassword).toBe(false);
      } finally {
        await signOutLocal(examiner);
      }
    });
  });

  /* -------------------------------------------------------------------------
   * 4 · SSO against a mock identity provider
   * ---------------------------------------------------------------------- */
  describe('4 · an OIDC login maps, provisions and elevates', () => {
    let mock: MockOidc;
    let orgId = '';
    const subject = `student-${Date.now()}`;
    const clientId = 'exam-portal-test';
    const clientSecret = 'test-secret';

    beforeAll(async () => {
      mock = await startMockOidc({
        clientId,
        clientSecret,
        user: { sub: subject, email: `${subject}@university.test`, emailVerified: true },
      });

      const { data: org } = await service.from('orgs').select('id').limit(1).single();
      orgId = org!.id;
    }, 60_000);

    afterAll(async () => {
      await mock?.close();

      // Leave no provisioned users or mappings behind for the next suite.
      const { data: identities } = await service
        .from('sso_identities')
        .select('user_id')
        .like('subject', 'student-%');

      for (const identity of identities ?? []) {
        await service.auth.admin.deleteUser(identity.user_id).catch(() => undefined);
      }
      await service.from('sso_role_mappings').delete().eq('org_id', orgId);
    });

    /** The whole token dance, as the service does it, without a browser. */
    async function signInThroughMock(user: {
      sub: string;
      email?: string;
      emailVerified?: boolean;
      name?: string;
      groups?: string[];
    }) {
      mock.setUser(user);

      const nonce = `nonce-${Math.random().toString(36).slice(2)}${'x'.repeat(20)}`;
      const verifier = 'v'.repeat(64);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const redirectUri = 'http://127.0.0.1:3000/api/v1/auth/sso/callback';

      // 1. authorize → a code
      const authorize = await fetch(
        `${mock.authorizationEndpoint}?${new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: redirectUri,
          scope: 'openid profile email',
          state: 's'.repeat(32),
          nonce,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        })}`,
        { redirect: 'manual' },
      );
      const code = new URL(authorize.headers.get('location') ?? '').searchParams.get('code');
      expect(code).toBeTruthy();

      // 2. token → an ID token
      const token = await fetch(mock.tokenEndpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from(
            `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
          ).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: code as string,
          redirect_uri: redirectUri,
          client_id: clientId,
          code_verifier: verifier,
        }).toString(),
      });
      expect(token.ok).toBe(true);
      const { id_token: idToken } = (await token.json()) as { id_token: string };

      // 3. the SIGNATURE, for real, against the mock's published JWKS
      const verified = await verifyIdTokenSignature(idToken, mock.jwksUri);
      expect(verified.ok).toBe(true);
      if (!verified.ok) throw new Error('signature check failed');

      // 4. the CLAIMS
      const claims = validateIdTokenClaims(
        verified.value,
        {
          issuer: mock.issuer,
          clientId,
          nonce,
          clockSkewSec: 60,
          maxAgeSec: 600,
        },
        Date.now(),
      );
      expect(claims.ok).toBe(true);
      if (!claims.ok) throw new Error('claim check failed');

      return { idToken, claims: claims.value, nonce };
    }

    it('PKCE and client authentication actually reach the provider', async () => {
      await signInThroughMock({ sub: subject, email: `${subject}@university.test`, emailVerified: true });

      const last = mock.lastTokenRequest();
      expect(last?.body.code_verifier).toBeTruthy();
      expect(last?.body.grant_type).toBe('authorization_code');
      expect(last?.authorization).toMatch(/^Basic /);
    });

    it('provisions a first-time user as a STUDENT and nothing else', async () => {
      const { claims } = await signInThroughMock({
        sub: subject,
        email: `${subject}@university.test`,
        emailVerified: true,
        name: 'Sita Student',
        // A group that would elevate, IF a mapping existed and were enabled.
        groups: ['staff'],
      });

      const identity = toVerifiedIdentity({
        claims: claims as IdTokenClaims,
        provider: 'oidc:mock',
        protocol: 'oidc',
        groupsClaim: 'groups',
        allowUnverifiedEmail: false,
      });

      const decision = provisioningDecision({
        identity,
        verified: true,
        mappings: [],
        orgId,
        existingRoles: [],
        claimElevationEnabled: true,
      });

      const { data: created } = await service.auth.admin.createUser({
        email: identity.email as string,
        email_confirm: true,
        user_metadata: { full_name: identity.fullName, org_id: orgId },
      });
      const createdId = created?.user?.id;
      expect(createdId).toBeTruthy();
      if (!createdId) throw new Error('the admin API created no user');

      const { data, error } = await service.rpc('provision_sso_identity', {
        p_user_id: createdId,
        p_provider: 'oidc:mock',
        p_subject: identity.subject,
        p_email: identity.email as string,
        p_org_id: orgId,
        p_claims: { email_verified: true, groups: identity.groups } as never,
        p_grants: decision.grants as never,
      });

      expect(error).toBeNull();
      const outcome = data as { firstLogin?: boolean; granted?: Array<{ roleKey: string }> };
      expect(outcome.firstLogin).toBe(true);
      expect(outcome.granted?.map((grant) => grant.roleKey)).toEqual(['student']);

      const { data: roles } = await service
        .from('user_roles')
        .select('role_key')
        .eq('user_id', createdId);
      expect((roles ?? []).map((row) => row.role_key)).toEqual(['student']);

      const { data: audit } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('entity_id', createdId)
        .order('id');

      const actions = (audit ?? []).map((row) => row.action);
      expect(actions).toContain('sso.provision');
      expect(actions).toContain('sso.role_grant');
    });

    it('maps the SAME subject to the same user on a return visit', async () => {
      const { data: before } = await service
        .from('sso_identities')
        .select('user_id, login_count')
        .eq('provider', 'oidc:mock')
        .eq('subject', subject)
        .single();

      const { data, error } = await service.rpc('provision_sso_identity', {
        p_user_id: before!.user_id,
        p_provider: 'oidc:mock',
        p_subject: subject,
        p_org_id: orgId,
        p_grants: [] as never,
      });

      expect(error).toBeNull();
      expect((data as { firstLogin?: boolean }).firstLogin).toBe(false);

      const { data: after } = await service
        .from('sso_identities')
        .select('user_id, login_count, last_login_at')
        .eq('provider', 'oidc:mock')
        .eq('subject', subject)
        .single();

      expect(after!.user_id).toBe(before!.user_id);
      expect(after!.login_count).toBe((before!.login_count ?? 0) + 1);
      expect(after!.last_login_at).not.toBeNull();
    });

    it('refuses to re-point a subject at a different portal user', async () => {
      const { data: other } = await service.auth.admin.createUser({
        email: `other-${Date.now()}@university.test`,
        email_confirm: true,
        user_metadata: { org_id: orgId },
      });
      const otherId = other?.user?.id;
      if (!otherId) throw new Error('the admin API created no user');

      const { error } = await service.rpc('provision_sso_identity', {
        p_user_id: otherId,
        p_provider: 'oidc:mock',
        p_subject: subject,
        p_org_id: orgId,
        p_grants: [] as never,
      });

      expect(error?.code).toBe('23505');
      expect(error?.message).toMatch(/already linked to another portal user/i);

      await service.auth.admin.deleteUser(otherId);
    });

    it('elevates from a verified claim only when an administrator mapped it', async () => {
      const admin = await signInAs('admin');
      try {
        const { error } = await admin.rpc('set_sso_role_mapping', {
          p_org_id: orgId,
          p_provider: 'oidc:mock',
          p_claim: 'groups',
          p_claim_value: 'exam-officers',
          p_role_key: 'invigilator',
          p_scope_type: 'org',
        });
        expect(error).toBeNull();
      } finally {
        await signOutLocal(admin);
      }

      const { data: mappings } = await service.rpc('sso_role_mappings_for', {
        p_org_id: orgId,
        p_provider: 'oidc:mock',
      });

      const { data: identity } = await service
        .from('sso_identities')
        .select('user_id')
        .eq('provider', 'oidc:mock')
        .eq('subject', subject)
        .single();

      const decision = provisioningDecision({
        identity: {
          provider: 'oidc:mock',
          protocol: 'oidc',
          subject,
          email: null,
          emailVerified: true,
          fullName: '',
          groups: ['exam-officers'],
        },
        verified: true,
        mappings: (mappings ?? []).map((row) => ({
          claim: row.claim,
          claimValue: row.claim_value,
          roleKey: row.role_key,
          scopeType: row.scope_type as 'org',
          scopeId: row.scope_id,
        })),
        orgId,
        existingRoles: ['student'],
        claimElevationEnabled: true,
      });

      expect(decision.elevated).toBe(true);
      expect(decision.grants.map((grant) => grant.roleKey)).toEqual(['invigilator']);

      const { error } = await service.rpc('provision_sso_identity', {
        p_user_id: (identity as { user_id: string }).user_id,
        p_provider: 'oidc:mock',
        p_subject: subject,
        p_org_id: orgId,
        p_grants: decision.grants as never,
      });
      expect(error).toBeNull();

      const { data: roles } = await service
        .from('user_roles')
        .select('role_key')
        .eq('user_id', (identity as { user_id: string }).user_id);
      expect((roles ?? []).map((row) => row.role_key).sort()).toEqual(['invigilator', 'student']);

      const { data: audit } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('entity_id', (identity as { user_id: string }).user_id)
        .eq('action', 'sso.role_grant')
        .order('id', { ascending: false })
        .limit(1);

      expect((audit?.[0]?.after_jsonb as { source?: string })?.source).toBe('claim');
      expect((audit?.[0]?.after_jsonb as { claimValue?: string })?.claimValue).toBe(
        'exam-officers',
      );
    });

    it('NEVER grants super_admin or a global scope from a claim, at any layer', async () => {
      const admin = await signInAs('admin');
      try {
        // The RPC refuses the mapping outright...
        const superAdmin = await admin.rpc('set_sso_role_mapping', {
          p_org_id: orgId,
          p_provider: 'oidc:mock',
          p_claim: 'groups',
          p_claim_value: 'it-admins',
          p_role_key: 'super_admin',
          p_scope_type: 'org',
        });
        expect(superAdmin.error?.code).toBe('42501');

        const globalScope = await admin.rpc('set_sso_role_mapping', {
          p_org_id: orgId,
          p_provider: 'oidc:mock',
          p_claim: 'groups',
          p_claim_value: 'it-admins',
          p_role_key: 'org_admin',
          p_scope_type: 'global',
        });
        expect(globalScope.error?.code).toBe('42501');
      } finally {
        await signOutLocal(admin);
      }

      // ...and the provisioning function refuses the grant even if one arrived.
      const { data: identity } = await service
        .from('sso_identities')
        .select('user_id')
        .eq('provider', 'oidc:mock')
        .eq('subject', subject)
        .single();

      const { data } = await service.rpc('provision_sso_identity', {
        p_user_id: (identity as { user_id: string }).user_id,
        p_provider: 'oidc:mock',
        p_subject: subject,
        p_org_id: orgId,
        p_grants: [
          { roleKey: 'super_admin', scopeType: 'org', scopeId: orgId },
          { roleKey: 'org_admin', scopeType: 'global', scopeId: null },
        ] as never,
      });

      const refused = (data as { refused?: Array<{ roleKey: string; reason: string }> }).refused;
      expect(refused).toHaveLength(2);
      expect(refused?.[0]?.reason).toMatch(/never granted from an identity-provider claim/i);

      const { data: roles } = await service
        .from('user_roles')
        .select('role_key')
        .eq('user_id', (identity as { user_id: string }).user_id);
      expect((roles ?? []).map((row) => row.role_key)).not.toContain('super_admin');
      expect((roles ?? []).map((row) => row.role_key)).not.toContain('org_admin');
    });

    it('refuses a token whose signature does not match the published keys', async () => {
      const { idToken } = await signInThroughMock({ sub: subject });

      // Flip a byte in the signature.
      const parts = idToken.split('.');
      const tamperedSignature = parts[2]!.replace(/^./, (c) => (c === 'A' ? 'B' : 'A'));
      const tampered = `${parts[0]}.${parts[1]}.${tamperedSignature}`;

      const verified = await verifyIdTokenSignature(tampered, mock.jwksUri);
      expect(verified.ok).toBe(false);
      if (!verified.ok) {
        expect(verified.errors[0]?.message).toMatch(/signature does not match/i);
      }
    });

    it('refuses a token minted for a different audience or issuer', async () => {
      const { idToken, nonce } = await signInThroughMock({ sub: subject });
      const verified = await verifyIdTokenSignature(idToken, mock.jwksUri);
      if (!verified.ok) throw new Error('expected a valid signature');

      const wrongAudience = validateIdTokenClaims(
        verified.value,
        { issuer: mock.issuer, clientId: 'someone-else', nonce, clockSkewSec: 60, maxAgeSec: 600 },
        Date.now(),
      );
      expect(wrongAudience.ok).toBe(false);

      const wrongIssuer = validateIdTokenClaims(
        verified.value,
        {
          issuer: 'https://idp.elsewhere.test',
          clientId,
          nonce,
          clockSkewSec: 60,
          maxAgeSec: 600,
        },
        Date.now(),
      );
      expect(wrongIssuer.ok).toBe(false);
    });

    it('refuses a token bound to a different login (the nonce)', async () => {
      const { idToken } = await signInThroughMock({ sub: subject });
      const verified = await verifyIdTokenSignature(idToken, mock.jwksUri);
      if (!verified.ok) throw new Error('expected a valid signature');

      const replayed = validateIdTokenClaims(
        verified.value,
        { issuer: mock.issuer, clientId, nonce: 'n'.repeat(32), clockSkewSec: 60, maxAgeSec: 600 },
        Date.now(),
      );
      expect(replayed.ok).toBe(false);
      if (!replayed.ok) expect(replayed.errors[0]?.message).toMatch(/nonce_mismatch/);
    });

    it('refuses an alg=none token outright', async () => {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({ iss: mock.issuer, sub: 'intruder', aud: clientId }),
      ).toString('base64url');

      const verified = await verifyIdTokenSignature(`${header}.${payload}.`, mock.jwksUri);
      expect(verified.ok).toBe(false);
      if (!verified.ok) expect(verified.errors[0]?.message).toMatch(/does not accept/i);
    });
  });

  /* -------------------------------------------------------------------------
   * 6 · the settings block actually reaches the database
   * ---------------------------------------------------------------------- */
  describe('6 · publish refuses a locked-down exam with no key', () => {
    let fixture: DeliveryFixture | null = null;

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('stores settings_jsonb.seb rather than silently stripping it', async () => {
      /**
       * The Pass 9 lesson, asserted rather than assumed.
       *
       * A plain `z.object()` strips unknown keys, so a settings block declared in
       * the engine but missing from `ExamSettingsInput` never reaches the
       * database — and the resolver reads the absence as "off". That shipped
       * twice (Pass 8's `grading`, Pass 9's `proctoring`). This is the test that
       * would have caught either.
       */
      fixture = await buildDeliveryFixture({
        label: 'seb-settings',
        questionCount: 2,
        seb: {
          require_seb: true,
          allow_js_api: false,
          download_note: 'Open the configuration from the desktop.',
          accept_keys: ['config_key'],
        },
        sebKeys: { configKey: CONFIG_KEY },
      });

      const { data } = await service
        .from('exam_versions')
        .select('settings_jsonb')
        .eq('id', fixture.examVersionId)
        .single();

      const stored = (data?.settings_jsonb as { seb?: Record<string, unknown> } | null)?.seb;
      expect(stored, 'settings_jsonb.seb was stripped on the way to the database').toBeTruthy();
      expect(stored).toMatchObject({
        require_seb: true,
        allow_js_api: false,
        download_note: 'Open the configuration from the desktop.',
        accept_keys: ['config_key'],
      });

      // And the engine reads back exactly what the author chose.
      const resolved = resolveSebSettings(stored);
      expect(resolved.require_seb).toBe(true);
      expect(resolved.allow_js_api).toBe(false);
      expect(resolved.accept_keys).toEqual(['config_key']);
    }, 120_000);

    it('REFUSES to publish an exam that requires SEB with no key at all', async () => {
      /**
       * The rule the settings cannot state on their own. Such an exam would
       * answer `no_keys_configured` to every candidate including a correctly
       * configured client — a failure nobody discovers until exam morning, so
       * publish is where it is caught.
       */
      await expect(
        buildDeliveryFixture({
          label: 'seb-nokey',
          questionCount: 2,
          seb: { require_seb: true },
        }),
      ).rejects.toThrow(/no Config Key or Browser Exam Key/i);
    }, 120_000);
  });

  /* -------------------------------------------------------------------------
   * 5 · the authorisation surface
   * ---------------------------------------------------------------------- */
  describe('5 · nothing new is reachable without the right session', () => {
    it('anon cannot reach any of the ten new functions', async () => {
      const anon = anonClient();

      const calls: Array<[string, Record<string, unknown>]> = [
        ['set_exam_seb_config', { p_exam_version_id: '00000000-0000-4000-8000-000000000000' }],
        ['get_exam_seb_status', { p_exam_version_id: '00000000-0000-4000-8000-000000000000' }],
        ['attempt_seb_requirement', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        ['record_seb_decision', { p_attempt_id: '00000000-0000-4000-8000-000000000000', p_accepted: true }],
        ['sso_user_for_subject', { p_provider: 'oidc:mock', p_subject: 'x' }],
        [
          'provision_sso_identity',
          { p_user_id: '00000000-0000-4000-8000-000000000000', p_provider: 'oidc:mock', p_subject: 'x' },
        ],
        ['sso_role_mappings_for', { p_org_id: '00000000-0000-4000-8000-000000000000', p_provider: 'oidc:mock' }],
        [
          'set_sso_role_mapping',
          {
            p_org_id: '00000000-0000-4000-8000-000000000000',
            p_provider: 'oidc:mock',
            p_claim: 'groups',
            p_claim_value: 'x',
            p_role_key: 'student',
          },
        ],
        ['grant_user_role', { p_user_id: '00000000-0000-4000-8000-000000000000', p_role_key: 'student' }],
        ['revoke_user_role', { p_user_id: '00000000-0000-4000-8000-000000000000', p_role_key: 'student' }],
      ];

      for (const [name, args] of calls) {
        const { error } = await anon.rpc(name as never, args as never);
        expect(error, `anon must not reach public.${name}()`).not.toBeNull();
        expect(
          `${error?.code ?? ''} ${error?.message ?? ''}`,
          `anon reached public.${name}() far enough to run it`,
        ).toMatch(/42501|permission denied|not find the function|schema cache/i);
      }
    });

    it('a candidate cannot reach the SSO identity layer', async () => {
      const student = await signInAs('student');
      try {
        for (const [name, args] of [
          ['sso_user_for_subject', { p_provider: 'oidc:mock', p_subject: 'x' }],
          [
            'provision_sso_identity',
            {
              p_user_id: '00000000-0000-4000-8000-000000000000',
              p_provider: 'oidc:mock',
              p_subject: 'x',
            },
          ],
          [
            'sso_role_mappings_for',
            { p_org_id: '00000000-0000-4000-8000-000000000000', p_provider: 'oidc:mock' },
          ],
        ] as Array<[string, Record<string, unknown>]>) {
          const { error } = await student.rpc(name as never, args as never);
          expect(error, `a session must not reach public.${name}()`).not.toBeNull();
        }
      } finally {
        await signOutLocal(student);
      }
    });

    it('a candidate cannot grant themselves a role', async () => {
      const student = await signInAs('student');
      try {
        const {
          data: { user },
        } = await student.auth.getUser();

        const { error } = await student.rpc('grant_user_role', {
          p_user_id: user!.id,
          p_role_key: 'org_admin',
          p_scope_type: 'org',
          p_reason: 'promoting myself',
        });

        expect(error?.code).toBe('42501');

        const { data: roles } = await service
          .from('user_roles')
          .select('role_key')
          .eq('user_id', user!.id);
        expect((roles ?? []).map((row) => row.role_key)).not.toContain('org_admin');
      } finally {
        await signOutLocal(student);
      }
    });

    it('an org admin cannot grant super_admin or a global role', async () => {
      const admin = await signInAs('admin');
      try {
        const {
          data: { user },
        } = await admin.auth.getUser();

        const superAdmin = await admin.rpc('grant_user_role', {
          p_user_id: user!.id,
          p_role_key: 'super_admin',
          p_scope_type: 'org',
        });
        // The seeded admin is an org_admin, not a super_admin.
        expect(superAdmin.error?.code).toBe('42501');

        const globalRole = await admin.rpc('grant_user_role', {
          p_user_id: user!.id,
          p_role_key: 'examiner',
          p_scope_type: 'global',
        });
        expect(globalRole.error?.code).toBe('42501');
      } finally {
        await signOutLocal(admin);
      }
    });

    it('an admin CAN grant a role in their own org, and it is audited with the reason', async () => {
      const admin = await signInAs('admin');
      let targetId = '';
      try {
        const student = await signInAs('student2');
        const {
          data: { user },
        } = await student.auth.getUser();
        targetId = user!.id;
        await signOutLocal(student);

        const { error } = await admin.rpc('grant_user_role', {
          p_user_id: targetId,
          p_role_key: 'grader',
          p_scope_type: 'org',
          p_reason: 'covering for the marking week',
        });
        expect(error).toBeNull();

        const { data: audit } = await service
          .from('audit_log')
          .select('action, after_jsonb')
          .eq('entity_id', targetId)
          .eq('action', 'role.grant')
          .order('id', { ascending: false })
          .limit(1);

        expect((audit?.[0]?.after_jsonb as { reason?: string })?.reason).toBe(
          'covering for the marking week',
        );
        expect((audit?.[0]?.after_jsonb as { source?: string })?.source).toBe('admin');

        // And the counterpart is just as auditable.
        const revoked = await admin.rpc('revoke_user_role', {
          p_user_id: targetId,
          p_role_key: 'grader',
          p_scope_type: 'org',
          p_reason: 'marking week over',
        });
        expect(revoked.error).toBeNull();
        expect((revoked.data as { removed?: number })?.removed).toBe(1);
      } finally {
        await signOutLocal(admin);
        if (targetId) {
          await service
            .from('user_roles')
            .delete()
            .eq('user_id', targetId)
            .eq('role_key', 'grader');
        }
      }
    });
  });
});
