import { fail, issue, ok, type EngineIssue, type Result } from '../result';
import { PARTIAL_CREDIT_POLICIES } from '../types';
import { validateIntegritySettings } from '../integrity/policy';
import { validateProctoringSettings } from '../proctoring/policy';
import { resolveExamMode, validateExamModeShape } from '../exam-mode/policy';
import { validateSebSettings } from '../seb/policy';
import {
  NAVIGATION_MODES,
  RELEASE_POLICIES,
  TIMING_MODES,
  type ExamBlueprint,
  type ExamSettings,
  type ExamValidationReport,
  type SectionBlueprint,
  type SectionReport,
  type SectionScoringPolicy,
} from './types';

/**
 * Publish-time validation (docs/BUILD-SPEC.md §9: "publish freezes an
 * exam_version").
 *
 * Publishing is the last moment anything can be fixed cheaply. After it, the
 * version is immutable and a schedule may already have been built on it, so this
 * is deliberately strict: every section resolvable, every scoring policy
 * coherent, every draw satisfiable from its pool.
 *
 * Pure: it is handed pool SIZES by the service and never touches the database.
 */

export function validateSettings(
  settings: ExamSettings,
  path = 'settings',
): Result<ExamSettings> {
  const issues: EngineIssue[] = [];

  const timing = settings.timing;
  if (typeof timing !== 'object' || timing === null) {
    return fail(issue(`${path}.timing`, 'required', 'timing settings are required'));
  }

  if (!TIMING_MODES.includes(timing.mode)) {
    issues.push(
      issue(`${path}.timing.mode`, 'not_allowed', `timing mode must be one of: ${TIMING_MODES.join(', ')}`),
    );
  }

  if (timing.totalDurationSec !== null) {
    if (!Number.isInteger(timing.totalDurationSec) || timing.totalDurationSec <= 0) {
      issues.push(
        issue(`${path}.timing.totalDurationSec`, 'out_of_range', 'duration must be a positive whole number of seconds'),
      );
    } else if (timing.totalDurationSec > 24 * 3600) {
      issues.push(
        issue(`${path}.timing.totalDurationSec`, 'out_of_range', 'duration may not exceed 24 hours'),
      );
    }
  }

  if (!Number.isInteger(timing.graceSec) || timing.graceSec < 0 || timing.graceSec > 3600) {
    issues.push(
      issue(`${path}.timing.graceSec`, 'out_of_range', 'grace must be between 0 and 3600 seconds'),
    );
  }

  const navigation = settings.navigation;
  if (typeof navigation !== 'object' || navigation === null) {
    issues.push(issue(`${path}.navigation`, 'required', 'navigation settings are required'));
  } else {
    if (!NAVIGATION_MODES.includes(navigation.mode)) {
      issues.push(
        issue(
          `${path}.navigation.mode`,
          'not_allowed',
          `navigation mode must be one of: ${NAVIGATION_MODES.join(', ')}`,
        ),
      );
    }
    // A linear paper is defined by not being able to go back.
    if (navigation.mode === 'linear' && navigation.allowBackward) {
      issues.push(
        issue(
          `${path}.navigation.allowBackward`,
          'inconsistent',
          'linear navigation cannot allow backward movement',
        ),
      );
    }
    // Re-entry is a sectional concept; setting it elsewhere hides a mistake.
    if (navigation.mode !== 'sectional' && navigation.allowSectionReentry) {
      issues.push(
        issue(
          `${path}.navigation.allowSectionReentry`,
          'inconsistent',
          'allowSectionReentry only applies to sectional navigation',
        ),
      );
    }
  }

  const feedback = settings.feedback;
  if (typeof feedback !== 'object' || feedback === null) {
    issues.push(issue(`${path}.feedback`, 'required', 'feedback settings are required'));
  } else {
    if (!RELEASE_POLICIES.includes(feedback.releasePolicy)) {
      issues.push(
        issue(
          `${path}.feedback.releasePolicy`,
          'not_allowed',
          `release policy must be one of: ${RELEASE_POLICIES.join(', ')}`,
        ),
      );
    }
    // Showing the key without the score is incoherent, and showing the key
    // immediately leaks the paper to candidates still sitting the exam.
    if (feedback.showCorrectAnswers && !feedback.showScore) {
      issues.push(
        issue(
          `${path}.feedback.showCorrectAnswers`,
          'inconsistent',
          'cannot show correct answers without showing the score',
        ),
      );
    }
    if (feedback.showCorrectAnswers && feedback.releasePolicy === 'immediate') {
      issues.push(
        issue(
          `${path}.feedback.showCorrectAnswers`,
          'not_allowed',
          'correct answers cannot be released immediately — candidates still sitting the exam would receive them',
        ),
      );
    }
  }

  if (settings.integrityTier !== 'T0' && settings.integrityTier !== 'T1') {
    issues.push(issue(`${path}.integrityTier`, 'not_allowed', 'integrity tier must be T0 or T1'));
  }

  // Pass 5. Absent is legal and means "the defaults" — a version published
  // before this pass has no integrity block and must still validate.
  const integrity = validateIntegritySettings(settings.integrity, `${path}.integrity`);
  if (!integrity.ok) {
    issues.push(...integrity.errors);
  } else if (
    settings.integrityTier === 'T1' &&
    integrity.value.on_exceed === 'suspend_and_submit' &&
    integrity.value.max_warnings === 0
  ) {
    // Legal, but it ends a candidate's exam on their first alt-tab with no
    // warning at all. An author who means that should have to say so twice.
    issues.push(
      issue(
        `${path}.integrity.max_warnings`,
        'inconsistent',
        'max_warnings is 0 with on_exceed "suspend_and_submit": the first tab switch would end the exam with no warning. Allow at least one warning, or set on_exceed to "warn_only".',
      ),
    );
  }

  /**
   * Pass 9. Absent is legal and means "capture nothing", so every version
   * published in Passes 2-8 still validates.
   */
  const proctoring = validateProctoringSettings(settings.proctoring, `${path}.proctoring`);
  if (!proctoring.ok) {
    issues.push(...proctoring.errors);
  }

  /**
   * Pass 11. The Safe Exam Browser policy block.
   *
   * Validated at publish like the Pass 5, 8 and 9 blocks, and for the same
   * reason: this is the last moment a typo is cheap. The rule that the settings
   * CANNOT state — "an exam that requires SEB must hold a key" — is
   * `sebPublishReadiness()`, which the publish service calls with the key count,
   * because the keys live in a table the engine never sees.
   */
  const sebCheck = validateSebSettings(settings.seb, `${path}.seb`);
  if (!sebCheck.ok) issues.push(...sebCheck.errors);

  if (issues.length > 0) return fail(...issues);
  return ok(settings);
}

export function validateScoringPolicy(
  policy: SectionScoringPolicy,
  path: string,
): Result<SectionScoringPolicy> {
  const issues: EngineIssue[] = [];

  if (typeof policy !== 'object' || policy === null) {
    return fail(issue(path, 'required', 'a scoring policy is required'));
  }

  if (!PARTIAL_CREDIT_POLICIES.includes(policy.partialCredit)) {
    issues.push(
      issue(
        `${path}.partialCredit`,
        'not_allowed',
        `partial credit must be one of: ${PARTIAL_CREDIT_POLICIES.join(', ')}`,
      ),
    );
  }

  const negative = policy.negativeMarking;
  if (typeof negative !== 'object' || negative === null) {
    issues.push(issue(`${path}.negativeMarking`, 'required', 'negative marking settings are required'));
  } else {
    if (negative.override !== null) {
      if (!Number.isFinite(negative.override) || negative.override < 0) {
        issues.push(
          issue(
            `${path}.negativeMarking.override`,
            'out_of_range',
            'the negative-marks override must be 0 or greater (it is applied as a penalty)',
          ),
        );
      }
      if (!negative.enabled) {
        issues.push(
          issue(
            `${path}.negativeMarking.override`,
            'inconsistent',
            'a negative-marks override is set but negative marking is disabled',
          ),
        );
      }
    }
  }

  if (policy.marksOverride !== null) {
    if (!Number.isFinite(policy.marksOverride) || policy.marksOverride <= 0) {
      issues.push(
        issue(`${path}.marksOverride`, 'out_of_range', 'the marks override must be greater than 0'),
      );
    }
  }

  if (issues.length > 0) return fail(...issues);
  return ok(policy);
}

/** Marks one item is worth, applying rule and section overrides in that order. */
export function effectiveMarks(
  defaultMarks: number,
  ruleOverride: number | null,
  sectionOverride: number | null,
): number {
  return ruleOverride ?? sectionOverride ?? defaultMarks;
}

function validateSection(section: SectionBlueprint, index: number): {
  issues: EngineIssue[];
  report: SectionReport | null;
} {
  const path = `sections.${index}`;
  const issues: EngineIssue[] = [];

  if (typeof section.title !== 'string' || section.title.trim().length === 0) {
    issues.push(issue(`${path}.title`, 'required', 'a section title is required'));
  }

  if (!Number.isInteger(section.ord) || section.ord < 1) {
    issues.push(issue(`${path}.ord`, 'out_of_range', 'section order must be 1 or greater'));
  }

  if (section.durationSec !== null) {
    if (!Number.isInteger(section.durationSec) || section.durationSec <= 0) {
      issues.push(
        issue(`${path}.durationSec`, 'out_of_range', 'section duration must be a positive whole number of seconds'),
      );
    }
  }

  const policy = validateScoringPolicy(section.scoringPolicy, `${path}.scoringPolicy`);
  if (!policy.ok) issues.push(...policy.errors);

  if (!Array.isArray(section.rules) || section.rules.length === 0) {
    issues.push(
      issue(`${path}.rules`, 'required', `section "${section.title}" has no questions; add a fixed question or a draw rule`),
    );
    return { issues, report: null };
  }

  let itemCount = 0;
  let maxMarks = 0;
  let fixedCount = 0;
  let drawTotal = 0;
  let poolSize = 0;

  const sectionMarksOverride = section.scoringPolicy?.marksOverride ?? null;

  section.rules.forEach((rule, ruleIndex) => {
    const rulePath = `${path}.rules.${ruleIndex}`;

    if (rule.kind === 'fixed') {
      if (!rule.questionVersionId) {
        issues.push(issue(`${rulePath}.questionVersionId`, 'required', 'a fixed rule needs a question'));
        return;
      }
      if (!Number.isFinite(rule.defaultMarks) || rule.defaultMarks <= 0) {
        issues.push(issue(`${rulePath}.defaultMarks`, 'out_of_range', 'question marks must be greater than 0'));
        return;
      }
      if (rule.marksOverride !== null && (!Number.isFinite(rule.marksOverride) || rule.marksOverride <= 0)) {
        issues.push(issue(`${rulePath}.marksOverride`, 'out_of_range', 'the marks override must be greater than 0'));
        return;
      }
      fixedCount += 1;
      itemCount += 1;
      maxMarks += effectiveMarks(rule.defaultMarks, rule.marksOverride, sectionMarksOverride);
      return;
    }

    if (rule.kind === 'draw') {
      if (!Number.isInteger(rule.drawCount) || rule.drawCount <= 0) {
        issues.push(issue(`${rulePath}.drawCount`, 'out_of_range', 'drawCount must be a positive whole number'));
        return;
      }
      if (!Array.isArray(rule.pool)) {
        issues.push(issue(`${rulePath}.pool`, 'required', 'the candidate pool could not be resolved'));
        return;
      }

      const uniqueKeys = new Set(rule.pool.map((candidate) => candidate.key));
      if (uniqueKeys.size !== rule.pool.length) {
        issues.push(issue(`${rulePath}.pool`, 'duplicate', 'the candidate pool contains the same question twice'));
      }

      // The headline publish check.
      if (rule.drawCount > rule.pool.length) {
        issues.push(
          issue(
            `${rulePath}.drawCount`,
            'out_of_range',
            `draws ${rule.drawCount} questions but the pool resolves to only ${rule.pool.length}`,
          ),
        );
        return;
      }

      poolSize += rule.pool.length;
      drawTotal += rule.drawCount;
      itemCount += rule.drawCount;

      // Every drawable question must be worth the same, or the paper's total
      // marks would depend on which questions a candidate happened to draw.
      const perItemMarks = new Set(
        rule.pool.map((candidate) =>
          effectiveMarks(candidate.defaultMarks, rule.marksOverride, sectionMarksOverride),
        ),
      );
      if (perItemMarks.size > 1) {
        issues.push(
          issue(
            `${rulePath}.pool`,
            'inconsistent',
            `pool questions are worth different marks (${[...perItemMarks].sort((a, b) => a - b).join(', ')}); ` +
              'set a marks override on the rule or the section so every candidate sits the same total',
          ),
        );
        return;
      }

      const [marksEach = 0] = [...perItemMarks];
      if (marksEach <= 0) {
        issues.push(issue(`${rulePath}.pool`, 'out_of_range', 'pool questions must be worth more than 0'));
        return;
      }
      maxMarks += marksEach * rule.drawCount;
      return;
    }

    issues.push(
      issue(`${rulePath}.kind`, 'not_allowed', `unknown rule kind "${String((rule as { kind: string }).kind)}"`),
    );
  });

  return {
    issues,
    report: {
      sectionId: section.id,
      ord: section.ord,
      title: section.title,
      itemCount,
      maxMarks: Math.round(maxMarks * 1000) / 1000,
      fixedCount,
      drawCount: drawTotal,
      poolSize,
    },
  };
}

export function validateExamVersion(blueprint: ExamBlueprint): Result<ExamValidationReport> {
  const issues: EngineIssue[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(blueprint.sections) || blueprint.sections.length === 0) {
    return fail(issue('sections', 'required', 'an exam needs at least one section'));
  }

  const settings = validateSettings(blueprint.settings);
  if (!settings.ok) issues.push(...settings.errors);

  const reports: SectionReport[] = [];
  for (const [index, section] of blueprint.sections.entries()) {
    const result = validateSection(section, index);
    issues.push(...result.issues);
    if (result.report) reports.push(result.report);
  }

  // Section order must be a clean 1..n: a gap or a repeat means the author's
  // intended running order is ambiguous.
  const ords = blueprint.sections.map((section) => section.ord);
  const uniqueOrds = new Set(ords);
  if (uniqueOrds.size !== ords.length) {
    issues.push(issue('sections', 'duplicate', 'two sections share the same order'));
  } else {
    const sorted = [...ords].sort((a, b) => a - b);
    const contiguous = sorted.every((ord, index) => ord === index + 1);
    if (!contiguous) {
      issues.push(
        issue('sections', 'inconsistent', `section order must run 1…${ords.length} with no gaps (got ${sorted.join(', ')})`),
      );
    }
  }

  // A candidate must never meet the same question twice.
  const fixedIds = new Map<string, string>();
  const pooledIds = new Set<string>();
  for (const section of blueprint.sections) {
    for (const rule of section.rules ?? []) {
      if (rule.kind === 'fixed') {
        const seen = fixedIds.get(rule.questionVersionId);
        if (seen) {
          issues.push(
            issue('sections', 'duplicate', `question ${rule.questionVersionId} is used twice (sections "${seen}" and "${section.title}")`),
          );
        } else {
          fixedIds.set(rule.questionVersionId, section.title);
        }
      } else if (rule.kind === 'draw') {
        for (const candidate of rule.pool ?? []) pooledIds.add(candidate.questionVersionId);
      }
    }
  }
  for (const [fixedId, sectionTitle] of fixedIds) {
    if (pooledIds.has(fixedId)) {
      issues.push(
        issue(
          'sections',
          'duplicate',
          `question ${fixedId} is fixed in "${sectionTitle}" and also sits in a draw pool, so a candidate could receive it twice`,
        ),
      );
    }
  }

  // Timing coherence between the exam and its sections.
  const timing = blueprint.settings?.timing;
  if (timing?.mode === 'section') {
    for (const [index, section] of blueprint.sections.entries()) {
      if (section.durationSec === null) {
        issues.push(
          issue(
            `sections.${index}.durationSec`,
            'required',
            `section timing is enabled, so "${section.title}" needs its own duration`,
          ),
        );
      }
    }
  } else if (timing?.mode === 'exam' && timing.totalDurationSec === null) {
    issues.push(
      issue('settings.timing.totalDurationSec', 'required', 'exam timing is enabled, so a total duration is required'),
    );
  }

  /**
   * Pass 10. The cross-cutting ExamMode rules, which only make sense once the
   * settings and the sections are both known: sectional navigation over a single
   * section, and per-section timing with no section clocks.
   *
   * The mode is RESOLVED first rather than read, so this judges the exam that
   * will actually be delivered — `resolveExamMode()` forces `allowBackward` off
   * under linear and re-entry off outside sectional, and an author must not be
   * refused for a contradiction the engine would have corrected anyway.
   */
  const mode = resolveExamMode(blueprint.settings);
  const modeCheck = validateExamModeShape({
    mode,
    sectionCount: blueprint.sections.length,
    timedSectionCount: blueprint.sections.filter(
      (section) => (section.durationSec ?? 0) > 0,
    ).length,
  });
  if (!modeCheck.ok) issues.push(...modeCheck.errors);

  if (timing?.mode === 'exam') {
    const sectionTotal = blueprint.sections.reduce((sum, section) => sum + (section.durationSec ?? 0), 0);
    if (sectionTotal > 0 && timing.totalDurationSec !== null && sectionTotal > timing.totalDurationSec) {
      warnings.push(
        `section durations add up to ${sectionTotal}s, more than the exam's ${timing.totalDurationSec}s; the exam clock will win`,
      );
    }
  }

  const totalItems = reports.reduce((sum, report) => sum + report.itemCount, 0);
  const totalMarks = Math.round(reports.reduce((sum, report) => sum + report.maxMarks, 0) * 1000) / 1000;

  if (issues.length === 0) {
    if (totalItems === 0) {
      issues.push(issue('sections', 'inconsistent', 'the exam resolves to zero questions'));
    }
    if (totalMarks <= 0) {
      issues.push(issue('sections', 'inconsistent', 'the exam resolves to zero marks'));
    }
  }

  // A pool barely larger than the draw gives every candidate nearly the same
  // paper, which defeats the point of drawing.
  for (const report of reports) {
    if (report.drawCount > 0 && report.poolSize > 0 && report.poolSize < report.drawCount * 2) {
      warnings.push(
        `section "${report.title}" draws ${report.drawCount} from a pool of ${report.poolSize}; candidates will see very similar papers`,
      );
    }
  }

  if (issues.length > 0) return fail(...issues);

  return ok({
    examVersionId: blueprint.examVersionId,
    totalItems,
    totalMarks,
    sections: reports.sort((a, b) => a.ord - b.ord),
    warnings,
  });
}
