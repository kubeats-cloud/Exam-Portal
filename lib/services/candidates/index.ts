import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  type CandidateCommitResult,
  type CandidateCredential,
  type CandidateDryRunResult,
  type CandidateOutcome,
  type CandidateRowPreview,
  type CreateCandidateInput,
} from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import { createServiceRoleClient } from '@/lib/db/service';
import { enqueueCandidateWelcome } from '@/lib/queue';
import { emailSettings } from '@/lib/services/email';
import { generateTempPassword } from './password';
import {
  fingerprintOf,
  parseRoster,
  rosterAddresses,
  validateRosterUpload,
  type RosterFile,
} from './roster';

export * from './roster';
export { generateTempPassword } from './password';

type Client = SupabaseClient<Database>;

/**
 * Candidate provisioning (parity backlog §E #1).
 *
 * An administrator creates accounts for EXTERNAL candidates — the people
 * sitting an entrance or a certification paper, who have no university address
 * and will never appear in the directory or at the identity provider. One at a
 * time, or a thousand from a spreadsheet.
 *
 * ## The division of labour, which is the whole design
 *
 * Creating an identity is not an authority RLS can express, so it needs the
 * service-role key. Deciding WHO may ask for one, and recording who did, are
 * exactly what RLS and the audit trail are for. So every request goes through
 * three steps in this order, and the order is load-bearing:
 *
 *   1. `candidate_provisioning_scope()` — AS THE CALLER. Refuses anybody who is
 *      not an administrator of an organisation, and returns the organisation a
 *      candidate they create would belong to. Asked FIRST, so a refused request
 *      creates nothing at all and there is no orphan identity to clean up.
 *   2. `auth.admin.createUser()` — as the service role, server-side, in this
 *      module and nowhere else. It mints the identity and nothing more: no
 *      profile, no role, no organisation.
 *   3. `provision_candidate()` — AS THE CALLER again. Attaches the new identity
 *      to the caller's organisation, grants `student` scoped to it, and writes
 *      the audit row in the same transaction. Running as the caller is what
 *      makes `audit_log.actor_id` and `user_roles.granted_by` the administrator
 *      who pressed the button rather than the service role.
 *
 * If step 3 fails, step 2 is UNDONE — the identity is deleted — so a refusal
 * cannot leave a signed-in-able account with no organisation and no role. That
 * is the one compensating action in this module, and it is why it exists.
 *
 * ## Never overwrite
 *
 * An address that already has a portal account is SKIPPED and reported. Not
 * updated, not renamed, not re-roled, not given a new password. A registry
 * re-uploading last week's roster with ten names added is the normal case, and
 * silently resetting ninety candidates' passwords the morning of a paper is
 * the failure that case would otherwise produce.
 *
 * ## Where a temporary password lives
 *
 * In the return value of this module, once. It is not written to any table, not
 * logged, and not put on a queue — the welcome email carries a SET-PASSWORD
 * LINK the worker mints when it sends, never the password. The console builds
 * the credential CSV from the response it is holding; reloading the page loses
 * it, and an administrator who loses the file resets the account instead.
 */

/* ---------------------------------------------------------------------------
 * Authorisation and scope
 * ------------------------------------------------------------------------- */

export interface ProvisioningScope {
  orgId: string;
  orgName: string;
}

/**
 * May this caller provision, and into which organisation?
 *
 * Decided in Postgres, as the caller, before anything is created.
 */
export async function provisioningScope(
  supabase: Client,
): Promise<{ scope: ProvisioningScope } | { error: string; status: number }> {
  const { data, error } = await supabase.rpc('candidate_provisioning_scope');

  if (error) {
    return {
      error: error.message,
      status: error.code === '42501' ? 403 : error.code === '22023' ? 409 : 400,
    };
  }

  const payload = (data ?? {}) as { orgId?: string; orgName?: string };
  if (!payload.orgId) {
    return { error: 'Your account is not attached to an organisation', status: 409 };
  }

  return { scope: { orgId: payload.orgId, orgName: payload.orgName ?? '' } };
}

/** Which of these addresses already have a portal account. */
async function existingAddresses(
  supabase: Client,
  emails: readonly string[],
): Promise<ReadonlySet<string>> {
  if (emails.length === 0) return new Set();

  const { data, error } = await supabase.rpc('candidate_emails_in_use', {
    p_emails: [...emails],
  });

  /*
    A failed check is NOT treated as "none of them exist".

    Reporting every address as new would make the preview promise a thousand
    creations and the commit deliver nine hundred skips — the disagreement the
    whole dry-run/commit pattern exists to prevent. The caller surfaces the
    error instead; `null` is distinguishable from an empty set at the call
    site because this throws rather than returning one.
  */
  if (error) throw new Error(`the existing-account check failed: ${error.message}`);

  return new Set((data ?? []).map((row) => String(row.email).toLowerCase()));
}

/* ---------------------------------------------------------------------------
 * Creating one account
 * ------------------------------------------------------------------------- */

interface CreateOutcome {
  status: 'created' | 'skipped' | 'failed';
  reason: string | null;
  userId: string | null;
  tempPassword: string | null;
}

/**
 * Steps 2 and 3, for one address.
 *
 * `scope` has already been established by the caller, so this never runs for a
 * request that was going to be refused.
 */
async function createOne(
  supabase: Client,
  params: { email: string; fullName: string; phone: string; orgId: string },
): Promise<CreateOutcome> {
  const service = createServiceRoleClient('provision a candidate auth account (admin console)');

  const tempPassword = generateTempPassword();

  const created = await service.auth.admin.createUser({
    email: params.email,
    password: tempPassword,
    /*
      Confirmed, because there is no inbox to confirm from.

      An external candidate is given their address and password by the registry,
      on paper or in the credential file; a portal that then refused the login
      until they clicked a link in an email nobody sent would be an enrolment
      that silently does not work. The welcome email, when a provider is
      configured, is a convenience on top of that — not the thing that makes
      the account usable.
    */
    email_confirm: true,
    /*
      `handle_new_user` (0001) reads both of these to mirror the identity into
      `profiles`. Passing them means the profile is right from the first
      instant rather than being corrected a round trip later — and
      `provision_candidate()` re-states them anyway, because metadata is not
      authority.
    */
    user_metadata: { full_name: params.fullName, org_id: params.orgId },
  });

  if (created.error) {
    const message = created.error.message || 'the account could not be created';
    /*
      Supabase reports a duplicate address in more than one shape depending on
      version and configuration, so the SKIP is recognised from the message as
      well as the code. Getting this wrong in the safe direction is a row
      reported as failed that was in fact already present — visible, and
      harmless; getting it wrong the other way is impossible, because nothing
      here updates an existing account under any circumstances.
    */
    const duplicate =
      created.error.code === 'email_exists' ||
      created.error.status === 422 ||
      /already (been )?registered|already exists|duplicate/iu.test(message);

    return {
      status: duplicate ? 'skipped' : 'failed',
      reason: duplicate ? 'an account with this address already exists' : message,
      userId: null,
      tempPassword: null,
    };
  }

  const userId = created.data.user?.id;
  if (!userId) {
    return {
      status: 'failed',
      reason: 'the account was created but the server returned no id',
      userId: null,
      tempPassword: null,
    };
  }

  /* Step 3, as the CALLER — see the module header. */
  const { error } = await supabase.rpc('provision_candidate', {
    p_user_id: userId,
    p_email: params.email,
    p_full_name: params.fullName,
    p_phone: params.phone,
  });

  if (error) {
    /*
      Undo step 2.

      An identity with no organisation and no role can still SIGN IN, and would
      land on /no-access with nothing to explain it — the Pass 11 failure, in a
      new costume. Removing it is the only way to leave the system as it was,
      and it is safe precisely because the identity is seconds old and has
      never been used.
    */
    await service.auth.admin.deleteUser(userId).catch(() => undefined);

    return {
      status: 'failed',
      reason: `the account was not attached to your organisation and has been removed: ${error.message}`,
      userId: null,
      tempPassword: null,
    };
  }

  return { status: 'created', reason: null, userId, tempPassword };
}

/* ---------------------------------------------------------------------------
 * One candidate, from the form
 * ------------------------------------------------------------------------- */

export async function createCandidate(
  supabase: Client,
  input: CreateCandidateInput,
): Promise<{ result: CandidateCommitResult } | { error: string; status: number }> {
  const scoped = await provisioningScope(supabase);
  if ('error' in scoped) return scoped;

  const outcome = await createOne(supabase, {
    email: input.email,
    fullName: input.fullName,
    phone: input.phone,
    orgId: scoped.scope.orgId,
  });

  const queued =
    outcome.status === 'created' && input.sendEmail && outcome.userId
      ? (await enqueueCandidateWelcome({ userId: outcome.userId })).enqueued
      : false;

  const row: CandidateOutcome = {
    rowNumber: 1,
    email: input.email,
    fullName: input.fullName,
    status: outcome.status,
    reason: outcome.reason,
    userId: outcome.userId,
    emailQueued: queued,
  };

  const credentials: CandidateCredential[] =
    outcome.status === 'created' && outcome.userId
      ? [
          {
            userId: outcome.userId,
            email: input.email,
            fullName: input.fullName,
            phone: input.phone,
            tempPassword: outcome.tempPassword,
          },
        ]
      : [];

  return {
    result: {
      orgName: scoped.scope.orgName,
      created: outcome.status === 'created' ? 1 : 0,
      skipped: outcome.status === 'skipped' ? 1 : 0,
      failed: outcome.status === 'failed' ? 1 : 0,
      outcomes: [row],
      credentials,
      emailsQueued: queued ? 1 : 0,
      emailProvider: emailSettings().provider.name,
    },
  };
}

/* ---------------------------------------------------------------------------
 * The bulk sheet: dry run, then commit
 * ------------------------------------------------------------------------- */

/**
 * Parses and validates a roster. Creates NOTHING.
 *
 * The sheet is parsed TWICE over the same bytes: once to learn which addresses
 * it names, and again with the answers to "which of these already exist". That
 * is the shape `dryRunImport()` uses for image references, and the reason is
 * the same — the existence check is a query, and a query inside the parser
 * would end the guarantee that the preview and the commit run one code path.
 */
export async function dryRunCandidateRoster(
  supabase: Client,
  file: RosterFile,
): Promise<{ result: CandidateDryRunResult } | { error: string; status: number }> {
  const scoped = await provisioningScope(supabase);
  if ('error' in scoped) return scoped;

  const uploadIssues = validateRosterUpload(file);
  if (uploadIssues.length > 0) {
    return {
      result: emptyDryRun(file, scoped.scope.orgName, uploadIssues),
    };
  }

  let parsed;
  try {
    const first = parseRoster(file);
    const existing = await existingAddresses(supabase, rosterAddresses(first.rows));
    parsed = parseRoster(file, existing);
  } catch (cause) {
    return {
      error: cause instanceof Error ? cause.message : 'the roster could not be checked',
      status: 400,
    };
  }

  return { result: summarise(file, scoped.scope.orgName, parsed) };
}

/**
 * Creates every row the preview said it would.
 *
 * `fingerprint` must match the previewed bytes, so a confirm cannot be pointed
 * at a different sheet than the one the administrator read.
 *
 * Unlike the QUESTION import, this is deliberately NOT all-or-nothing. A
 * question import that half-succeeded would leave a paper nobody could reason
 * about; a roster that half-succeeded leaves forty candidates enrolled and
 * sixty reported, which is exactly what an administrator wants when one address
 * in the sheet is a typo. Each row is created in its own transaction, every
 * outcome is reported by row number, and the rows that were created are listed
 * with their credentials.
 */
export async function commitCandidateRoster(
  supabase: Client,
  file: RosterFile,
  params: { fingerprint: string; sendEmail: boolean },
): Promise<{ result: CandidateCommitResult } | { error: string; status: number; details?: unknown }> {
  const scoped = await provisioningScope(supabase);
  if ('error' in scoped) return scoped;

  const uploadIssues = validateRosterUpload(file);
  if (uploadIssues.length > 0) {
    return { error: 'The upload was rejected', status: 400, details: uploadIssues };
  }

  let parsed;
  try {
    const first = parseRoster(file);
    const existing = await existingAddresses(supabase, rosterAddresses(first.rows));
    parsed = parseRoster(file, existing);
  } catch (cause) {
    return {
      error: cause instanceof Error ? cause.message : 'the roster could not be checked',
      status: 400,
    };
  }

  if (parsed.fingerprint !== params.fingerprint) {
    return {
      error:
        'This file does not match the one that was previewed. Run the preview again before enrolling.',
      status: 409,
    };
  }

  if (parsed.fileIssues.length > 0) {
    return { error: 'The sheet could not be read', status: 400, details: parsed.fileIssues };
  }

  const errors = parsed.rows.filter((row) => row.status === 'error');
  if (errors.length > 0) {
    return {
      error: `${errors.length} of ${parsed.rows.length} rows cannot be used; nothing was created. Fix them and upload the sheet again.`,
      status: 400,
      details: errors,
    };
  }

  const creatable = parsed.rows.filter((row) => row.status === 'create');
  if (creatable.length === 0) {
    return {
      error:
        'Every address in this sheet already has an account. Nothing was created and nothing was changed.',
      status: 409,
    };
  }

  const outcomes: CandidateOutcome[] = [];
  const credentials: CandidateCredential[] = [];
  let emailsQueued = 0;

  for (const row of parsed.rows) {
    if (row.status !== 'create') {
      outcomes.push({
        rowNumber: row.rowNumber,
        email: row.email,
        fullName: row.fullName,
        status: 'skipped',
        reason:
          row.status === 'duplicate'
            ? (row.issues[0]?.message ?? 'this address is repeated in the file')
            : 'an account with this address already exists',
        userId: null,
        emailQueued: false,
      });
      continue;
    }

    const created = await createOne(supabase, {
      email: row.email,
      fullName: row.fullName,
      phone: row.phone,
      orgId: scoped.scope.orgId,
    });

    const queued =
      created.status === 'created' && params.sendEmail && created.userId
        ? (await enqueueCandidateWelcome({ userId: created.userId })).enqueued
        : false;
    if (queued) emailsQueued += 1;

    outcomes.push({
      rowNumber: row.rowNumber,
      email: row.email,
      fullName: row.fullName,
      status: created.status,
      reason: created.reason,
      userId: created.userId,
      emailQueued: queued,
    });

    if (created.status === 'created' && created.userId) {
      credentials.push({
        userId: created.userId,
        email: row.email,
        fullName: row.fullName,
        phone: row.phone,
        tempPassword: created.tempPassword,
      });
    }
  }

  return {
    result: {
      orgName: scoped.scope.orgName,
      created: outcomes.filter((row) => row.status === 'created').length,
      skipped: outcomes.filter((row) => row.status === 'skipped').length,
      failed: outcomes.filter((row) => row.status === 'failed').length,
      outcomes,
      credentials,
      emailsQueued,
      emailProvider: emailSettings().provider.name,
    },
  };
}

/* ---------------------------------------------------------------------------
 * The credential file
 * ------------------------------------------------------------------------- */

/*
  There is deliberately NO credential export in this module.

  The file an administrator downloads is built in the browser from this
  module's own response, by `app/_screens/candidate-credentials.ts` — the one
  export in the portal that is not a server route, because a temporary password
  is not in the database and must never be, so there is nothing for the file to
  drift from and no route that could re-read it. That module is plain (no
  `server-only`) precisely so the console and the test suite share one
  formatter.
*/

/* ---------------------------------------------------------------------------
 * Shaping
 * ------------------------------------------------------------------------- */

function summarise(
  file: RosterFile,
  orgName: string,
  parsed: ReturnType<typeof parseRoster>,
): CandidateDryRunResult {
  const willCreate = parsed.rows.filter((row) => row.status === 'create').length;
  const willSkip = parsed.rows.filter(
    (row) => row.status === 'skip' || row.status === 'duplicate',
  ).length;
  const invalid = parsed.rows.filter((row) => row.status === 'error').length;

  return {
    fileName: file.name,
    fingerprint: parsed.fingerprint,
    sheetName: parsed.sheetName,
    columnMap: parsed.columnMap,
    totalRows: parsed.rows.length,
    willCreate,
    willSkip,
    invalid,
    ready: parsed.fileIssues.length === 0 && invalid === 0 && willCreate > 0,
    rows: parsed.rows,
    fileIssues: parsed.fileIssues,
    orgName,
  };
}

function emptyDryRun(
  file: RosterFile,
  orgName: string,
  fileIssues: CandidateDryRunResult['fileIssues'],
): CandidateDryRunResult {
  return {
    fileName: file.name,
    fingerprint: fingerprintOf(file.bytes),
    sheetName: '',
    columnMap: {},
    totalRows: 0,
    willCreate: 0,
    willSkip: 0,
    invalid: 0,
    ready: false,
    rows: [] as CandidateRowPreview[],
    fileIssues,
    orgName,
  };
}
