import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Candidate provisioning (parity backlog §E #1).
 *
 * An administrator creates candidate accounts from the console, one at a time
 * or from a spreadsheet, for EXTERNAL candidates — the people sitting an
 * entrance or a certification paper, who have no university address and will
 * never appear in the directory or at the identity provider.
 *
 * ## The shape this file commits to
 *
 * Three things, in the order they happen:
 *
 *   1. what may be asked for (`CreateCandidateInput`, `CandidateBulkFile`);
 *   2. what a DRY RUN is allowed to assert about a sheet before anything is
 *      created (`CandidateDryRunResult`) — the same preview-then-commit shape
 *      the question import has used since Pass 1, and for the same reason:
 *      a preview that could disagree with its commit is worse than no preview;
 *   3. what comes BACK from a commit (`CandidateCommitResult`), which is the
 *      only place a temporary password ever exists.
 *
 * ## Where a temporary password lives
 *
 * In the HTTP response, once, and nowhere else. It is not written to any table,
 * not put on a queue, and not sent to the browser a second time: the console
 * builds the credential CSV from the response it is holding, and reloading the
 * page loses it. Anyone who loses the file resets the account instead.
 *
 * That is also why the welcome email does not carry it — the worker mints a
 * SET-PASSWORD link of its own when it sends. See `lib/services/candidates`.
 */

/* ---------------------------------------------------------------------------
 * Limits
 * ------------------------------------------------------------------------- */

/** Candidates one sheet may create. Matches `candidate_emails_in_use`'s cap. */
export const MAX_CANDIDATE_ROWS = 1000;

/**
 * 2 MB. A roster of a thousand names is a few tens of kilobytes; anything
 * larger than this is not the file the uploader thinks it is.
 */
export const MAX_CANDIDATE_FILE_BYTES = 2 * 1024 * 1024;

/**
 * Temporary password length.
 *
 * Generated from a 56-character unambiguous alphabet, so 14 characters is
 * about 81 bits — far beyond anything the login throttle (Pass 5) would let
 * an attacker reach, and short enough to be read off a printed list without
 * transcription errors. The generator additionally guarantees a lower-case
 * letter, an upper-case letter and a digit, because the auth server's own
 * policy requires all three and a rejected password would fail the creation of
 * an account the administrator was told to expect.
 */
export const TEMP_PASSWORD_LENGTH = 14;

/* ---------------------------------------------------------------------------
 * One candidate
 * ------------------------------------------------------------------------- */

/**
 * An address.
 *
 * Lower-cased on the way in, because the duplicate check, the auth server and
 * the sheet all have to agree about what "already exists" means, and
 * `Student@Example.com` and `student@example.com` are one account.
 */
export const CandidateEmail = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(254)
  .refine((value) => /^[^\s@]+@[^\s@.]+\.[^\s@]+$/u.test(value), {
    message: 'that is not an email address',
  });

/**
 * A name.
 *
 * Required, deliberately. An attendance sheet of twenty addresses and no names
 * is not a roster, and the invigilator checking somebody into a hall is looking
 * for a person rather than a login.
 */
export const CandidateName = z.string().trim().min(1).max(200);

/**
 * A telephone number, optional, stored as ordinary profile data.
 *
 * Validated for SHAPE and not for country: an external candidate may give a
 * number in any of a dozen formats and refusing one because it lacks a dialling
 * code would block an enrolment over a field nothing depends on. What is
 * refused is anything that is not a number — letters, and anything over the
 * column's 32 characters.
 */
export const CandidatePhone = z
  .string()
  .trim()
  .max(32)
  .refine((value) => value === '' || /^[+()\-\s.\d]{4,32}$/u.test(value), {
    message: 'a phone number may contain only digits, spaces and + ( ) - .',
  });

/** Body of POST /api/v1/admin/candidates — one candidate. */
export const CreateCandidateInput = z
  .object({
    email: CandidateEmail,
    fullName: CandidateName,
    phone: CandidatePhone.default(''),
    /**
     * Send the welcome email as well as returning the credential.
     *
     * Defaults to TRUE, and is a no-op when no provider is configured: with
     * `EMAIL_PROVIDER=none` the queue job still runs, the provider refuses, and
     * the result says so. The credential download is the path that always
     * works, which is why it is not behind this flag.
     */
    sendEmail: z.boolean().default(true),
  })
  .strict();
export type CreateCandidateInput = z.infer<typeof CreateCandidateInput>;

/* ---------------------------------------------------------------------------
 * The bulk sheet
 * ------------------------------------------------------------------------- */

/**
 * The columns a roster may use, matched BY HEADER TEXT and never by position —
 * the same rule, and the same `buildColumnMap()` machinery, as the question
 * import (Pass 1). A duplicated header is an error, not last-one-wins.
 */
export const CANDIDATE_COLUMNS = [
  {
    key: 'email',
    headers: ['email', 'emailaddress', 'mail', 'candidateemail', 'loginemail'],
    required: true,
  },
  {
    key: 'fullName',
    headers: ['fullname', 'name', 'candidatename', 'studentname', 'candidate'],
    required: true,
  },
  {
    key: 'phone',
    headers: ['phone', 'phonenumber', 'mobile', 'mobilenumber', 'contact', 'contactnumber'],
    required: false,
  },
] as const;

/** Why a sheet row cannot be used. Same shape as the question import's. */
export const CandidateIssue = z.object({
  column: z.string().nullable(),
  message: z.string(),
});
export type CandidateIssue = z.infer<typeof CandidateIssue>;

/**
 * What a row will do, decided before anything is created.
 *
 * `status` is the whole point of the dry run:
 *
 *   `create`     — valid, and nothing with this address exists yet.
 *   `skip`       — an account with this address already exists. Reported and
 *                  left ALONE: never updated, never renamed, never re-roled.
 *                  A roster re-uploaded after adding ten names is the normal
 *                  case, not an error.
 *   `duplicate`  — the same address appears twice in THIS file. The first
 *                  occurrence is kept; the later ones say which row they repeat.
 *   `error`      — the row cannot be used at all, with the reason.
 */
export const CandidateRowStatus = z.enum(['create', 'skip', 'duplicate', 'error']);
export type CandidateRowStatus = z.infer<typeof CandidateRowStatus>;

export interface CandidateRowPreview {
  /** 1-based row number as the uploader sees it; row 1 is the header. */
  rowNumber: number;
  email: string;
  fullName: string;
  phone: string;
  status: CandidateRowStatus;
  issues: CandidateIssue[];
}

export interface CandidateDryRunResult {
  fileName: string;
  /** sha256 of the uploaded bytes; the commit must present the same one. */
  fingerprint: string;
  sheetName: string;
  /** Which header matched which field, so a surprise is visible. */
  columnMap: Record<string, string>;
  totalRows: number;
  willCreate: number;
  willSkip: number;
  invalid: number;
  /** True when at least one row will be created and none is in error. */
  ready: boolean;
  rows: CandidateRowPreview[];
  /** Problems with the FILE rather than a row. */
  fileIssues: CandidateIssue[];
  /** The organisation these candidates would belong to. */
  orgName: string;
}

/** Multipart fields of the bulk dry run and commit. */
export const CandidateBulkCommitInput = z
  .object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    sendEmail: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .transform((value) => value === true || value === 'true')
      .default(true),
  })
  .strict();
export type CandidateBulkCommitInput = z.infer<typeof CandidateBulkCommitInput>;

/* ---------------------------------------------------------------------------
 * What a commit returns
 * ------------------------------------------------------------------------- */

/**
 * One created account AND its temporary password.
 *
 * The only object in this system that carries a plaintext credential, and it
 * exists for exactly one HTTP response. Nothing persists it: there is no table
 * with a `temp_password` column, no queue job carrying one, and no endpoint
 * that will tell you a password you have already been given.
 */
export interface CandidateCredential {
  userId: string;
  email: string;
  fullName: string;
  phone: string;
  /** Plaintext, once. Null when the account already existed and was skipped. */
  tempPassword: string | null;
}

/** What happened to one address. */
export interface CandidateOutcome {
  rowNumber: number;
  email: string;
  fullName: string;
  status: 'created' | 'skipped' | 'failed';
  /** Why it was skipped or failed, in a sentence. */
  reason: string | null;
  userId: string | null;
  emailQueued: boolean;
}

export interface CandidateCommitResult {
  orgName: string;
  created: number;
  skipped: number;
  failed: number;
  outcomes: CandidateOutcome[];
  /** One entry per CREATED account, in the order they were created. */
  credentials: CandidateCredential[];
  /** True when at least one welcome email reached the queue. */
  emailsQueued: number;
  /**
   * What the deployment's email provider is, so the console can say whether
   * anything will actually be delivered. `none` is a legitimate configuration
   * and the credential download is what covers it.
   */
  emailProvider: string;
}

/** Shape of the file the console downloads after a commit. */
export const CREDENTIAL_CSV_HEADERS = [
  'Name',
  'Email',
  'Phone',
  'Temporary password',
  'Sign-in URL',
] as const;

/** Body of POST /api/v1/admin/candidates/{userId}/welcome — resend. */
export const ResendWelcomeInput = z.object({ userId: Uuid }).strict();
export type ResendWelcomeInput = z.infer<typeof ResendWelcomeInput>;
