import { z } from 'zod';
import {
  normaliseNavigationMode,
  normaliseReleasePolicy,
  normaliseTimingMode,
} from '@/lib/engine';
import { Uuid } from './primitives';
import { PartialCredit, QuestionType } from './questions';
import { IntegritySettingsInput } from './integrity';

/**
 * Exam builder and scheduling contracts (docs/BUILD-SPEC.md §9).
 *
 * These mirror lib/engine/exam/types.ts and the 0004 schema. The engine owns the
 * semantics (is this exam publishable? does the draw fit its pool?); these
 * schemas own the shape of what arrives over HTTP.
 */

/* ---------------------------------------------------------------------------
 * Settings — exam_versions.settings_jsonb
 * ------------------------------------------------------------------------- */

export const NavigationMode = z.enum(['free', 'linear', 'sectional']);
export type NavigationMode = z.infer<typeof NavigationMode>;

export const TimingMode = z.enum(['exam', 'section']);
export type TimingMode = z.infer<typeof TimingMode>;

/**
 * Pass 10. The modes are STORED as Pass 2 spelled them and ACCEPTED in both
 * vocabularies.
 *
 * BUILD-SPEC §14 and the Pass 10 brief call the timing modes `global` and
 * `per_section`; `exam_versions.settings_jsonb` has carried `exam` and `section`
 * since Pass 2 and those versions are frozen. So the edge accepts either and
 * normalises, exactly as `ReleasePolicyInput` accepts `hold_until_close` for
 * `after_close` — cheap at the boundary, whereas storing two vocabularies would
 * make every reader learn both for ever.
 *
 * The normalisers are the ENGINE's, so what the API accepts and what
 * `resolveExamMode()` understands when reading a frozen version cannot drift.
 */
export const TimingModeInput = z.preprocess(
  (value) =>
    typeof value === 'string' ? (normaliseTimingMode(value) ?? value.trim().toLowerCase()) : value,
  TimingMode,
);

export const NavigationModeInput = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? (normaliseNavigationMode(value) ?? value.trim().toLowerCase())
      : value,
  NavigationMode,
);

/**
 * When a graded result becomes visible (docs/BUILD-SPEC.md §11).
 *
 * `after_close` is the default: hold until the window closes. These three values
 * are what is STORED, and they have been since Pass 2, so a version published
 * then still reads correctly.
 *
 * `ReleasePolicyInput` additionally accepts the spec's alternative spellings —
 * `hold_until_close` for `after_close` and `instant` for `immediate` — and
 * normalises them on the way in. Accepting both vocabularies at the edge is
 * cheap; storing two of them would mean every reader had to know both.
 */
export const ReleasePolicy = z.enum(['immediate', 'after_close', 'manual']);
export type ReleasePolicy = z.infer<typeof ReleasePolicy>;

export const ReleasePolicyInput = z.preprocess(
  (value) =>
    typeof value === 'string'
      ? (normaliseReleasePolicy(value) ?? value.trim().toLowerCase())
      : value,
  ReleasePolicy,
);

export const IntegrityTier = z.enum(['T0', 'T1']);
export type IntegrityTier = z.infer<typeof IntegrityTier>;

const DurationSec = z.number().int().positive().max(86_400);

export const ExamSettingsInput = z.object({
  timing: z.object({
    totalDurationSec: DurationSec.nullable().default(null),
    mode: TimingModeInput.default('exam'),
    graceSec: z.number().int().min(0).max(3600).default(60),
  }),
  navigation: z.object({
    mode: NavigationModeInput.default('free'),
    allowBackward: z.boolean().default(true),
    allowSectionReentry: z.boolean().default(false),
  }),
  feedback: z.object({
    releasePolicy: ReleasePolicyInput.default('after_close'),
    showScore: z.boolean().default(true),
    showCorrectAnswers: z.boolean().default(false),
    showSectionBreakdown: z.boolean().default(true),
  }),
  shuffle: z.object({
    questions: z.boolean().default(false),
    options: z.boolean().default(false),
  }),
  integrityTier: IntegrityTier.default('T0'),
  /**
   * Pass 5. Optional, and defaulted rather than required: a version published
   * before this pass carries no such key and must still round-trip through this
   * schema unchanged. `resolveIntegrity()` applies the TIER, so storing the
   * block on a T0 exam is harmless — it simply is not enforced.
   */
  integrity: IntegritySettingsInput.default({
    fullscreen_required: true,
    max_warnings: 3,
    on_exceed: 'suspend_and_submit',
  }),
  /**
   * Pass 8's grading block (`settings_jsonb.grading`).
   *
   * MISSING UNTIL PASS 9, which is a defect this pass found rather than
   * introduced: a plain `z.object()` STRIPS unknown keys, so an examiner who
   * switched on double marking in the builder had it silently discarded on the
   * way to the database, and `resolveDoubleMarking()` then read the absence as
   * "off". The engine, the queue and the reconciliation RPCs were all correct;
   * the setting simply never arrived. (Found when Pass 9's `proctoring` block
   * vanished the same way — the second instance is what identified the first.)
   *
   * `.optional()` rather than defaulted: absence must stay distinguishable from
   * "explicitly off" for every version published before Pass 8, and the engine's
   * resolver already turns absence into the defaults.
   */
  grading: z
    .object({
      doubleMarking: z
        .object({
          enabled: z.boolean().default(false),
          requiredMarks: z.number().int().min(1).max(5).default(1),
          toleranceMarks: z.number().finite().min(0).max(999).default(0),
          resolution: z.enum(['average', 'highest', 'third_marker']).default('average'),
        })
        .optional(),
      blindMarking: z.boolean().optional(),
    })
    .optional(),
  /**
   * Pass 9's proctoring block (`settings_jsonb.proctoring`, BUILD-SPEC §15.1).
   *
   * Optional for the reason `integrity` and `grading` are: a version published
   * before this pass is frozen without it, and `resolveProctoring()` turns
   * absence into "capture nothing" — the only safe reading of silence when the
   * subject is photographing people.
   *
   * Validated loosely HERE and strictly at PUBLISH, where
   * `validateProctoringSettings()` refuses the combinations that are
   * individually well-formed and jointly indefensible: snapshots with no consent
   * step, an identity check with no alternative, an interval short enough to be
   * continuous recording.
   */
  /**
   * Pass 11's Safe Exam Browser block (`settings_jsonb.seb`, BUILD-SPEC §14).
   *
   * Added to this schema in the SAME COMMIT as the engine's `ExamSettings`,
   * which is the Pass 9 rule: a plain `z.object()` strips unknown keys, so a
   * block declared in one place and not the other is a feature silently
   * discarded on the way to the database. That defect shipped twice (Pass 8's
   * `grading`, Pass 9's `proctoring`) before it was noticed.
   *
   * The KEYS are not here and never will be: they go to `exam_seb_configs`
   * through their own endpoint, because `settings_jsonb` is frozen with the
   * version and read by several resolvers, and a Config Key must be rotatable
   * and unreadable rather than immutable and widely read.
   */
  seb: z
    .object({
      require_seb: z.boolean().optional(),
      accept_keys: z.array(z.enum(['config_key', 'browser_exam_key'])).max(2).optional(),
      allow_js_api: z.boolean().optional(),
      download_note: z.string().max(1000).optional(),
      quit_password_set: z.boolean().optional(),
    })
    .optional(),
  proctoring: z
    .object({
      identity_check: z.boolean().optional(),
      live_snapshots: z.boolean().optional(),
      snapshot_interval_sec: z.number().int().min(1).max(86400).optional(),
      retention_days: z.number().int().min(0).max(3650).optional(),
      decline_alternative: z.string().max(1000).optional(),
      require_id_card: z.boolean().optional(),
      require_face: z.boolean().optional(),
    })
    .optional(),
});
export type ExamSettingsInput = z.infer<typeof ExamSettingsInput>;

/** The defaults a new exam version starts from. */
export const DEFAULT_EXAM_SETTINGS: ExamSettingsInput = ExamSettingsInput.parse({
  timing: {},
  navigation: {},
  feedback: {},
  shuffle: {},
});

/* ---------------------------------------------------------------------------
 * Sections — sections.scoring_policy_jsonb
 * ------------------------------------------------------------------------- */

export const SectionScoringPolicyInput = z.object({
  partialCredit: PartialCredit.default('none'),
  negativeMarking: z.object({
    enabled: z.boolean().default(true),
    override: z.number().finite().min(0).max(999).nullable().default(null),
  }),
  marksOverride: z.number().finite().positive().max(999).nullable().default(null),
});
export type SectionScoringPolicyInput = z.infer<typeof SectionScoringPolicyInput>;

export const DEFAULT_SECTION_SCORING: SectionScoringPolicyInput =
  SectionScoringPolicyInput.parse({ negativeMarking: {} });

/* ---------------------------------------------------------------------------
 * Pool filter — section_rules.pool_filter_jsonb
 * ------------------------------------------------------------------------- */

/**
 * "Draw N from a pool filtered by tags/difficulty". `tagsMode` decides whether a
 * question needs ALL the tags or ANY of them — the difference between
 * "mechanics AND hard" and "mechanics OR thermodynamics".
 */
export const PoolFilterInput = z.object({
  bankId: Uuid,
  tags: z.array(z.string().trim().min(1).max(48)).max(20).default([]),
  tagsMode: z.enum(['any', 'all']).default('any'),
  difficultyMin: z.number().int().min(1).max(5).nullable().default(null),
  difficultyMax: z.number().int().min(1).max(5).nullable().default(null),
  types: z.array(QuestionType).max(4).default([]),
});
export type PoolFilterInput = z.infer<typeof PoolFilterInput>;

/* ---------------------------------------------------------------------------
 * API inputs
 * ------------------------------------------------------------------------- */

export const CreateExamInput = z.object({
  title: z.string().trim().min(1).max(300),
  description: z.string().trim().max(2000).default(''),
  modeKey: z
    .string()
    .trim()
    .regex(/^[a-z][a-z0-9_]{2,31}$/)
    .default('standard'),
  settings: ExamSettingsInput.optional(),
});
export type CreateExamInput = z.infer<typeof CreateExamInput>;

export const UpdateExamVersionSettingsInput = z.object({
  settings: ExamSettingsInput,
});
export type UpdateExamVersionSettingsInput = z.infer<typeof UpdateExamVersionSettingsInput>;

export const CreateSectionInput = z.object({
  title: z.string().trim().min(1).max(200),
  /** Appended at the end when omitted. */
  ord: z.number().int().min(1).max(100).optional(),
  durationSec: DurationSec.nullable().default(null),
  scoringPolicy: SectionScoringPolicyInput.optional(),
});
export type CreateSectionInput = z.infer<typeof CreateSectionInput>;

export const UpdateSectionInput = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  durationSec: DurationSec.nullable().optional(),
  scoringPolicy: SectionScoringPolicyInput.optional(),
});
export type UpdateSectionInput = z.infer<typeof UpdateSectionInput>;

/** A fixed reference, or a draw-from-pool rule. Discriminated so neither can be half-filled. */
export const CreateSectionRuleInput = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('fixed'),
    questionVersionId: Uuid,
    marksOverride: z.number().finite().positive().max(999).nullable().default(null),
    ord: z.number().int().min(1).max(500).optional(),
  }),
  z.object({
    kind: z.literal('draw'),
    poolFilter: PoolFilterInput,
    drawCount: z.number().int().min(1).max(500),
    marksOverride: z.number().finite().positive().max(999).nullable().default(null),
    ord: z.number().int().min(1).max(500).optional(),
  }),
]);
export type CreateSectionRuleInput = z.infer<typeof CreateSectionRuleInput>;

/** Adds several fixed questions in one call — what the builder UI actually does. */
export const AddFixedQuestionsInput = z.object({
  questionVersionIds: z.array(Uuid).min(1).max(200),
  marksOverride: z.number().finite().positive().max(999).nullable().default(null),
});
export type AddFixedQuestionsInput = z.infer<typeof AddFixedQuestionsInput>;

/* ---------------------------------------------------------------------------
 * Scheduling
 * ------------------------------------------------------------------------- */

/**
 * An instant, always stored and transmitted as UTC. The client sends an ISO
 * string with an offset; `schedules.timezone` says which zone to render it in.
 */
const Instant = z.iso.datetime({ offset: true }).or(z.iso.datetime());

/** An IANA zone, checked against the host's own tz database. */
export const Timezone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((zone) => {
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  }, 'not a known IANA time zone');
export type Timezone = z.infer<typeof Timezone>;

export const CreateScheduleInput = z
  .object({
    examVersionId: Uuid,
    name: z.string().trim().max(200).default(''),
    opensAt: Instant,
    closesAt: Instant,
    timezone: Timezone.default('Asia/Kolkata'),
    centreId: Uuid.nullable().default(null),
    lateStartLimitSec: z.number().int().min(0).max(86_400).default(0),
  })
  .refine((value) => new Date(value.closesAt) > new Date(value.opensAt), {
    message: 'closesAt must be after opensAt',
    path: ['closesAt'],
  });
export type CreateScheduleInput = z.infer<typeof CreateScheduleInput>;

export const UpdateScheduleInput = z.object({
  name: z.string().trim().max(200).optional(),
  opensAt: Instant.optional(),
  closesAt: Instant.optional(),
  timezone: Timezone.optional(),
  lateStartLimitSec: z.number().int().min(0).max(86_400).optional(),
  status: z.enum(['scheduled', 'cancelled', 'completed']).optional(),
});
export type UpdateScheduleInput = z.infer<typeof UpdateScheduleInput>;

/** Assign a cohort or an individual — exactly one. */
export const CreateAssignmentInput = z
  .object({
    cohortId: Uuid.nullable().default(null),
    userId: Uuid.nullable().default(null),
  })
  .refine((value) => (value.cohortId === null) !== (value.userId === null), {
    message: 'provide exactly one of cohortId or userId',
    path: ['cohortId'],
  });
export type CreateAssignmentInput = z.infer<typeof CreateAssignmentInput>;

export const UpsertAccommodationInput = z.object({
  userId: Uuid,
  timeMultiplier: z
    .number()
    .min(1)
    .max(3)
    // Tolerant on purpose: 1.1 * 100 is 110.00000000000001.
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'at most 2 decimal places'),
  note: z.string().trim().max(1000).default(''),
});
export type UpsertAccommodationInput = z.infer<typeof UpsertAccommodationInput>;

/* ---------------------------------------------------------------------------
 * Rows returned to the UI
 * ------------------------------------------------------------------------- */

export const ExamRow = z.object({
  id: Uuid,
  title: z.string(),
  description: z.string(),
  mode_key: z.string(),
  status: z.enum(['draft', 'published', 'archived']),
  owner_id: Uuid,
  created_at: z.string(),
});
export type ExamRow = z.infer<typeof ExamRow>;

export const PublishResult = z.object({
  examVersionId: Uuid,
  examId: Uuid,
  version: z.number().int(),
  auditEventId: z.coerce.number().int().nullable(),
});
export type PublishResult = z.infer<typeof PublishResult>;
