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
