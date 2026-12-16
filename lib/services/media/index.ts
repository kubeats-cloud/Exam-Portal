import 'server-only';

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  MAX_MEDIA_BYTES,
  MEDIA_BUCKET,
  MEDIA_SIGNED_URL_TTL_SEC,
  sniffImageMime,
  type MediaAssetView,
} from '@/lib/contracts';
import { createServiceRoleClient } from '@/lib/db/service';
import type { Database } from '@/lib/db/types';
import { recordAuditEvent } from '../audit';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number };

/**
 * Question images (Pass 7).
 *
 * ## The division of labour between the two clients
 *
 * The `media_assets` ROW is written and read with the CALLER's client, so the
 * 0010 policies decide who may add an image and who may see one. The BYTES move
 * with the service-role client, because the `question-media` bucket carries no
 * policy for `authenticated` at all — a session cannot reach it, by design, and
 * the server is the only thing that can.
 *
 * That split is the whole security story: authorisation is RLS, as everywhere
 * else in this system, and the service-role client is used for exactly one thing
 * it is unavoidable for.
 *
 * ## Content addressing
 *
 * The storage key is `<orgId>/<sha256>`, so the same picture uploaded twice
 * occupies one object and one row (`unique (org_id, sha256)` in 0002). A
 * consequence worth stating: **alt text is per-image, not per-use.** Uploading
 * bytes the org already holds returns the existing asset with its existing
 * description rather than creating a second row — same picture, same
 * description, which is what content addressing means. Correcting a description
 * is `updateMediaAltText`, and it applies wherever that image is used from then
 * on; a FROZEN question keeps the description its payload snapshotted, because
 * `question_versions` is immutable and a reviewer approved those words.
 *
 * Note also that the storage key names an org and a hash — no bank, no question,
 * no exam. A signed URL therefore discloses nothing about where the picture is
 * used, which is the Pass 7 requirement that an image reference must never
 * expose the bank or the key.
 */

export const MEDIA_SERVICE_REASON =
  'question-media bucket has no session-reachable policy; the server moves the bytes';

export interface MediaUpload {
  name: string;
  type: string;
  bytes: Uint8Array;
}

/** Everything refused before a byte is stored. Shape errors, not policy. */
export function validateMediaUpload(
  file: MediaUpload,
): { mime: string; sha256: string } | { error: string } {
  if (file.bytes.byteLength === 0) return { error: 'The uploaded image is empty' };

  if (file.bytes.byteLength > MAX_MEDIA_BYTES) {
    return {
      error: `The image is ${(file.bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${
        MAX_MEDIA_BYTES / 1024 / 1024
      } MB`,
    };
  }

  /**
   * The mime is decided by the BYTES, never by `file.type`.
   *
   * The browser's content type is whatever the client chose to send, and
   * Storage will serve an object back with the type we recorded. Trusting the
   * claim is how a bucket of images becomes a bucket of arbitrary content
   * served same-site to an authenticated candidate.
   */
  const mime = sniffImageMime(file.bytes);
  if (mime === null) {
    return {
      error:
        'That file is not a PNG, JPEG, WebP or GIF image. ' +
        '(SVG is not accepted: it can carry scripts.)',
    };
  }

  return { mime, sha256: createHash('sha256').update(file.bytes).digest('hex') };
}

/**
 * Stores an image and records it, or returns the one the org already has.
 *
 * `bankId` is checked but not stored: assets belong to the ORG and are shared
 * across its banks, and what the check establishes is that this caller has
 * somewhere to author the question the picture is for. A reviewer, who can read
 * a bank but never write to it, is refused here — offering an upload that could
 * never be attached to anything would be a worse experience than the refusal.
 */
export async function uploadMediaAsset(
  supabase: Client,
  params: { bankId: string; altText: string; file: MediaUpload },
): Promise<{ asset: MediaAssetView } | Fail> {
  const checked = validateMediaUpload(params.file);
  if ('error' in checked) return { error: checked.error, status: 400 };

  // RLS hides a bank the caller may not WRITE to (can_access_bank), so a missing
  // row is also a refusal. `status` keeps an archived bank out.
  const { data: bank, error: bankError } = await supabase
    .from('question_banks')
    .select('id, org_id, status')
    .eq('id', params.bankId)
    .maybeSingle();

  if (bankError) return { error: bankError.message, status: 400 };
  if (!bank) return { error: 'Question bank not found', status: 404 };
  if (bank.status !== 'active') return { error: 'This question bank is archived', status: 409 };

  const existing = await supabase
    .from('media_assets')
    .select('id, mime, bytes, alt_text, created_at')
    .eq('org_id', bank.org_id)
    .eq('sha256', checked.sha256)
    .maybeSingle();

  if (existing.data) {
    return {
      asset: {
        id: existing.data.id,
        mime: existing.data.mime as MediaAssetView['mime'],
        bytes: existing.data.bytes === null ? null : Number(existing.data.bytes),
        altText: existing.data.alt_text,
        createdAt: existing.data.created_at,
        deduplicated: true,
      },
    };
  }

  const storageKey = `${bank.org_id}/${checked.sha256}`;
  const service = createServiceRoleClient(MEDIA_SERVICE_REASON);

  const uploaded = await service.storage.from(MEDIA_BUCKET).upload(storageKey, params.file.bytes, {
    contentType: checked.mime,
    // Content-addressed: the same key always holds the same bytes, so an upsert
    // is a retry rather than an overwrite of something different.
    upsert: true,
  });

  if (uploaded.error) {
    return { error: `The image could not be stored: ${uploaded.error.message}`, status: 502 };
  }

  // Written as the CALLER: the insert policy (org + authoring role) is what
  // authorises it, not this function.
  const { data: asset, error: insertError } = await supabase
    .from('media_assets')
    .insert({
      org_id: bank.org_id,
      storage_key: storageKey,
      mime: checked.mime,
      bytes: params.file.bytes.byteLength,
      sha256: checked.sha256,
      alt_text: params.altText,
    })
    .select('id, mime, bytes, alt_text, created_at')
    .single();

  if (insertError) {
    /**
     * The row was refused, so the object must not be left behind.
     *
     * Bytes with no row are unreachable — nothing can authorise a fetch for an
     * asset id that does not exist — but they are still an unreleased exam
     * figure sitting in a bucket, and a failed upload should not leave one.
     */
    await service.storage.from(MEDIA_BUCKET).remove([storageKey]);

    // 23505 = the unique (org_id, sha256): another upload of the same bytes
    // landed between the lookup above and this insert. Return theirs.
    if (insertError.code === '23505') {
      const { data: raced } = await supabase
        .from('media_assets')
        .select('id, mime, bytes, alt_text, created_at')
        .eq('org_id', bank.org_id)
        .eq('sha256', checked.sha256)
        .maybeSingle();

      if (raced) {
        return {
          asset: {
            id: raced.id,
            mime: raced.mime as MediaAssetView['mime'],
            bytes: raced.bytes === null ? null : Number(raced.bytes),
            altText: raced.alt_text,
            createdAt: raced.created_at,
            deduplicated: true,
          },
        };
      }
    }

    return {
      error: `The image was not accepted: ${insertError.message}`,
      status: insertError.code === '42501' ? 403 : 400,
    };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'media.upload',
    entity: 'media_asset',
    entityId: asset.id,
    after: {
      bankId: params.bankId,
      mime: checked.mime,
      bytes: params.file.bytes.byteLength,
      sha256: checked.sha256,
      fileName: params.file.name,
    },
  });
  if ('error' in audit) console.error('[audit] media.upload failed', audit.error);

  return {
    asset: {
      id: asset.id,
      mime: asset.mime as MediaAssetView['mime'],
      bytes: asset.bytes === null ? null : Number(asset.bytes),
      altText: asset.alt_text,
      createdAt: asset.created_at,
      deduplicated: false,
    },
  };
}

/** The org's image library, for the authoring form's picker. */
export async function listMediaAssets(
  supabase: Client,
  limit = 60,
): Promise<{ assets: MediaAssetView[] } | Fail> {
  const { data, error } = await supabase
    .from('media_assets')
    .select('id, mime, bytes, alt_text, created_at')
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) return { error: error.message, status: 400 };

  return {
    assets: (data ?? []).map((row) => ({
      id: row.id,
      mime: row.mime as MediaAssetView['mime'],
      bytes: row.bytes === null ? null : Number(row.bytes),
      altText: row.alt_text,
      createdAt: row.created_at,
      deduplicated: false,
    })),
  };
}

/** Corrects a description. The bytes an id points at can never change (0010 §2). */
export async function updateMediaAltText(
  supabase: Client,
  assetId: string,
  altText: string,
): Promise<{ asset: MediaAssetView } | Fail> {
  const { data, error } = await supabase
    .from('media_assets')
    .update({ alt_text: altText })
    .eq('id', assetId)
    .select('id, mime, bytes, alt_text, created_at')
    .maybeSingle();

  if (error) {
    return { error: error.message, status: error.code === '42501' ? 403 : 400 };
  }
  if (!data) return { error: 'Image not found', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'media.update',
    entity: 'media_asset',
    entityId: assetId,
    after: { altText },
  });
  if ('error' in audit) console.error('[audit] media.update failed', audit.error);

  return {
    asset: {
      id: data.id,
      mime: data.mime as MediaAssetView['mime'],
      bytes: data.bytes === null ? null : Number(data.bytes),
      altText: data.alt_text,
      createdAt: data.created_at,
      deduplicated: false,
    },
  };
}

/**
 * A short-lived signed URL for an image, for an AUTHORING role.
 *
 * Reach is decided by RLS on `media_assets`: the 0010 select policy admits the
 * authoring roles and a read-only reviewer, within their own org. A candidate
 * gets nothing from this path — theirs is `signAttemptMedia` below.
 */
export async function signMediaAsset(
  supabase: Client,
  assetId: string,
): Promise<{ url: string; mime: string; altText: string } | Fail> {
  const { data, error } = await supabase
    .from('media_assets')
    .select('storage_key, mime, alt_text')
    .eq('id', assetId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  if (!data) return { error: 'Image not found', status: 404 };

  const signed = await signKey(data.storage_key);
  if ('error' in signed) return signed;

  return { url: signed.url, mime: data.mime, altText: data.alt_text };
}

/**
 * A short-lived signed URL for an image on a CANDIDATE's own paper.
 *
 * Every part of the decision is inside `public.attempt_media_asset()`: the
 * attempt is yours (or yours to invigilate), it has started, and the asset is
 * actually referenced by a question version on this attempt's items. Nothing is
 * re-checked here, and nothing may be: a second, softer copy of that rule in
 * TypeScript is how the two drift apart.
 */
export async function signAttemptMedia(
  supabase: Client,
  attemptId: string,
  assetId: string,
): Promise<{ url: string; mime: string; altText: string } | Fail> {
  const { data, error } = await supabase.rpc('attempt_media_asset', {
    p_attempt_id: attemptId,
    p_asset_id: assetId,
  });

  if (error) {
    if (error.code === '42501') {
      return { error: 'This image is not available on your paper', status: 403 };
    }
    return { error: error.message, status: error.code === 'P0002' ? 404 : 400 };
  }

  const row = (data ?? [])[0] as
    | { storage_key: string; mime: string; alt_text: string }
    | undefined;

  // The function returns no row when the asset is not on this paper. Saying
  // "not found" rather than "not allowed" is deliberate: a candidate probing
  // asset ids learns nothing about which ones exist.
  if (!row) return { error: 'Image not found', status: 404 };

  const signed = await signKey(row.storage_key);
  if ('error' in signed) return signed;

  return { url: signed.url, mime: row.mime, altText: row.alt_text };
}

async function signKey(storageKey: string): Promise<{ url: string } | Fail> {
  const service = createServiceRoleClient(MEDIA_SERVICE_REASON);
  const { data, error } = await service.storage
    .from(MEDIA_BUCKET)
    .createSignedUrl(storageKey, MEDIA_SIGNED_URL_TTL_SEC);

  if (error || !data?.signedUrl) {
    return { error: `The image could not be served: ${error?.message ?? 'unknown'}`, status: 502 };
  }
  return { url: data.signedUrl };
}

/**
 * Resolves an import cell's image reference to an asset id and its description.
 *
 * The spreadsheet carries an asset ID or a sha256 — a reference to something
 * already uploaded, never the image itself — because a question paper's figures
 * are uploaded once and reused, and because a spreadsheet cannot carry bytes.
 * Both forms are accepted; the sha256 form is the one a person can obtain
 * without clicking through the UI.
 *
 * Returns `null` for a blank cell: no reference, no image, which is the ordinary
 * case for the overwhelming majority of rows.
 */
export async function resolveMediaReference(
  supabase: Client,
  reference: string,
): Promise<{ ref: { assetId: string; alt: string } | null } | { error: string }> {
  const value = reference.trim();
  if (value === '') return { ref: null };

  const isSha = /^[a-f0-9]{64}$/i.test(value);
  const isUuid =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(value);

  if (!isSha && !isUuid) {
    return {
      error:
        `"${value.slice(0, 40)}" is not an image reference; ` +
        'use the image id or its sha256, both shown in the bank’s image library',
    };
  }

  const query = supabase.from('media_assets').select('id, alt_text');
  const { data, error } = isUuid
    ? await query.eq('id', value).maybeSingle()
    : await query.eq('sha256', value.toLowerCase()).maybeSingle();

  if (error) return { error: error.message };
  // RLS hides another org's assets, so absent is also "not yours".
  if (!data) return { error: `no image in this organisation matches "${value.slice(0, 40)}"` };

  /**
   * The description comes from the ASSET, not from the sheet.
   *
   * A spreadsheet column for alt text would be one more thing to leave blank,
   * and the whole point of requiring it at upload is that by the time an import
   * references an image, the description already exists and has been reviewed.
   */
  return { ref: { assetId: data.id, alt: data.alt_text } };
}
