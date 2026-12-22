import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Audit actions are a closed vocabulary so the trail stays queryable. Add the
 * action here first, then emit it — lib/services/audit.ts only accepts these.
 */
export const AuditAction = z.enum([
  'auth.login',
  'auth.logout',
  'auth.login_failed',
  'profile.update',
  'cohort.create',
  /**
   * A rename or an archive — the cohort-management surface (§E #2).
   *
   * `cohort.create`, `cohort.member_add` and `cohort.member_remove` have been in
   * this enum since Pass 0 with nothing emitting them, because there was no
   * endpoint. There was no `cohort.update` at all, which is the shape of the
   * Pass 13 lesson: an action missing from the vocabulary is SILENTLY not
   * audited — `recordAuditEvent()` validates against this enum and returns an
   * error the caller logs and ignores.
   */
  'cohort.update',
  'cohort.member_add',
  'cohort.member_remove',
  'role.grant',
  'role.revoke',
  // Pass 1 — question bank + import
  'bank.create',
  'bank.update',
  'question.create',
  'question.version_create',
  'import.dry_run',
  'import.commit',
  'question.answer_key_read',
  // Pass 2 — exam builder + scheduling
  'exam.create',
  'exam.version_create',
  'exam.publish',
  'exam.settings_update',
  'section.create',
  'section.update',
  'section.delete',
  'section_rule.create',
  'section_rule.delete',
  'schedule.create',
  'schedule.update',
  'assignment.create',
  'assignment.delete',
  'accommodation.upsert',
  // Pass 3 — delivery core
  'attempt.precreate',
  'attempt.start',
  'attempt.submit',
  'attempt.auto_submit',
  // Pass 4 — grading + results
  'result.generate',
  'result.regrade',
  'result.release',
  'result.email_sent',
  'result.email_failed',
  'analytics.compute',
  // Pass 5 — integrity + invigilation.
  //
  // These are written by the SQL functions themselves, inside the same
  // transaction as the change, rather than through lib/services/audit.ts — the
  // whole point is that an action cannot be applied without its audit row. They
  // are listed here anyway because this enum is also the FILTER vocabulary for
  // GET /api/v1/audit: an action the admin console cannot ask for is an action
  // nobody will find.
  'attempt.integrity_suspend',
  'attempt.session_superseded',
  'attempt.pause',
  'attempt.resume',
  'attempt.extend',
  'attempt.reopen',
  'auth.login_locked',
  'auth.unlock',
  // Pass 6 — PDF-assisted import. Written inside create_import_draft().
  'import.draft_create',
  // Pass 7 — matching/ordering + image authoring.
  //
  // 'question.author' is written by import_questions_batch() itself, inside the
  // same transaction as the question, exactly as 'import.commit' is; p_source is
  // what chooses between the two. It is listed here because this enum is also
  // the filter vocabulary of GET /api/v1/audit.
  'question.author',
  'media.upload',
  'media.update',
  /**
   * Pass 13 — a QTI 2.1 package left the building.
   *
   * Worth its own action rather than being folded into a read: an export puts a
   * bank's mark schemes into a single file somebody can email, which is a
   * different fact from "this examiner looked at one answer key" (that is
   * `question.answer_key_read`, which `get_answer_key()` still writes once per
   * key inside the same export). One row says what was exported and how much of
   * it; the N rows beside it say which keys were read to do it.
   */
  'qti.export',
  /**
   * A per-sitting CSV left the building (§E #10).
   *
   * Audited for the reason `qti.export` is, and the console-wide exports are
   * not: a marksheet is one sitting's released marks against named candidates,
   * which is the most disclosive file this portal can produce. One row per
   * download says which sitting, which report, and how many rows — so "who took
   * a copy of Section A's marks" is answerable.
   *
   * The export itself never depends on the row: `recordAuditEvent()` failing is
   * logged, and the file is still served. An audit write must not become a way
   * to deny somebody their own report.
   */
  'schedule.export',
  /**
   * A candidate account was created from the administrator console (§E #1).
   *
   * Written by `provision_candidate()` itself, inside the same transaction as
   * the profile and the role grant, so a provisioned candidate cannot exist
   * without a trail — the shape Pass 5 established for every action a SQL
   * function performs. It is listed here because this enum is also the FILTER
   * vocabulary of GET /api/v1/audit: an action the admin console cannot ask
   * for is an action nobody will find.
   *
   * `role.grant` is NOT emitted beside it. The grant that makes somebody a
   * candidate is part of what provisioning MEANS, and a second row saying "and
   * they were given the student role" would be noise on every one of a
   * thousand rows; the scope and the role key are recorded in this row's own
   * payload.
   */
  'candidate.provision',
  /**
   * The welcome email, with the same two actions result delivery has.
   *
   * Written by the WORKER with the service-role client, so `actor_id` is null
   * — the system did send it, and claiming an administrator did would be
   * false. The `candidate.provision` row beside it names the human.
   */
  'candidate.welcome_sent',
  'candidate.welcome_failed',
]);
export type AuditAction = z.infer<typeof AuditAction>;

export const AuditEntity = z.enum([
  'session',
  'profile',
  'cohort',
  'cohort_member',
  'user_role',
  'org',
  // Pass 1
  'question_bank',
  'question',
  'question_version',
  'import',
  // Pass 2
  'exam',
  'exam_version',
  'section',
  'section_rule',
  'schedule',
  'assignment',
  'accommodation',
  // Pass 3
  'attempt',
  // Pass 4
  'result',
  'analytics',
  // Pass 6
  'import_draft',
  // Pass 7
  'media_asset',
]);
export type AuditEntity = z.infer<typeof AuditEntity>;

/** Input to lib/services/audit.ts → public.record_audit_event(). */
export const AuditEventInput = z.object({
  action: AuditAction,
  entity: AuditEntity,
  entityId: Uuid.nullish(),
  before: z.record(z.string(), z.unknown()).nullish(),
  after: z.record(z.string(), z.unknown()).nullish(),
  ip: z.string().max(64).nullish(),
  userAgent: z.string().max(512).nullish(),
});
export type AuditEventInput = z.infer<typeof AuditEventInput>;

/** A row as read back by the admin audit view. */
export const AuditLogRow = z.object({
  id: z.coerce.number().int(),
  actor_id: Uuid.nullable(),
  org_id: Uuid.nullable(),
  action: z.string(),
  entity: z.string(),
  entity_id: Uuid.nullable(),
  ts: z.string(),
});
export type AuditLogRow = z.infer<typeof AuditLogRow>;

/** Query string of GET /api/v1/audit. */
export const AuditQueryInput = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  action: AuditAction.optional(),
});
export type AuditQueryInput = z.infer<typeof AuditQueryInput>;
