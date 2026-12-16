import { fail, issue, ok, type EngineIssue, type Result } from '../result';
import {
  DEFAULT_PROCTORING_SETTINGS,
  MAX_DECLINE_ALTERNATIVE_LENGTH,
  MAX_RETENTION_DAYS,
  MAX_SNAPSHOT_INTERVAL_SEC,
  MIN_RETENTION_DAYS,
  MIN_SNAPSHOT_INTERVAL_SEC,
  type ProctoringSettings,
  type ResolvedProctoring,
} from './types';

/**
 * Reading and validating `exam_versions.settings_jsonb.proctoring`.
 *
 * Pure. Same two-speed shape as the Pass 5 integrity policy, for the same
 * reason: a PUBLISHED exam version is frozen, so every version published in
 * Passes 2–8 carries no `proctoring` block at all and must keep composing
 * papers. Absence is therefore never an error — it normalises to the defaults,
 * and the defaults capture nothing.
 *
 *   normalise…  forgiving. Used when READING a frozen version, possibly years
 *               later, where the only wrong answer is to throw.
 *   validate…   strict. Used at PUBLISH time, where an author typing nonsense
 *               should be told before the version is frozen around it.
 */

function pickFrom(source: Record<string, unknown>, snake: string, camel: string): unknown {
  return source[snake] !== undefined ? source[snake] : source[camel];
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function normaliseProctoringSettings(raw: unknown): ProctoringSettings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_PROCTORING_SETTINGS };

  const source = raw as Record<string, unknown>;
  const pick = (snake: string, camel: string): unknown => pickFrom(source, snake, camel);

  const identity = pick('identity_check', 'identityCheck');
  const snapshots = pick('live_snapshots', 'liveSnapshots');
  const interval = pick('snapshot_interval_sec', 'snapshotIntervalSec');
  const retention = pick('retention_days', 'retentionDays');
  const alternative = pick('decline_alternative', 'declineAlternative');
  const requireIdCard = pick('require_id_card', 'requireIdCard');
  const requireFace = pick('require_face', 'requireFace');

  const trimmedAlternative =
    typeof alternative === 'string' ? alternative.trim().slice(0, MAX_DECLINE_ALTERNATIVE_LENGTH) : '';

  return {
    identity_check:
      typeof identity === 'boolean' ? identity : DEFAULT_PROCTORING_SETTINGS.identity_check,
    live_snapshots:
      typeof snapshots === 'boolean' ? snapshots : DEFAULT_PROCTORING_SETTINGS.live_snapshots,
    snapshot_interval_sec: clampInt(
      interval,
      MIN_SNAPSHOT_INTERVAL_SEC,
      MAX_SNAPSHOT_INTERVAL_SEC,
      DEFAULT_PROCTORING_SETTINGS.snapshot_interval_sec,
    ),
    retention_days: clampInt(
      retention,
      MIN_RETENTION_DAYS,
      MAX_RETENTION_DAYS,
      DEFAULT_PROCTORING_SETTINGS.retention_days,
    ),
    /**
     * An empty alternative falls back to the default SENTENCE, not to an empty
     * string. A consent screen that offers no way out is the one failure mode
     * this whole module exists to avoid, and a frozen version with a blank
     * string must not be able to produce one years after it was published.
     */
    decline_alternative:
      trimmedAlternative.length > 0
        ? trimmedAlternative
        : DEFAULT_PROCTORING_SETTINGS.decline_alternative,
    require_id_card:
      typeof requireIdCard === 'boolean'
        ? requireIdCard
        : DEFAULT_PROCTORING_SETTINGS.require_id_card,
    require_face:
      typeof requireFace === 'boolean' ? requireFace : DEFAULT_PROCTORING_SETTINGS.require_face,
  };
}

/**
 * Publish-time validation.
 *
 * The interesting rules are the three CROSS-field ones at the end. Each of them
 * describes a configuration that is individually well-formed and, taken
 * together, means something nobody would choose on purpose.
 */
export function validateProctoringSettings(
  raw: unknown,
  path = 'settings.proctoring',
): Result<ProctoringSettings> {
  if (raw === undefined || raw === null) return ok({ ...DEFAULT_PROCTORING_SETTINGS });

  if (typeof raw !== 'object') {
    return fail(issue(path, 'invalid_type', 'proctoring settings must be an object'));
  }

  const issues: EngineIssue[] = [];
  const source = raw as Record<string, unknown>;
  const pick = (snake: string, camel: string): unknown => pickFrom(source, snake, camel);

  for (const [snake, camel] of [
    ['identity_check', 'identityCheck'],
    ['live_snapshots', 'liveSnapshots'],
    ['require_id_card', 'requireIdCard'],
    ['require_face', 'requireFace'],
  ] as const) {
    const value = pick(snake, camel);
    if (value !== undefined && typeof value !== 'boolean') {
      issues.push(issue(`${path}.${snake}`, 'invalid_type', 'must be true or false'));
    }
  }

  const interval = pick('snapshot_interval_sec', 'snapshotIntervalSec');
  if (interval !== undefined) {
    if (typeof interval !== 'number' || !Number.isInteger(interval)) {
      issues.push(
        issue(`${path}.snapshot_interval_sec`, 'invalid_type', 'must be a whole number of seconds'),
      );
    } else if (interval < MIN_SNAPSHOT_INTERVAL_SEC || interval > MAX_SNAPSHOT_INTERVAL_SEC) {
      issues.push(
        issue(
          `${path}.snapshot_interval_sec`,
          'out_of_range',
          `must be between ${MIN_SNAPSHOT_INTERVAL_SEC} and ${MAX_SNAPSHOT_INTERVAL_SEC} seconds. ` +
            'A shorter interval is continuous recording with extra steps, which BUILD-SPEC §15.1 ' +
            'rules out.',
        ),
      );
    }
  }

  const retention = pick('retention_days', 'retentionDays');
  if (retention !== undefined) {
    if (typeof retention !== 'number' || !Number.isInteger(retention)) {
      issues.push(issue(`${path}.retention_days`, 'invalid_type', 'must be a whole number of days'));
    } else if (retention < MIN_RETENTION_DAYS || retention > MAX_RETENTION_DAYS) {
      issues.push(
        issue(
          `${path}.retention_days`,
          'out_of_range',
          `must be between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS} days — §15.1 requires ` +
            "short retention, and a year of candidates' photographs is not that.",
        ),
      );
    }
  }

  const alternative = pick('decline_alternative', 'declineAlternative');
  if (alternative !== undefined) {
    if (typeof alternative !== 'string') {
      issues.push(issue(`${path}.decline_alternative`, 'invalid_type', 'must be text'));
    } else if (alternative.length > MAX_DECLINE_ALTERNATIVE_LENGTH) {
      issues.push(
        issue(
          `${path}.decline_alternative`,
          'out_of_range',
          `must be at most ${MAX_DECLINE_ALTERNATIVE_LENGTH} characters`,
        ),
      );
    }
  }

  if (issues.length > 0) return fail(...issues);

  const settings = normaliseProctoringSettings(raw);

  /**
   * A consent request with no stated alternative.
   *
   * Only reachable when the author supplied a blank string — normalisation
   * substitutes the default sentence, so the exam would still be SAFE. It is
   * refused anyway, because an author who typed an empty alternative on purpose
   * meant "there isn't one", and that is the configuration §15.1 and the DPDP
   * Act both forbid. Telling them now is better than silently replacing their
   * intent with ours.
   */
  if (
    settings.identity_check &&
    typeof alternative === 'string' &&
    alternative.trim().length === 0
  ) {
    issues.push(
      issue(
        `${path}.decline_alternative`,
        'required',
        'an identity check must state what a candidate who declines should do instead. ' +
          'Consent with no alternative is not consent (BUILD-SPEC §15.1, DPDP Act 2023).',
      ),
    );
  }

  /** An identity check that asks for neither photograph is a screen, not a check. */
  if (settings.identity_check && !settings.require_id_card && !settings.require_face) {
    issues.push(
      issue(
        `${path}.identity_check`,
        'inconsistent',
        'the identity check is on but neither an ID card nor a face photograph is required, ' +
          'so it would capture nothing. Require at least one, or turn the check off.',
      ),
    );
  }

  /**
   * Snapshots with no consent step.
   *
   * REFUSED, and this is the rule the whole pass turns on. Photographing a
   * candidate during an exam without having asked them first is precisely what
   * §15.1's "explicit consent copy" forbids, and the only place this system asks
   * is the identity-check screen. So live snapshots require the identity check —
   * not because the two are technically coupled (they are deliberately separate
   * switches everywhere else) but because one of them is where the asking
   * happens.
   */
  if (settings.live_snapshots && !settings.identity_check) {
    issues.push(
      issue(
        `${path}.live_snapshots`,
        'inconsistent',
        'live snapshots require the identity check, because that is the screen on which the ' +
          'candidate is told what will be captured and given a non-camera alternative. ' +
          'Photographing somebody who was never asked is not an option this system offers.',
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(settings);
}

/** The settings as they apply, with dependent fields made coherent. */
export function resolveProctoring(rawSettings: unknown): ResolvedProctoring {
  const settings = normaliseProctoringSettings(rawSettings);

  return {
    active: settings.identity_check || settings.live_snapshots,
    identityCheck: settings.identity_check,
    /**
     * Snapshots cannot outlive the consent step even if a stored version says
     * otherwise.
     *
     * `validateProctoringSettings` refuses that combination at publish time, but
     * a version frozen by an earlier pass, hand-edited, or restored from a
     * backup could still carry it — and resolution is the layer that reads those.
     * Failing closed here means "snapshots without consent" cannot be expressed
     * in a ResolvedProctoring at all, so no caller has to remember the rule.
     */
    liveSnapshots: settings.live_snapshots && settings.identity_check,
    snapshotIntervalSec:
      settings.live_snapshots && settings.identity_check ? settings.snapshot_interval_sec : null,
    retentionDays: settings.retention_days,
    declineAlternative: settings.decline_alternative,
    requireIdCard: settings.identity_check && settings.require_id_card,
    requireFace: settings.identity_check && settings.require_face,
  };
}
