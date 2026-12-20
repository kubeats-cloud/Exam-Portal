import type { PartialCreditPolicy } from '../types';
import type { IntegritySettings } from '../integrity/types';
import type { ProctoringSettings } from '../proctoring/types';
import type { DoubleMarkingPolicy } from '../grading/rubric';
import type { ResolvedExamMode } from '../exam-mode/types';
import type { SebSettings } from '../seb/types';

/**
 * The exam blueprint: everything the engine needs to validate an exam version
 * and to compose a candidate's paper, with nothing it does not need.
 *
 * Services map rows from exams / exam_versions / sections / section_rules into
 * these shapes and fetch the candidate pool for each draw rule. The engine then
 * does all the deciding. It never learns what a question says, only its
 * identity, its marks and how many options it has.
 */

export type NavigationMode = 'free' | 'linear' | 'sectional';
export const NAVIGATION_MODES: readonly NavigationMode[] = ['free', 'linear', 'sectional'];

export type TimingMode = 'exam' | 'section';
export const TIMING_MODES: readonly TimingMode[] = ['exam', 'section'];

export type ReleasePolicy = 'immediate' | 'after_close' | 'manual';
export const RELEASE_POLICIES: readonly ReleasePolicy[] = ['immediate', 'after_close', 'manual'];

export type IntegrityTier = 'T0' | 'T1';

/**
 * "Every key optional, and an explicit `undefined` is allowed."
 *
 * `Partial<T>` is not this under `exactOptionalPropertyTypes`: it means the key
 * may be ABSENT but, if present, must hold a `T[K]` — which a Zod `.optional()`
 * field (typed `T[K] | undefined`) does not satisfy. The stored settings blocks
 * are exactly that shape: whatever an author supplied, with the gaps filled by
 * the engine's own resolvers.
 */
type Loose<T> = { [K in keyof T]?: T[K] | undefined };

/** exam_versions.settings_jsonb */
export interface ExamSettings {
  timing: {
    /** Whole-exam duration. Required when timing.mode is 'exam'. */
    totalDurationSec: number | null;
    /** 'exam' = one clock; 'section' = a clock per section. */
    mode: TimingMode;
    /** Grace after the deadline before the auto-submit job finalises. */
    graceSec: number;
  };
  navigation: {
    mode: NavigationMode;
    /** May a candidate go back to an earlier question? */
    allowBackward: boolean;
    /** May a candidate return to a section they have left? ('sectional' only) */
    allowSectionReentry: boolean;
  };
  feedback: {
    releasePolicy: ReleasePolicy;
    showScore: boolean;
    showCorrectAnswers: boolean;
    showSectionBreakdown: boolean;
  };
  shuffle: {
    questions: boolean;
    options: boolean;
  };
  integrityTier: IntegrityTier;
  /**
   * T1 integrity policy (Pass 5). OPTIONAL on purpose: every version published
   * before Pass 5 is frozen and carries no such key, and those papers must keep
   * composing. `resolveIntegrity()` in lib/engine/integrity turns absence into
   * the defaults, and the TIER decides whether any of it is enforced.
   *
   * Spelled in snake_case, unlike its neighbours, because that is the shape the
   * Pass 5 brief fixes — and a published version cannot be re-keyed afterwards.
   */
  integrity?: IntegritySettings;
  /**
   * Manual-grading policy (Pass 8, `settings_jsonb.grading`).
   *
   * PARTIAL, and that is the point: what an author stored is whatever they
   * supplied, and `resolveDoubleMarking()` is the one place that turns a partial
   * blob into a policy. Declared here so a reader of the blueprint can see that
   * the key exists — until Pass 9 it was absent from both this interface and the
   * Zod schema, which is how it came to be silently stripped on the way to the
   * database.
   */
  grading?:
    | {
        doubleMarking?: Loose<DoubleMarkingPolicy> | undefined;
        blindMarking?: boolean | undefined;
      }
    | undefined;
  /**
   * Proctoring policy (Pass 9, BUILD-SPEC §15.1). OPTIONAL for the same reason
   * `integrity` is: every version published before this pass is frozen without
   * it, and absence must keep meaning something safe. It does —
   * `resolveProctoring()` turns absence into "capture nothing".
   *
   * PARTIAL for the reason `grading` is: an author supplies the switches they
   * care about, `normaliseProctoringSettings()` fills the rest, and
   * `validateProctoringSettings()` refuses the incoherent combinations at
   * publish. Requiring a complete block here would mean every caller writing out
   * seven fields to turn one switch on.
   *
   * snake_case to match `integrity`; `lib/contracts` accepts camelCase on input.
   */
  proctoring?: Loose<ProctoringSettings> | undefined;
  /**
   * Safe Exam Browser policy (Pass 11, BUILD-SPEC §14).
   *
   * OPTIONAL and PARTIAL for the reasons `integrity`, `grading` and `proctoring`
   * are: every version published before this pass is frozen without it, and
   * `resolveSebSettings()` turns absence into "SEB is not required" — the only
   * safe reading of silence, and what those exams actually ran as.
   *
   * The KEYS are deliberately not here. They live in `exam_seb_configs`, a table
   * with no `authenticated` grant, because a candidate who can read the Config
   * Key can compute a valid request hash from any browser. This block is policy;
   * that table is secret.
   *
   * snake_case to match its neighbours; `lib/contracts` accepts camelCase on
   * input. Declared here AND in `ExamSettingsInput` in the same commit, because
   * Pass 9 learned twice that a key missing from the Zod schema is a feature
   * silently stripped on the way to the database.
   */
  seb?: Loose<SebSettings> | undefined;
}

/** sections.scoring_policy_jsonb */
export interface SectionScoringPolicy {
  partialCredit: PartialCreditPolicy;
  negativeMarking: {
    enabled: boolean;
    /** Overrides each question's own negative_marks when set. */
    override: number | null;
  };
  /** Overrides each question's own default_marks when set. */
  marksOverride: number | null;
}

/** One candidate in a draw pool. `key` is what canonical ordering sorts by. */
export interface PoolCandidate {
  readonly key: string;
  questionVersionId: string;
  questionId: string;
  defaultMarks: number;
  /** Null for types with no options (numeric). */
  optionCount: number | null;
}

export interface FixedRuleBlueprint {
  id: string;
  kind: 'fixed';
  questionVersionId: string;
  questionId: string;
  defaultMarks: number;
  optionCount: number | null;
  marksOverride: number | null;
}

export interface DrawRuleBlueprint {
  id: string;
  kind: 'draw';
  drawCount: number;
  marksOverride: number | null;
  /** Resolved by the service from section_rules.pool_filter_jsonb. */
  pool: PoolCandidate[];
}

export type SectionRuleBlueprint = FixedRuleBlueprint | DrawRuleBlueprint;

export interface SectionBlueprint {
  id: string;
  ord: number;
  title: string;
  durationSec: number | null;
  scoringPolicy: SectionScoringPolicy;
  rules: SectionRuleBlueprint[];
}

export interface ExamBlueprint {
  examVersionId: string;
  version: number;
  settings: ExamSettings;
  sections: SectionBlueprint[];
}

/* ---------------------------------------------------------------------------
 * Composition output — the paper, with answer keys nowhere in sight.
 * ------------------------------------------------------------------------- */

export interface ComposedItem {
  /** 1-based position across the whole paper. */
  position: number;
  sectionId: string;
  questionVersionId: string;
  /** Permutation of [0, optionCount); identity when shuffling is off. */
  optionOrder: number[];
  maxMarks: number;
  /** Which rule produced this item, for audit and for re-composition. */
  ruleId: string;
}

export interface ComposedSection {
  sectionId: string;
  ord: number;
  title: string;
  durationSec: number | null;
  scoringPolicy: SectionScoringPolicy;
  items: ComposedItem[];
}

export interface ComposedPaper {
  examVersionId: string;
  /** The seed this paper was composed from, as a string for stable storage. */
  seed: string;
  sections: ComposedSection[];
  totalItems: number;
  totalMarks: number;
  /**
   * Pass 10. The navigation and timing strategy this paper is delivered under.
   *
   * Carried on the paper so that it stays SELF-DESCRIBING: reproducing a
   * disputed sitting months later means composing from the seed and knowing how
   * the candidate was allowed to move through it, and reading that back out of
   * `settings_jsonb` requires the exam version, which a candidate cannot read and
   * a dispute may outlive. It is derived from the blueprint's settings, so it
   * adds no randomness and the paper is still reconstructible from the seed.
   *
   * It is NOT the delivery authority. `get_attempt_sections()` resolves the mode
   * from the frozen settings on every call, because an attempt pre-created
   * before this pass has no `mode` key at all and must still deliver correctly —
   * the Pass 9 lesson that a plausible-looking fallback hides a broken read.
   *
   * Optional for exactly that reason: every paper composed in Passes 3 to 9 is
   * already in `attempts.paper_jsonb` without it.
   */
  mode?: ResolvedExamMode;
}

/* ---------------------------------------------------------------------------
 * Validation output
 * ------------------------------------------------------------------------- */

export interface SectionReport {
  sectionId: string;
  ord: number;
  title: string;
  /** Fixed items plus the draw counts: how many questions a candidate will see. */
  itemCount: number;
  maxMarks: number;
  fixedCount: number;
  drawCount: number;
  /** Total candidates available across this section's draw pools. */
  poolSize: number;
}

export interface ExamValidationReport {
  examVersionId: string;
  totalItems: number;
  totalMarks: number;
  sections: SectionReport[];
  /** Non-fatal observations worth showing the author before they publish. */
  warnings: string[];
}
