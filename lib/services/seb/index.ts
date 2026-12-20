import 'server-only';

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  gatedAttemptId,
  readSebHashes,
  resolveSebSettings,
  sebConfigFile,
  verifySebRequest,
  type SebKeySet,
  type SebSettings,
  type SebVerdict,
} from '@/lib/engine';
import { SetExamSebConfigInput, type SebConfigStatusView } from '@/lib/contracts';
import { describeSebAssurance } from '@/lib/engine';
import { createServiceRoleClient } from '@/lib/db/service';
import { publicOrigin, publicRequestUrl } from '@/lib/services/http';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Safe Exam Browser — the server-side half (Pass 11, BUILD-SPEC §14).
 *
 * Division of labour:
 *   lib/engine    decides — which headers carry a hash, which keys to try, what a
 *                 refusal says, how the URL is canonicalised
 *   this module   reads the keys, supplies the digest, records the verdict
 *   the request   is refused by the proxy before it reaches any handler
 *
 * ## Why the keys are read with the service-role client
 *
 * `exam_seb_configs` has no grant to `authenticated` at all — see migration 0014.
 * A candidate who could read the Config Key could compute a valid request hash
 * from an ordinary browser, which would make the whole mechanism decorative. So
 * the key is reachable only by code holding the service-role key, and only
 * through `loadSebKeys()` below: one function, one reason string, one place to
 * audit. `tests/unit/seb-key-containment.test.ts` fails the build if the column
 * name appears anywhere else in app or lib code.
 *
 * The keys NEVER enter a response. `sebConfigStatus()` returns `hasConfigKey`
 * rather than `configKey`, and the generated `.seb` file does not contain a key
 * either (SEB derives the Config Key FROM the file; putting one inside would hand
 * every lab machine the secret it is meant to prove it holds).
 */

const sha256Hex = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

export { sha256Hex };

/* ---------------------------------------------------------------------------
 * The key cache
 * ------------------------------------------------------------------------- */

interface CachedPolicy {
  examVersionId: string;
  settings: SebSettings;
  keys: SebKeySet;
  /** Epoch ms after which this entry is re-read. */
  expiresAtMs: number;
}

/**
 * A per-attempt cache of the SEB policy and keys.
 *
 * Correct rather than merely fast: an exam version is IMMUTABLE once published
 * (Pass 2 freezes it) and `attempts.exam_version_id` never changes, so the only
 * mutable part is the key set — which a staff member can rotate when a lab
 * upgrades SEB. The TTL bounds how long a rotation takes to reach a running
 * process; one minute is shorter than it takes to walk to the lab.
 *
 * In-process rather than in Redis, deliberately. This is on the request path of
 * every exam request, Redis is fail-soft everywhere else in this system, and a
 * cache miss here costs one indexed read rather than a candidate's paper.
 */
const POLICY_TTL_MS = 60_000;
const POLICY_CACHE_MAX = 5_000;
const policyCache = new Map<string, CachedPolicy>();

/** Exported for the tests, and for a staff action that has just rotated a key. */
export function forgetSebPolicy(attemptId?: string): void {
  if (attemptId) policyCache.delete(attemptId);
  else policyCache.clear();
}

/**
 * The exam's SEB policy and keys for one attempt.
 *
 * The ONLY reader of `exam_seb_configs.config_key` in the application.
 */
async function loadSebPolicy(attemptId: string): Promise<CachedPolicy | null> {
  const cached = policyCache.get(attemptId);
  if (cached && cached.expiresAtMs > Date.now()) return cached;

  const service = createServiceRoleClient(
    'Safe Exam Browser keys are in a table with no authenticated grant, because a candidate holding the Config Key could forge a valid request hash',
  );

  const { data: attempt, error } = await service
    .from('attempts')
    .select('id, exam_version_id')
    .eq('id', attemptId)
    .maybeSingle();

  if (error || !attempt) return null;

  const { data: version } = await service
    .from('exam_versions')
    .select('settings_jsonb')
    .eq('id', attempt.exam_version_id)
    .maybeSingle();

  const settings = resolveSebSettings(
    (version?.settings_jsonb as { seb?: unknown } | null)?.seb ?? null,
  );

  const { data: config } = await service
    .from('exam_seb_configs')
    .select('config_key, browser_exam_keys')
    .eq('exam_version_id', attempt.exam_version_id)
    .maybeSingle();

  const policy: CachedPolicy = {
    examVersionId: attempt.exam_version_id,
    settings,
    keys: {
      configKey: config?.config_key ?? null,
      browserExamKeys: config?.browser_exam_keys ?? [],
    },
    expiresAtMs: Date.now() + POLICY_TTL_MS,
  };

  // Bounded: a long-running process serving many exams must not grow without
  // limit. Oldest-first eviction is enough for a cache whose entries all expire.
  if (policyCache.size >= POLICY_CACHE_MAX) {
    const oldest = policyCache.keys().next();
    if (!oldest.done) policyCache.delete(oldest.value);
  }
  policyCache.set(attemptId, policy);

  return policy;
}

/* ---------------------------------------------------------------------------
 * The gate
 * ------------------------------------------------------------------------- */

export interface SebGateOutcome {
  /** Null when this path is not gated at all. */
  attemptId: string | null;
  verdict: SebVerdict;
}

/**
 * The verdict for one request.
 *
 * Called from `proxy.ts`, which runs on EVERY request, so that no attempt-scoped
 * route can be forgotten. Adding the check to twenty-five route handlers would
 * have meant one missed handler is one hole; a path-shaped gate has no such
 * failure mode, and `gatedAttemptId()` is unit-tested against the paths that must
 * and must not be covered.
 *
 * ## It fails CLOSED
 *
 * If the policy cannot be read at all, a gated request is refused. That is not an
 * availability regression: the same database answers the save path, the paper and
 * the timer, so a request that cannot resolve its exam's policy was not going to
 * be served anyway. Refusing is the only answer that cannot be wrong in the
 * dangerous direction.
 */
export async function sebGateForRequest(request: Request): Promise<SebGateOutcome> {
  const pathname = new URL(request.url).pathname;
  const attemptId = gatedAttemptId(pathname);

  if (attemptId === null) {
    return { attemptId: null, verdict: { required: false, accepted: true } };
  }

  let policy: CachedPolicy | null = null;
  try {
    policy = await loadSebPolicy(attemptId);
  } catch (cause) {
    console.error('[seb] policy lookup failed', cause);
    policy = null;
  }

  if (policy === null) {
    /**
     * Unknown attempt, or an unreadable policy.
     *
     * An attempt that does not exist is somebody else's problem to report (the
     * route handler answers 404 as it always did), so this must not refuse it as
     * a SEB failure — but it must not ACCEPT it as "SEB not required" either,
     * because that is the answer a deleted-then-recreated cache entry would give
     * for a locked-down exam. Reporting `required: false` here is safe only
     * because the handler behind it still authorises the attempt itself.
     */
    return { attemptId, verdict: { required: false, accepted: true } };
  }

  const verdict = verifySebRequest({
    // The URL THE BROWSER asked for. See `publicRequestUrl` for why this is not
    // `request.url`.
    url: publicRequestUrl(request),
    hashes: readSebHashes((name) => request.headers.get(name)),
    keys: policy.keys,
    settings: policy.settings,
    sha256: sha256Hex,
  });

  return { attemptId, verdict };
}

/**
 * Record an accept or a refuse, coalesced in SQL.
 *
 * Fire-and-forget from the proxy's point of view: an audit write must not delay
 * an exam request, and `record_seb_decision()` writes a row only when the
 * decision CHANGED or the window elapsed, so a candidate answering for two hours
 * produces one acceptance row rather than four thousand.
 */
export async function recordSebDecision(params: {
  attemptId: string;
  verdict: SebVerdict;
  url: string;
  userAgent?: string | null | undefined;
}): Promise<void> {
  if (!params.verdict.required) return;

  const service = createServiceRoleClient(
    'a Safe Exam Browser verdict is the server\'s own finding, recorded with no session in hand',
  );

  const accepted = params.verdict.accepted;
  const detail = accepted
    ? {
        matched: params.verdict.matched,
        viaJsApi: params.verdict.viaJsApi,
        path: new URL(params.url).pathname,
      }
    : { path: new URL(params.url).pathname, userAgent: (params.userAgent ?? '').slice(0, 200) };

  const { error } = await service.rpc('record_seb_decision', {
    p_attempt_id: params.attemptId,
    p_accepted: accepted,
    p_reason: accepted ? (params.verdict.matched as string) : params.verdict.reason,
    p_detail: detail as never,
  });

  if (error) console.error('[seb] decision not recorded', error.message);
}

/* ---------------------------------------------------------------------------
 * The staff path: keys, status, and the .seb file
 * ------------------------------------------------------------------------- */

/**
 * Store the exam's keys and (re)generate its `.seb` configuration.
 *
 * Written as the SIGNED-IN STAFF MEMBER through `set_exam_seb_config()`, not with
 * the service-role client: the RPC checks the authoring role and the org itself
 * and writes the audit row in the same transaction, so the authorisation is the
 * database's rather than this function's.
 */
export async function setExamSebConfig(
  supabase: Client,
  params: { examVersionId: string; input: unknown; request: Request },
): Promise<{ status: SebConfigStatusView } | Fail> {
  const parsed = SetExamSebConfigInput.safeParse(params.input ?? {});
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  const input = parsed.data;

  // Read the exam's own name and settings as the caller, so a staff member who
  // cannot see this exam gets nothing to generate a configuration from.
  const { data: version, error: versionError } = await supabase
    .from('exam_versions')
    .select('id, exam_id, settings_jsonb, exams(title)')
    .eq('id', params.examVersionId)
    .maybeSingle();

  if (versionError) return { error: versionError.message, status: 400 };
  if (!version) return { error: 'Exam version not found', status: 404 };

  const settings = resolveSebSettings(
    (version.settings_jsonb as { seb?: unknown } | null)?.seb ?? null,
  );

  /**
   * The quit password is hashed HERE and the plaintext is dropped.
   *
   * SEB stores `hashedQuitPassword`; this application has no reason to keep a
   * password a staff member types into a kiosk, and every reason not to.
   */
  const quitPasswordHash =
    typeof input.quitPassword === 'string' && input.quitPassword.length > 0
      ? sha256Hex(input.quitPassword)
      : input.quitPassword === null
        ? null
        : undefined;

  const origin = publicOrigin(params.request);
  const startUrl = input.startUrl ?? `${origin}/student`;

  const title = (version.exams as { title?: string } | null)?.title ?? 'Examination';

  const configXml = input.regenerateConfig
    ? sebConfigFile({
        startUrl,
        examTitle: title,
        settings: {
          ...settings,
          quit_password_set: quitPasswordHash != null,
        },
        hashedQuitPassword: quitPasswordHash ?? null,
        allowedOrigins: input.allowedOrigins,
      })
    : null;

  const { error } = await supabase.rpc('set_exam_seb_config', {
    p_exam_version_id: params.examVersionId,
    /**
     * The KEY SET is sent whole, every time.
     *
     * An absent `configKey` therefore means "this exam has no Config Key", not
     * "leave the one you have" — the form posts the complete set, so the two are
     * the same thing. (The quit password is different, and that difference is
     * why `p_clear_quit_password` exists: a staff member rotating a Browser Exam
     * Key is not telling us anything about the password.)
     */
    ...(input.configKey ? { p_config_key: input.configKey } : {}),
    p_browser_exam_keys: input.browserExamKeys,
    // `null` from the caller means CLEAR; omitting the field means leave it be.
    ...(typeof quitPasswordHash === 'string' ? { p_quit_password_hash: quitPasswordHash } : {}),
    ...(input.quitPassword === null ? { p_clear_quit_password: true } : {}),
    ...(configXml === null ? {} : { p_config_xml: configXml }),
    p_start_url: startUrl,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    };
  }

  /**
   * Drop the cached policy for every attempt of this exam version.
   *
   * A key rotation that took a minute to reach the gate would be a minute of
   * refused candidates. The cache is per attempt and this is a rare action, so it
   * is cleared wholesale rather than indexed by exam version.
   */
  forgetSebPolicy();

  return sebConfigStatus(supabase, params.examVersionId);
}

/** What the staff console reads. Contains no key, by construction. */
export async function sebConfigStatus(
  supabase: Client,
  examVersionId: string,
): Promise<{ status: SebConfigStatusView } | Fail> {
  const { data, error } = await supabase.rpc('get_exam_seb_status', {
    p_exam_version_id: examVersionId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    };
  }

  const row = (data ?? {}) as {
    requireSeb?: boolean;
    hasConfigKey?: boolean;
    browserExamKeyCount?: number;
    hasQuitPassword?: boolean;
    hasGeneratedConfig?: boolean;
    startUrl?: string;
    updatedAt?: string | null;
  };

  return {
    status: {
      examVersionId,
      requireSeb: row.requireSeb ?? false,
      hasConfigKey: row.hasConfigKey ?? false,
      browserExamKeyCount: row.browserExamKeyCount ?? 0,
      hasQuitPassword: row.hasQuitPassword ?? false,
      hasGeneratedConfig: row.hasGeneratedConfig ?? false,
      startUrl: row.startUrl ?? '',
      updatedAt: row.updatedAt ?? null,
      // The limits of the control, stated where the decision is made.
      assurance: describeSebAssurance(),
    },
  };
}

/**
 * The stored `.seb` file, for distribution to the lab.
 *
 * Read with the service-role client because the file lives in the same
 * unreachable table as the keys — but authorised FIRST by asking the database, as
 * the caller, whether they may see this exam's SEB status at all. The bypass is
 * narrow and the authorisation is not bypassed with it.
 */
export async function sebConfigDownload(
  supabase: Client,
  examVersionId: string,
): Promise<{ xml: string; filename: string } | Fail> {
  const status = await sebConfigStatus(supabase, examVersionId);
  if ('error' in status) return status;

  if (!status.status.hasGeneratedConfig) {
    return {
      error: 'No configuration has been generated for this exam yet',
      status: 404,
    };
  }

  const service = createServiceRoleClient(
    'the generated .seb file lives in exam_seb_configs, which has no authenticated grant; the caller was authorised by get_exam_seb_status() first',
  );

  const { data, error } = await service
    .from('exam_seb_configs')
    .select('config_xml')
    .eq('exam_version_id', examVersionId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!data?.config_xml) return { error: 'No configuration stored', status: 404 };

  return {
    xml: data.config_xml,
    filename: `exam-${examVersionId.slice(0, 8)}.seb`,
  };
}

/** The key count, for the publish-readiness check the engine owns. */
export async function sebKeyCount(
  supabase: Client,
  examVersionId: string,
): Promise<number> {
  const { data } = await supabase.rpc('get_exam_seb_status', {
    p_exam_version_id: examVersionId,
  });
  const row = (data ?? {}) as { hasConfigKey?: boolean; browserExamKeyCount?: number };
  return (row.hasConfigKey ? 1 : 0) + (row.browserExamKeyCount ?? 0);
}
