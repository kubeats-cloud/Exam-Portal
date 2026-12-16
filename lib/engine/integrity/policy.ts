import { fail, issue, ok, type EngineIssue, type Result } from '../result';
import {
  DEFAULT_INTEGRITY_SETTINGS,
  INTEGRITY_ON_EXCEED,
  MAX_WARNINGS_CEILING,
  type IntegrityOnExceed,
  type IntegritySettings,
  type ResolvedIntegrity,
} from './types';

/**
 * Reading and validating `exam_versions.settings_jsonb.integrity`.
 *
 * Pure. The hard constraint on everything here is that a PUBLISHED exam version
 * is frozen: versions published in Passes 2-4 carry no `integrity` block at all,
 * and they must keep working. So absence is never an error — it resolves to the
 * defaults, and the TIER decides whether any of it is enforced.
 */

/**
 * Normalises whatever is stored into the canonical snake_case shape.
 *
 * Accepts the camelCase spellings too (`fullscreenRequired`, `maxWarnings`,
 * `onExceed`), because that is how the rest of `settings_jsonb` is spelled and a
 * hand-written integration or an older client will reach for it. Accepting both
 * at the edge is cheap; storing both would mean every reader had to know both.
 */
export function normaliseIntegritySettings(raw: unknown): IntegritySettings {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULT_INTEGRITY_SETTINGS };

  const source = raw as Record<string, unknown>;
  const pick = (snake: string, camel: string): unknown =>
    source[snake] !== undefined ? source[snake] : source[camel];

  const fullscreen = pick('fullscreen_required', 'fullscreenRequired');
  const warnings = pick('max_warnings', 'maxWarnings');
  const onExceed = pick('on_exceed', 'onExceed');

  return {
    fullscreen_required:
      typeof fullscreen === 'boolean'
        ? fullscreen
        : DEFAULT_INTEGRITY_SETTINGS.fullscreen_required,
    max_warnings:
      typeof warnings === 'number' && Number.isInteger(warnings) && warnings >= 0
        ? Math.min(warnings, MAX_WARNINGS_CEILING)
        : DEFAULT_INTEGRITY_SETTINGS.max_warnings,
    on_exceed: isOnExceed(onExceed) ? onExceed : DEFAULT_INTEGRITY_SETTINGS.on_exceed,
  };
}

function isOnExceed(value: unknown): value is IntegrityOnExceed {
  return typeof value === 'string' && (INTEGRITY_ON_EXCEED as readonly string[]).includes(value);
}

/**
 * Publish-time validation. Strict, where normalisation is forgiving: an author
 * typing nonsense into the builder should be told, while a frozen version read
 * back years later should still render.
 */
export function validateIntegritySettings(
  raw: unknown,
  path = 'settings.integrity',
): Result<IntegritySettings> {
  if (raw === undefined || raw === null) return ok({ ...DEFAULT_INTEGRITY_SETTINGS });

  if (typeof raw !== 'object') {
    return fail(issue(path, 'invalid_type', 'integrity settings must be an object'));
  }

  const issues: EngineIssue[] = [];
  const source = raw as Record<string, unknown>;
  const pick = (snake: string, camel: string): unknown =>
    source[snake] !== undefined ? source[snake] : source[camel];

  const fullscreen = pick('fullscreen_required', 'fullscreenRequired');
  if (fullscreen !== undefined && typeof fullscreen !== 'boolean') {
    issues.push(issue(`${path}.fullscreen_required`, 'invalid_type', 'must be true or false'));
  }

  const warnings = pick('max_warnings', 'maxWarnings');
  if (warnings !== undefined) {
    if (typeof warnings !== 'number' || !Number.isInteger(warnings)) {
      issues.push(issue(`${path}.max_warnings`, 'invalid_type', 'must be a whole number'));
    } else if (warnings < 0 || warnings > MAX_WARNINGS_CEILING) {
      issues.push(
        issue(
          `${path}.max_warnings`,
          'out_of_range',
          `must be between 0 and ${MAX_WARNINGS_CEILING}`,
        ),
      );
    }
  }

  const onExceed = pick('on_exceed', 'onExceed');
  if (onExceed !== undefined && !isOnExceed(onExceed)) {
    issues.push(
      issue(
        `${path}.on_exceed`,
        'not_allowed',
        `must be one of: ${INTEGRITY_ON_EXCEED.join(', ')}`,
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(normaliseIntegritySettings(raw));
}

/**
 * The settings as they actually apply, given the exam's tier.
 *
 * T0 records but never acts (§14: tier T0 is randomisation only). T1 is where
 * fullscreen, the warning count and the suspension live. Keeping the tier out of
 * every call site — and out of the migration — means a single place decides
 * "does this exam enforce integrity at all".
 */
export function resolveIntegrity(
  tier: unknown,
  rawSettings: unknown,
): ResolvedIntegrity {
  const settings = normaliseIntegritySettings(rawSettings);
  const resolvedTier: 'T0' | 'T1' = tier === 'T1' ? 'T1' : 'T0';
  const enforced = resolvedTier === 'T1';

  return {
    tier: resolvedTier,
    enforced,
    // A T0 exam never takes the screen over.
    fullscreenRequired: enforced && settings.fullscreen_required,
    maxWarnings: settings.max_warnings,
    onExceed: settings.on_exceed,
  };
}
