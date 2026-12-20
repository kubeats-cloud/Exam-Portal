import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Safe Exam Browser contracts (Pass 11, BUILD-SPEC §14).
 *
 * The one input that matters here is `SetExamSebConfigInput`, which carries the
 * exam's KEYS. It is the only place in this application where a secret arrives
 * over HTTP, so it is validated tightly: a Config Key is exactly 64 lowercase hex
 * characters, because that is what the SEB Config Tool reports and anything else
 * is a paste error that would refuse every candidate on exam morning.
 */

/** A SHA-256 digest as SEB writes it: 64 hex characters. */
export const SebDigest = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[0-9a-f]{64}$/, 'must be 64 hexadecimal characters, as the SEB Config Tool reports it');

export const SebKeyKind = z.enum(['config_key', 'browser_exam_key']);
export type SebKeyKind = z.infer<typeof SebKeyKind>;

/**
 * `exam_versions.settings_jsonb.seb` — the per-exam POLICY.
 *
 * Accepted in snake_case (what is stored, matching the `integrity` and
 * `proctoring` blocks) and camelCase alike; the engine's resolver reads both.
 */
export const SebSettingsInput = z
  .object({
    require_seb: z.boolean().optional(),
    accept_keys: z.array(SebKeyKind).max(2).optional(),
    allow_js_api: z.boolean().optional(),
    download_note: z.string().max(1000).optional(),
    quit_password_set: z.boolean().optional(),
  })
  .strict();
export type SebSettingsInput = z.infer<typeof SebSettingsInput>;

/**
 * Body of PUT /api/v1/exam-versions/:id/seb-config.
 *
 * The quit password arrives as PLAINTEXT and is hashed server-side before it
 * touches the database — SEB stores `hashedQuitPassword`, and a password a staff
 * member will type into a kiosk is not something to keep a copy of. Sending the
 * hash from the browser instead would mean trusting the client to hash, which is
 * no safer and makes the server unable to tell a password from a digest.
 */
export const SetExamSebConfigInput = z
  .object({
    /** From the SEB Config Tool, for the generated `.seb` file. Null clears it. */
    configKey: SebDigest.nullable().optional(),
    /** One per SEB build in use at the centre. */
    browserExamKeys: z.array(SebDigest).max(10).default([]),
    /** Plaintext; hashed before storage, never kept. Null clears it. */
    quitPassword: z.string().min(4).max(128).nullable().optional(),
    /** Where the generated configuration sends SEB on launch. */
    startUrl: z.url().max(2048).optional(),
    /** Extra origins SEB may load, e.g. the Storage host serving exam figures. */
    allowedOrigins: z.array(z.url().max(2048)).max(10).default([]),
    /** Regenerate and store the `.seb` file from the current settings. */
    regenerateConfig: z.boolean().default(true),
  })
  .strict();
export type SetExamSebConfigInput = z.infer<typeof SetExamSebConfigInput>;

/** What the staff console is told. Note the absence of any key. */
export interface SebConfigStatusView {
  examVersionId: string;
  requireSeb: boolean;
  /** Whether a key EXISTS. Never the key itself — see lib/services/seb. */
  hasConfigKey: boolean;
  browserExamKeyCount: number;
  hasQuitPassword: boolean;
  hasGeneratedConfig: boolean;
  startUrl: string;
  updatedAt: string | null;
  /** The sentences a staff member reads before switching SEB on. */
  assurance: string[];
}

/** What the runner is told, so it can render the "open in SEB" screen. */
export const SebRequirementView = z.object({
  attemptId: Uuid,
  required: z.boolean(),
  allowJsApi: z.boolean(),
  downloadNote: z.string(),
  quitPasswordSet: z.boolean(),
});
export type SebRequirementView = z.infer<typeof SebRequirementView>;

/** The refusals the gate can return, for a client that wants to branch on one. */
export const SebRefusalReason = z.enum([
  'no_seb_header',
  'hash_mismatch',
  'no_keys_configured',
  'key_kind_not_accepted',
]);
export type SebRefusalReason = z.infer<typeof SebRefusalReason>;
