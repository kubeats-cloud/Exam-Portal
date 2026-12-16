import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  captureAccepted,
  DEFAULT_PROCTORING_SETTINGS,
  proctoringStateView,
  resolveProctoring,
  snapshotCapFor,
  snapshotMinGapSec,
  type ConsentDecision,
  type IdentityState,
  type ProctorCaptureKind,
  type ProctoringStateView,
  type ResolvedProctoring,
} from '@/lib/engine';
import {
  BypassIdentityInput,
  IdentityConsentInput,
  MAX_PROCTOR_CAPTURE_BYTES,
  PROCTOR_ALT_TEXT,
  PROCTOR_BUCKET,
  PROCTOR_SIGNED_URL_TTL_SEC,
  PurgeCapturesInput,
  sniffProctorMime,
  VerifyIdentityInput,
  type AttemptCapturesView,
  type AttemptIdentityView,
  type ProctorCaptureView,
} from '@/lib/contracts';
import { createServiceRoleClient } from '@/lib/db/service';
import type { Database } from '@/lib/db/types';
import { enqueueCapturePurge } from '@/lib/queue';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Proctored exam mode (Pass 9 — docs/BUILD-SPEC.md §15.1).
 *
 * ## The division of labour, as everywhere else
 *
 *   lib/engine  decides — may the timer start, is this capture accepted at all,
 *                         is a still due, how many may there ever be
 *   this module moves   — it inspects bytes, puts them in the bucket, and calls
 *                         one RPC
 *   Postgres    enforces — consent before any capture, ownership, the interval,
 *                         the cap, and the gate on `start_attempt()`
 *
 * ## Two clients, one rule (the Pass 7/8 shape)
 *
 * The `media_assets` ROW is written by a SECURITY DEFINER function that
 * authorises explicitly. The BYTES move with the service-role client, because
 * `proctor-captures` carries no policy for any session and is unreachable from
 * one by design. Authorisation is in the database; the service role does the one
 * thing it is unavoidable for.
 *
 * ## What is never done here
 *
 * Anything with the content of an image. No decoding beyond the first twelve
 * bytes, no resizing, no face detection, no comparison, no third-party call.
 * §15.1 rules out biometric processing and this pass reads that as "none at
 * all" — so a reader looking for where we might have slipped one in will find
 * that there is no such code path to audit.
 */

export const PROCTOR_SERVICE_REASON =
  'proctor-captures bucket has no session-reachable policy; the server moves the bytes';

export interface CaptureUpload {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/**
 * Everything refused before a byte is stored.
 *
 * Content-based, for Pass 7's reason: `file.type` is whatever the client chose
 * to send and Storage serves an object back with the type we recorded, so
 * trusting the claim is how a bucket of photographs becomes a bucket of
 * anything. A camera blob with no filename is accepted; a PDF renamed to .jpg is
 * not.
 */
export function inspectCapture(
  file: CaptureUpload,
): { mime: string; sha256: string } | { error: string } {
  if (file.bytes.byteLength === 0) return { error: 'That image is empty' };

  if (file.bytes.byteLength > MAX_PROCTOR_CAPTURE_BYTES) {
    return {
      error: `That image is ${(file.bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${(
        MAX_PROCTOR_CAPTURE_BYTES /
        1024 /
        1024
      ).toFixed(0)} MB`,
    };
  }

  const mime = sniffProctorMime(file.bytes);
  if (mime === null) {
    return {
      error:
        'That file is not a PNG, JPEG or WebP photograph. ' +
        '(A PDF or a scan saved as a document is not accepted — take a photo of the card.)',
    };
  }

  return { mime, sha256: createHash('sha256').update(file.bytes).digest('hex') };
}

/* ---------------------------------------------------------------------------
 * Reading state
 * ------------------------------------------------------------------------- */

interface CapturesRpc {
  attemptId?: string;
  settings?: unknown;
  identity?: {
    attemptId?: string;
    consent?: ConsentDecision | null;
    consentAt?: string | null;
    alternativeRoute?: string | null;
    idCardAssetId?: string | null;
    faceAssetId?: string | null;
    capturedAt?: string | null;
    verdict?: string | null;
    verifiedBy?: string | null;
    verifiedAt?: string | null;
    verifyNote?: string | null;
    bypassedAt?: string | null;
    bypassReason?: string | null;
    purgedAt?: string | null;
    expiresAt?: string | null;
  } | null;
  snapshots?: Array<{
    id: string;
    kind: string;
    mime: string;
    bytes: number | string;
    created_at: string;
    client_ts: string | null;
    expires_at: string | null;
    flags: string[] | null;
  }>;
  snapshotCount?: number;
  lastSnapshotAt?: string | null;
  gateSatisfied?: boolean;
  serverNow?: string;
}

function mapRpcError(error: { message: string; code?: string }): Fail {
  if (error.code === 'P0002') return { error: error.message, status: 404 };
  if (error.code === '42501') return { error: error.message, status: 403 };
  if (error.code === '22023') return { error: error.message, status: 400 };
  // 55000 object_not_in_prerequisite_state: the next snapshot is not due yet.
  // 429 rather than 409, so a runner backs off instead of retrying immediately.
  if (error.code === '55000') return { error: error.message, status: 429 };
  return { error: error.message, status: 400 };
}

function invalid(parsed: {
  error: { issues: Array<{ path: PropertyKey[]; message: string }> };
}): Fail {
  return {
    error: 'Validation failed',
    status: 400,
    details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  };
}

async function readCaptures(
  supabase: Client,
  attemptId: string,
  limit = 200,
): Promise<{ row: CapturesRpc; resolved: ResolvedProctoring; state: IdentityState } | Fail> {
  const { data, error } = await supabase.rpc('get_attempt_captures', {
    p_attempt_id: attemptId,
    p_limit: limit,
    // The engine's default, handed to SQL so it can date each capture's expiry.
    p_default_retention_days: DEFAULT_PROCTORING_SETTINGS.retention_days,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as CapturesRpc;
  const resolved = resolveProctoring(row.settings);
  const identity = row.identity ?? null;

  return {
    row,
    resolved,
    state: {
      consent: identity?.consent ?? null,
      idCardCaptured: Boolean(identity?.idCardAssetId),
      faceCaptured: Boolean(identity?.faceAssetId),
      verdict:
        identity?.verdict === 'verified' || identity?.verdict === 'rejected'
          ? identity.verdict
          : 'pending',
      bypassed: Boolean(identity?.bypassedAt),
    },
  };
}

/**
 * What the runner needs: the policy, where this candidate stands, and the gate.
 *
 * Called on the runner's first paint and after every consent or capture, so a
 * candidate who reloads sees the SERVER's view of their identity check rather
 * than a fresh one. The gate is computed by `lib/engine`, not here.
 */
export async function loadProctoringState(
  supabase: Client,
  attemptId: string,
): Promise<{ view: ProctoringStateView; resolved: ResolvedProctoring } | Fail> {
  const read = await readCaptures(supabase, attemptId, 1);
  if ('error' in read) return read;

  const identity = read.row.identity ?? null;

  return {
    resolved: read.resolved,
    view: proctoringStateView({
      proctoring: read.resolved,
      state: read.state,
      consentAt: identity?.consentAt ?? null,
      capturedAt: identity?.capturedAt ?? null,
      verifiedAt: identity?.verifiedAt ?? null,
      bypassedAt: identity?.bypassedAt ?? null,
      snapshotCount: Number(read.row.snapshotCount ?? 0),
      /**
       * `max(created_at)`, returned by the RPC as its own field.
       *
       * Not derived from the `snapshots` array: this call asks for `p_limit: 1`
       * (it wants the policy and the gate, not a gallery) and the array is
       * ordered oldest-first so an invigilator reads a sitting forwards. Taking
       * "the last one" from a one-element ascending page would hand the runner
       * the FIRST still's time, and it would then believe a snapshot was overdue
       * on every tick for the rest of the paper.
       */
      lastSnapshotAt: read.row.lastSnapshotAt ?? null,
    }),
  };
}

/** The invigilator's whole view of one attempt: identity, and the timeline. */
export async function loadAttemptCaptures(
  supabase: Client,
  attemptId: string,
  limit = 200,
): Promise<{ view: AttemptCapturesView } | Fail> {
  const read = await readCaptures(supabase, attemptId, limit);
  if ('error' in read) return read;

  const identity = read.row.identity ?? null;

  const view: AttemptCapturesView = {
    attemptId,
    identity: identity ? mapIdentity(attemptId, identity) : null,
    snapshots: (read.row.snapshots ?? []).map((snapshot) => ({
      id: snapshot.id,
      kind: snapshot.kind as ProctorCaptureView['kind'],
      mime: snapshot.mime,
      bytes: Number(snapshot.bytes),
      capturedAt: snapshot.created_at,
      clientTs: snapshot.client_ts,
      flags: snapshot.flags ?? [],
      expiresAt: snapshot.expires_at,
    })),
    snapshotCount: Number(read.row.snapshotCount ?? 0),
    proctoring: {
      active: read.resolved.active,
      identityCheck: read.resolved.identityCheck,
      liveSnapshots: read.resolved.liveSnapshots,
      snapshotIntervalSec: read.resolved.snapshotIntervalSec,
      retentionDays: read.resolved.retentionDays,
    },
  };

  return { view };
}

function mapIdentity(
  attemptId: string,
  identity: NonNullable<CapturesRpc['identity']>,
): AttemptIdentityView {
  /**
   * The two identity photographs are reported as capture VIEWS keyed by their
   * asset id, with no storage key and no URL. The panel fetches
   * `/attempts/:id/captures/:captureId`, which re-authorises per request — so a
   * screenshot of the page, or its HTML in somebody's cache, carries no way back
   * to the bytes.
   */
  const stub = (assetId: string | null | undefined, kind: ProctorCaptureKind) =>
    assetId
      ? {
          id: assetId,
          kind,
          mime: 'image/jpeg',
          bytes: 0,
          capturedAt: identity.capturedAt ?? '',
          clientTs: null,
          flags: [],
          expiresAt: identity.expiresAt ?? null,
        }
      : null;

  return {
    attemptId,
    consent: identity.consent ?? null,
    consentAt: identity.consentAt ?? null,
    idCard: stub(identity.idCardAssetId, 'id_card'),
    face: stub(identity.faceAssetId, 'face'),
    capturedAt: identity.capturedAt ?? null,
    verdict:
      identity.verdict === 'verified' || identity.verdict === 'rejected'
        ? identity.verdict
        : 'pending',
    verifiedBy: identity.verifiedBy ?? null,
    verifiedAt: identity.verifiedAt ?? null,
    verifyNote: identity.verifyNote ?? null,
    bypassedAt: identity.bypassedAt ?? null,
    bypassReason: identity.bypassReason ?? null,
    purgedAt: identity.purgedAt ?? null,
  };
}

/* ---------------------------------------------------------------------------
 * Consent
 * ------------------------------------------------------------------------- */

/**
 * Records the candidate's answer to the consent question.
 *
 * The ALTERNATIVE is read from the exam's own frozen settings and passed to the
 * RPC, which snapshots it on a decline. The browser does not send it: what was
 * offered must be what the exam version says, not what a client claims it said.
 */
export async function recordConsent(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ consent: ConsentDecision; view: ProctoringStateView } | Fail> {
  const parsed = IdentityConsentInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const before = await loadProctoringState(supabase, attemptId);
  if ('error' in before) return before;

  const { error } = await supabase.rpc('record_identity_consent', {
    p_attempt_id: attemptId,
    p_decision: parsed.data.decision,
    p_alternative: before.resolved.declineAlternative,
  });

  if (error) return mapRpcError(error);

  const after = await loadProctoringState(supabase, attemptId);
  if ('error' in after) return after;

  return { consent: parsed.data.decision, view: after.view };
}

/* ---------------------------------------------------------------------------
 * Captures
 * ------------------------------------------------------------------------- */

/**
 * Stores one identity photograph.
 *
 * The engine is asked FIRST whether this kind is acceptable for this attempt —
 * which includes the consent check — so a declined candidate is refused before a
 * byte reaches the bucket rather than after. The database refuses it again; this
 * layer exists so the refusal has a sentence in it.
 */
export async function uploadIdentityCapture(
  supabase: Client,
  params: { attemptId: string; kind: 'id_card' | 'face'; file: CaptureUpload },
): Promise<{ captureId: string; replaced: boolean; view: ProctoringStateView } | Fail> {
  const before = await loadProctoringState(supabase, params.attemptId);
  if ('error' in before) return before;

  const accepted = captureAccepted(before.resolved, params.kind, {
    consent: before.view.consent,
  });
  if (!accepted.accepted) return { error: accepted.message, status: 403 };

  const inspected = inspectCapture(params.file);
  if ('error' in inspected) return { error: inspected.error, status: 400 };

  const stored = await putCaptureBytes(params.attemptId, params.kind, params.file, inspected.mime);
  if ('error' in stored) return stored;

  const { data, error } = await supabase.rpc('attach_identity_capture', {
    p_attempt_id: params.attemptId,
    p_kind: params.kind,
    p_storage_key: stored.storageKey,
    p_mime: inspected.mime,
    p_bytes: params.file.bytes.byteLength,
    p_sha256: inspected.sha256,
    p_alt_text: PROCTOR_ALT_TEXT[params.kind],
  });

  if (error) {
    await removeCaptureBytes(stored.storageKey);
    return mapRpcError(error);
  }

  const after = await loadProctoringState(supabase, params.attemptId);
  if ('error' in after) return after;

  const result = (data ?? {}) as { captureId?: string; replaced?: boolean };
  return {
    captureId: result.captureId ?? '',
    replaced: result.replaced ?? false,
    view: after.view,
  };
}

/**
 * Stores one periodic still.
 *
 * The engine supplies the two policy numbers the database applies — the minimum
 * gap and the cap — exactly as Pass 3 hands `start_attempt` an allowance rather
 * than a deadline. A client that asks too early is refused in SQL, atomically,
 * which is the only place two simultaneous tabs can be refused at all.
 *
 * The cap is derived from the paper's own length, so it cannot drift from the
 * interval, and it is what makes the consent screen's "at most N images" true.
 */
export async function uploadProctorSnapshot(
  supabase: Client,
  params: {
    attemptId: string;
    file: CaptureUpload;
    clientTs?: string | undefined;
  },
): Promise<{ captureId: string; sequence: number; remaining: number } | Fail> {
  const before = await loadProctoringState(supabase, params.attemptId);
  if ('error' in before) return before;

  const accepted = captureAccepted(before.resolved, 'proctor_snapshot', {
    consent: before.view.consent,
  });
  if (!accepted.accepted) return { error: accepted.message, status: 403 };

  const inspected = inspectCapture(params.file);
  if ('error' in inspected) return { error: inspected.error, status: 400 };

  // The attempt's own duration decides how many stills there may ever be.
  const { data: attempt } = await supabase
    .from('attempts')
    .select('duration_sec, time_multiplier')
    .eq('id', params.attemptId)
    .maybeSingle();

  const durationSec = Math.ceil(
    (attempt?.duration_sec ?? 0) * Number(attempt?.time_multiplier ?? 1),
  );
  const interval = before.resolved.snapshotIntervalSec;
  if (interval === null) return { error: 'This exam does not take snapshots', status: 403 };

  const stored = await putCaptureBytes(
    params.attemptId,
    'proctor_snapshot',
    params.file,
    inspected.mime,
  );
  if ('error' in stored) return stored;

  const { data, error } = await supabase.rpc('record_proctor_snapshot', {
    p_attempt_id: params.attemptId,
    p_storage_key: stored.storageKey,
    p_mime: inspected.mime,
    p_bytes: params.file.bytes.byteLength,
    p_sha256: inspected.sha256,
    p_alt_text: PROCTOR_ALT_TEXT.proctor_snapshot,
    p_min_gap_sec: snapshotMinGapSec(interval),
    p_cap: snapshotCapFor(durationSec, interval),
    ...(params.clientTs ? { p_client_ts: params.clientTs } : {}),
  });

  if (error) {
    await removeCaptureBytes(stored.storageKey);
    return mapRpcError(error);
  }

  const result = (data ?? {}) as { captureId?: string; sequence?: number; remaining?: number };
  return {
    captureId: result.captureId ?? '',
    sequence: result.sequence ?? 0,
    remaining: result.remaining ?? 0,
  };
}

/**
 * The storage key names the ATTEMPT, the kind and a random id — never the
 * candidate, and never the bytes.
 *
 * Not content-addressed, unlike Pass 7's question media and for the Pass 8
 * reason: two candidates whose webcams produce identical frames (a covered lens,
 * a dark room) would collide, and one could then discover that another had
 * uploaded identical bytes. A signed URL therefore discloses an attempt id and a
 * kind, both of which the holder already knew.
 */
async function putCaptureBytes(
  attemptId: string,
  kind: ProctorCaptureKind,
  file: CaptureUpload,
  mime: string,
): Promise<{ storageKey: string } | Fail> {
  const storageKey = `${attemptId}/${kind}-${randomBytes(12).toString('hex')}`;
  const service = createServiceRoleClient(PROCTOR_SERVICE_REASON);

  const uploaded = await service.storage
    .from(PROCTOR_BUCKET)
    .upload(storageKey, file.bytes, { contentType: mime, upsert: false });

  if (uploaded.error) {
    return { error: `That image could not be stored: ${uploaded.error.message}`, status: 502 };
  }

  return { storageKey };
}

/** An object whose row was refused must not be left behind. */
async function removeCaptureBytes(storageKey: string): Promise<void> {
  const service = createServiceRoleClient(PROCTOR_SERVICE_REASON);
  await service.storage.from(PROCTOR_BUCKET).remove([storageKey]);
}

/**
 * A short-lived signed URL for one capture.
 *
 * `capture_storage_key()` is the authority: the candidate it is a photograph of,
 * or staff who may watch that sitting. Five minutes, because these are faces —
 * a URL that outlives the page it was rendered for is a URL that can be
 * forwarded.
 */
export async function signCapture(
  supabase: Client,
  captureId: string,
): Promise<{ url: string; mime: string; altText: string } | Fail> {
  const { data, error } = await supabase.rpc('capture_storage_key', {
    p_capture_id: captureId,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as {
    storageKey?: string;
    bucket?: string;
    mime?: string;
    altText?: string;
  };
  if (!row.storageKey || !row.bucket) return { error: 'Capture not found', status: 404 };

  const service = createServiceRoleClient(PROCTOR_SERVICE_REASON);
  const signed = await service.storage
    .from(row.bucket)
    .createSignedUrl(row.storageKey, PROCTOR_SIGNED_URL_TTL_SEC);

  if (signed.error || !signed.data?.signedUrl) {
    return {
      error: `That image could not be served: ${signed.error?.message ?? 'unknown'}`,
      status: 502,
    };
  }

  return {
    url: signed.data.signedUrl,
    mime: row.mime ?? 'image/jpeg',
    altText: row.altText ?? '',
  };
}

/* ---------------------------------------------------------------------------
 * The invigilator's actions
 * ------------------------------------------------------------------------- */

export async function verifyIdentity(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ verdict: 'verified' | 'rejected'; verifiedAt: string } | Fail> {
  const parsed = VerifyIdentityInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const { data, error } = await supabase.rpc('verify_attempt_identity', {
    p_attempt_id: attemptId,
    p_verdict: parsed.data.verdict,
    p_note: parsed.data.note,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { verifiedAt?: string };
  return { verdict: parsed.data.verdict, verifiedAt: row.verifiedAt ?? new Date().toISOString() };
}

export async function bypassIdentityCheck(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ bypassedAt: string } | Fail> {
  const parsed = BypassIdentityInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const { data, error } = await supabase.rpc('bypass_identity_check', {
    p_attempt_id: attemptId,
    p_reason: parsed.data.reason,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { bypassedAt?: string };
  return { bypassedAt: row.bypassedAt ?? new Date().toISOString() };
}

/* ---------------------------------------------------------------------------
 * Retention and erasure
 * ------------------------------------------------------------------------- */

/**
 * Destroys every capture for one attempt — the erasure path (§15.1, DPDP 2023).
 *
 * The ROWS go here; the BYTES are destroyed by the worker draining the tombstone
 * queue, which is also what makes a cascade-deleted attempt's photographs go
 * away. The two halves are deliberately separate: Postgres cannot reach Storage,
 * and a purge that depended on an HTTP call succeeding would be a purge that
 * sometimes silently did not happen.
 */
export async function purgeAttemptCaptures(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ destroyed: number } | Fail> {
  const parsed = PurgeCapturesInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const { data, error } = await supabase.rpc('purge_attempt_captures', {
    p_attempt_id: attemptId,
    p_reason: parsed.data.reason,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { destroyed?: number };

  /**
   * Drain immediately, so a deliberate erasure is finished when the request
   * returns rather than within a sweep.
   *
   * Fail-soft: the queue row survives a failure and the worker's sweeper picks
   * it up, so the bytes are destroyed either way. What this buys is that
   * somebody who asked for their photographs to be deleted and then asked
   * whether it had happened gets the honest answer "yes".
   */
  const drained = await destroyQueuedObjects(50).catch(() => ({ destroyed: 0, failed: 1 }));

  /**
   * If the Storage deletions did not all succeed, hand the rest to the worker.
   *
   * The ROWS are already gone — the erasure has legally happened and the images
   * are unreachable — and the tombstones survive, so the retention sweeper would
   * get to them anyway. Queueing just makes "anyway" mean seconds rather than
   * the next tick. Fail-soft: an unreachable Redis changes nothing about the
   * outcome, only its latency.
   */
  if (drained.failed > 0) {
    const queued = await enqueueCapturePurge(attemptId, parsed.data.reason);
    if (!queued.enqueued) {
      console.warn('[proctoring] capture purge not queued; the sweeper will finish it', queued.reason);
    }
  }

  return { destroyed: row.destroyed ?? 0 };
}

/**
 * The retention sweeper: destroys captures past their own window.
 *
 * Runs as the SYSTEM — `purge_expired_captures()` is granted to `service_role`
 * only and guarded by `app.is_system_caller()`, so retention cannot be triggered
 * (or suppressed) with anybody's session credentials.
 */
export async function sweepExpiredCaptures(
  service: Client,
  limit = 200,
): Promise<{ destroyed: number; attempts: number } | Fail> {
  const { data, error } = await service.rpc('purge_expired_captures', {
    p_limit: limit,
    p_default_retention_days: DEFAULT_PROCTORING_SETTINGS.retention_days,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { destroyed?: number; attempts?: number };
  return { destroyed: row.destroyed ?? 0, attempts: row.attempts ?? 0 };
}

/**
 * Destroys the objects behind the tombstone queue.
 *
 * The second half of every erasure, and the ONLY path that can clean up after a
 * cascade: when Pass 4's deletion path removes an attempt, nothing in
 * application code runs — a trigger records the storage keys and this drains
 * them. Without it an erased or deleted attempt would leave a candidate's
 * photograph in the bucket indefinitely, which is the exact failure §15.1 and
 * the DPDP Act are about.
 *
 * A failed removal is recorded and RETRIED rather than marked done: a bucket
 * that is briefly unreachable must not quietly become a bucket of kept faces.
 */
export async function destroyQueuedObjects(
  limit = 200,
  client?: Client,
): Promise<{ destroyed: number; failed: number }> {
  const service = client ?? createServiceRoleClient(PROCTOR_SERVICE_REASON);

  const { data, error } = await service.rpc('claim_storage_purge', { p_limit: limit });
  if (error || !data || data.length === 0) return { destroyed: 0, failed: 0 };

  const rows = data as Array<{ id: number; bucket: string; storage_key: string; kind: string }>;

  // Grouped by bucket: Storage removes in batches, and a capture purge is
  // overwhelmingly one bucket anyway.
  const byBucket = new Map<string, Array<{ id: number; key: string }>>();
  for (const row of rows) {
    const bucket = byBucket.get(row.bucket) ?? [];
    bucket.push({ id: Number(row.id), key: row.storage_key });
    byBucket.set(row.bucket, bucket);
  }

  let destroyed = 0;
  let failed = 0;

  for (const [bucket, entries] of byBucket) {
    const removed = await service.storage.from(bucket).remove(entries.map((e) => e.key));

    if (removed.error) {
      failed += entries.length;
      await service.rpc('complete_storage_purge', {
        p_ids: entries.map((e) => e.id),
        p_error: removed.error.message.slice(0, 500),
      });
      continue;
    }

    destroyed += entries.length;
    await service.rpc('complete_storage_purge', { p_ids: entries.map((e) => e.id) });
  }

  return { destroyed, failed };
}
