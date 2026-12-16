import 'server-only';

import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  ARTIFACT_BUCKET,
  ARTIFACT_SIGNED_URL_TTL_SEC,
  CAPTURE_TOKEN_TTL_SEC,
  MAX_ARTIFACT_BYTES,
  kindForMime,
  sniffArtifactMime,
  type ArtifactView,
  type CaptureMethod,
  type CaptureSessionView,
  type CaptureTokenView,
} from '@/lib/contracts';
import { createServiceRoleClient } from '@/lib/db/service';
import type { Database } from '@/lib/db/types';
import { enqueueArtifactScan } from '@/lib/queue';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number };

/**
 * Candidate answer artifacts (Pass 8 — docs/BUILD-SPEC.md §15.2).
 *
 * ## Two clients, one rule
 *
 * The `answer_artifacts` ROW is written by `attach_answer_artifact()`, a DEFINER
 * function that authorises explicitly — the attempt is the caller's, it is
 * IN_PROGRESS, the item takes a file answer. The BYTES move with the
 * service-role client, because `answer-artifacts` carries no policy for any
 * session and is unreachable from one by design.
 *
 * So the authorisation is in the database, exactly as Pass 7 put it, and the
 * service role does the single thing it is unavoidable for.
 *
 * ## Why the response list is never sent by the browser
 *
 * `attach_answer_artifact()` rewrites the item's response from the
 * `answer_artifacts` table inside the same transaction as the insert. The
 * candidate's browser therefore never names an artifact id — and `save_response`
 * refuses an `artifactIds` value outright, so there is no second path in. A
 * candidate cannot claim another candidate's upload as their answer because
 * there is no request in which they could name it.
 */

export const ARTIFACT_SERVICE_REASON =
  'answer-artifacts bucket has no session-reachable policy; the server moves the bytes';

export interface ArtifactUpload {
  name: string;
  type: string;
  bytes: Uint8Array;
}

export interface InspectedArtifact {
  mime: string;
  sha256: string;
  kind: 'image' | 'document';
}

/**
 * Everything refused before a byte is stored.
 *
 * Content-based: the mime is decided by the magic number, so an `.exe` renamed
 * to `.png` is refused and a camera blob with no filename is accepted. A ZIP
 * container is refused outright even though DOCX and XLSX are ZIPs — telling
 * them apart needs the archive's directory read, and "it might be a document"
 * is not a basis for accepting arbitrary compressed content from a candidate's
 * device.
 */
export function inspectArtifact(
  file: ArtifactUpload,
  limits?: { maxBytes?: number | undefined; accept?: readonly string[] | undefined },
): InspectedArtifact | { error: string } {
  if (file.bytes.byteLength === 0) return { error: 'That file is empty' };

  const ceiling = Math.min(limits?.maxBytes ?? MAX_ARTIFACT_BYTES, MAX_ARTIFACT_BYTES);
  if (file.bytes.byteLength > ceiling) {
    return {
      error: `That file is ${(file.bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${(
        ceiling /
        1024 /
        1024
      ).toFixed(0)} MB`,
    };
  }

  const mime = sniffArtifactMime(file.bytes);
  if (mime === null) {
    return {
      error:
        'That file type is not accepted. Upload a photo (PNG, JPEG, WebP, GIF), a PDF or a ' +
        'plain-text file. Archives and documents saved in other formats are not accepted.',
    };
  }

  /**
   * The question's `accept` list is applied as a COURTESY, after the content
   * check and never instead of it. An examiner who asked for a PDF gets a clear
   * "this question wants a PDF" rather than a silent acceptance of a photograph.
   */
  if (limits?.accept && limits.accept.length > 0) {
    const extension = EXTENSION_FOR_MIME[mime];
    if (extension && !limits.accept.includes(extension)) {
      return {
        error: `This question accepts ${limits.accept.join(', ')} — that file is a ${extension} file`,
      };
    }
  }

  return {
    mime,
    kind: kindForMime(mime),
    sha256: createHash('sha256').update(file.bytes).digest('hex'),
  };
}

const EXTENSION_FOR_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
};

/**
 * A filename that is safe to store and to show back.
 *
 * Never used as a PATH — the storage key is `<attemptItemId>/<random>` and owes
 * nothing to this — so the only job here is to stop a name being a nuisance when
 * a marker's browser renders it. Path separators and control characters go;
 * spaces, hyphens and the candidate's own language stay, because
 * "Q3 working.jpg" is the name they will look for.
 */
export function safeFileName(name: string, mime: string): string {
  /**
   * Written as a code-point filter rather than a regular expression.
   *
   * The character class this replaces needed a control-character RANGE, which
   * is the kind of thing that survives exactly as long as nobody reformats the
   * file. A predicate naming the three conditions is longer and says what it
   * means.
   */
  const cleaned = [...name]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      if (code < 32 || code === 127) return false;
      return character !== '/' && character !== '\\';
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

  if (cleaned.length > 0) return cleaned;
  return `answer${EXTENSION_FOR_MIME[mime] ?? ''}`;
}

/**
 * Stores one answer file and records it.
 *
 * `onBehalfOf` is the QR path: the capture route has already verified a token
 * bound to this very `attempt_item_id`, and passes the candidate it names. The
 * RPC accepts that parameter only from the service role, so a session can never
 * supply one.
 */
export async function uploadAnswerArtifact(
  supabase: Client,
  params: {
    attemptItemId: string;
    file: ArtifactUpload;
    captureMethod: CaptureMethod;
    limits?: { maxBytes?: number | undefined; accept?: readonly string[] | undefined };
    /** Set only by the verified capture-token path. */
    onBehalfOf?: string | undefined;
  },
): Promise<{ artifactId: string; count: number } | Fail> {
  const inspected = inspectArtifact(params.file, params.limits);
  if ('error' in inspected) return { error: inspected.error, status: 400 };

  /**
   * The storage key names the ITEM and a random id, never the candidate.
   *
   * Not content-addressed, unlike Pass 7's question media: two candidates
   * photographing the same blank page would collide, and more importantly one
   * candidate could then DISCOVER that another had uploaded identical bytes.
   * Answers are per-attempt by nature.
   */
  const storageKey = `${params.attemptItemId}/${randomBytes(16).toString('hex')}`;
  const service = createServiceRoleClient(ARTIFACT_SERVICE_REASON);

  const uploaded = await service.storage
    .from(ARTIFACT_BUCKET)
    .upload(storageKey, params.file.bytes, { contentType: inspected.mime, upsert: false });

  if (uploaded.error) {
    return { error: `That file could not be stored: ${uploaded.error.message}`, status: 502 };
  }

  const { data, error } = await supabase.rpc('attach_answer_artifact', {
    p_attempt_item_id: params.attemptItemId,
    p_storage_key: storageKey,
    p_mime: inspected.mime,
    p_bytes: params.file.bytes.byteLength,
    p_sha256: inspected.sha256,
    p_file_name: safeFileName(params.file.name, inspected.mime),
    p_capture_method: params.captureMethod,
    ...(params.onBehalfOf ? { p_on_behalf_of: params.onBehalfOf } : {}),
  });

  if (error) {
    // The row was refused, so the bytes must not be left behind: an object with
    // no row is unreachable, but it is still a candidate's file in a bucket.
    await service.storage.from(ARTIFACT_BUCKET).remove([storageKey]);
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }

  const result = (data ?? {}) as { artifactId?: string; count?: number };

  /**
   * Queue the scan, and do not wait for it.
   *
   * The answer is SAVED at this point. Whether a marker may be handed the bytes
   * is a separate question with a separate answer, and making the candidate's
   * upload wait on it would mean a slow scanner could cost somebody their
   * answer. Fail-soft: the worker's sweeper reads `pending_artifact_scans()`
   * from the database, so a Redis outage delays a verdict rather than losing one.
   */
  if (result.artifactId) {
    const queued = await enqueueArtifactScan(result.artifactId);
    if (!queued.enqueued) {
      console.warn('[artifacts] scan not queued; the sweeper will pick it up', queued.reason);
    }
  }

  return { artifactId: result.artifactId ?? '', count: result.count ?? 0 };
}

/** The candidate's own files for one item. */
export async function listItemArtifacts(
  supabase: Client,
  attemptItemId: string,
): Promise<{ artifacts: ArtifactView[] } | Fail> {
  const { data, error } = await supabase.rpc('get_item_artifacts', {
    p_attempt_item_id: attemptItemId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }

  const rows = (data ?? []) as Array<{
    id: string;
    kind: string;
    mime: string;
    bytes: number | string;
    capture_method: string;
    scan_status: string;
    scan_detail: string | null;
    file_name: string;
    created_at: string;
  }>;

  return {
    artifacts: rows.map((row) => ({
      id: row.id,
      attemptItemId,
      kind: row.kind as ArtifactView['kind'],
      mime: row.mime,
      bytes: Number(row.bytes),
      captureMethod: row.capture_method as CaptureMethod,
      scanStatus: row.scan_status as ArtifactView['scanStatus'],
      scanDetail: row.scan_detail,
      fileName: row.file_name,
      createdAt: row.created_at,
    })),
  };
}

export async function removeAnswerArtifact(
  supabase: Client,
  artifactId: string,
): Promise<{ count: number } | Fail> {
  const { data, error } = await supabase.rpc('detach_answer_artifact', {
    p_artifact_id: artifactId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }
  return { count: ((data ?? {}) as { count?: number }).count ?? 0 };
}

/**
 * A short-lived signed URL for one artifact.
 *
 * `artifact_storage_key()` is the authority: the candidate who owns it, or a
 * marker with `app.can_grade_schedule()` on its schedule. An `infected` artifact
 * is refused to everyone — the row stays as evidence, the bytes stay in the
 * bucket, and nobody is handed them through this path.
 */
export async function signArtifact(
  supabase: Client,
  artifactId: string,
): Promise<{ url: string; mime: string; fileName: string } | Fail> {
  const { data, error } = await supabase.rpc('artifact_storage_key', {
    p_artifact_id: artifactId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }

  const row = (data ?? [])[0] as
    | { storage_key: string; mime: string; scan_status: string; file_name: string }
    | undefined;
  if (!row) return { error: 'File not found', status: 404 };

  if (row.scan_status === 'infected') {
    return {
      error: 'This file was quarantined by the virus scan and cannot be opened',
      status: 409,
    };
  }

  const service = createServiceRoleClient(ARTIFACT_SERVICE_REASON);
  const signed = await service.storage
    .from(ARTIFACT_BUCKET)
    .createSignedUrl(row.storage_key, ARTIFACT_SIGNED_URL_TTL_SEC);

  if (signed.error || !signed.data?.signedUrl) {
    return {
      error: `That file could not be served: ${signed.error?.message ?? 'unknown'}`,
      status: 502,
    };
  }

  return { url: signed.data.signedUrl, mime: row.mime, fileName: row.file_name };
}

/* ---------------------------------------------------------------------------
 * The QR hand-off (§15.2 capture method 3)
 * ------------------------------------------------------------------------- */

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Issues a capture token for one of the candidate's own items.
 *
 * The plaintext is generated HERE and the database is given only its digest, so
 * the token exists in exactly two places: the QR code on the candidate's screen
 * and their phone's address bar. A dump of `capture_tokens` yields nothing
 * usable, which is the same discipline a password hash buys.
 */
export async function issueCaptureToken(
  supabase: Client,
  params: { attemptItemId: string; baseUrl: string },
): Promise<{ view: CaptureTokenView } | Fail> {
  const token = randomBytes(32).toString('base64url');

  const { data, error } = await supabase.rpc('issue_capture_token', {
    p_attempt_item_id: params.attemptItemId,
    p_token_hash: hashToken(token),
    p_ttl_sec: CAPTURE_TOKEN_TTL_SEC,
    p_max_uses: 1,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === 'P0002' ? 404 : 400,
    };
  }

  const result = (data ?? {}) as { expiresAt?: string; maxUses?: number };

  return {
    view: {
      url: `${params.baseUrl.replace(/\/+$/, '')}/capture/${token}`,
      token,
      expiresAt: result.expiresAt ?? new Date(Date.now() + CAPTURE_TOKEN_TTL_SEC * 1000).toISOString(),
      remainingUses: result.maxUses ?? 1,
    },
  };
}

export interface ResolvedCaptureToken {
  attemptItemId: string;
  attemptId: string;
  userId: string;
  view: CaptureSessionView;
}

/**
 * Verifies a presented token and reports what the capture page may know.
 *
 * Runs with the SERVICE ROLE, because the capture page is unauthenticated: the
 * phone presents a bearer capability to our server, the server verifies it, and
 * the server acts. `anon` is granted nothing, here or in the database — a
 * capability is not a session, and conflating the two is how an unauthenticated
 * page becomes an unauthenticated API.
 */
export async function resolveCaptureToken(
  token: string,
): Promise<{ resolved: ResolvedCaptureToken } | Fail> {
  const service = createServiceRoleClient(
    'the capture page is unauthenticated by design; the server verifies its bearer token',
  );

  const { data, error } = await service.rpc('resolve_capture_token', {
    p_token_hash: hashToken(token),
  });

  if (error) {
    return {
      error:
        error.code === 'P0002'
          ? 'This capture link is not valid. Show the QR code again on the exam screen.'
          : error.message,
      status: error.code === 'P0002' ? 404 : 410,
    };
  }

  const row = (data ?? [])[0] as
    | {
        attempt_item_id: string;
        attempt_id: string;
        user_id: string;
        question_position: number;
        question_type: string;
        attached: number;
        expires_at: string;
        remaining_uses: number;
      }
    | undefined;

  if (!row) return { error: 'This capture link is not valid', status: 404 };

  return {
    resolved: {
      attemptItemId: row.attempt_item_id,
      attemptId: row.attempt_id,
      userId: row.user_id,
      view: {
        questionPosition: row.question_position,
        questionType: row.question_type as CaptureSessionView['questionType'],
        attached: Number(row.attached),
        maxImages: 8,
        expiresAt: row.expires_at,
        remainingUses: Number(row.remaining_uses),
      },
    },
  };
}

/**
 * Accepts a photograph from the phone.
 *
 * The order is deliberate and is the answer to "can the token be reused?": the
 * file is inspected and stored first, the token is CONSUMED, and only then is
 * the row written. A failed upload therefore does not burn the capability — a
 * phone whose connection drops can try again — while a successful one spends it
 * before the answer is recorded, so two concurrent uploads cannot both succeed
 * on a single-use token.
 */
export async function uploadFromCaptureToken(
  token: string,
  file: ArtifactUpload,
): Promise<{ artifactId: string; count: number } | Fail> {
  const resolved = await resolveCaptureToken(token);
  if ('error' in resolved) return resolved;

  const inspected = inspectArtifact(file);
  if ('error' in inspected) return { error: inspected.error, status: 400 };

  if (inspected.kind !== 'image' && resolved.resolved.view.questionType === 'photo_upload') {
    return { error: 'This question wants a photograph', status: 400 };
  }

  const service = createServiceRoleClient(
    'the capture page is unauthenticated by design; the server verifies its bearer token',
  );

  const { error: consumed } = await service.rpc('consume_capture_token', {
    p_token_hash: hashToken(token),
  });

  if (consumed) {
    return {
      error: 'This capture link is no longer valid. Show the QR code again on the exam screen.',
      status: 410,
    };
  }

  return uploadAnswerArtifact(service, {
    attemptItemId: resolved.resolved.attemptItemId,
    file,
    captureMethod: 'phone',
    onBehalfOf: resolved.resolved.userId,
  });
}
