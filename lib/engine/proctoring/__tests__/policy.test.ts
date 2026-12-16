import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROCTORING_SETTINGS,
  MAX_RETENTION_DAYS,
  MAX_SNAPSHOT_INTERVAL_SEC,
  MIN_SNAPSHOT_INTERVAL_SEC,
  normaliseProctoringSettings,
  resolveProctoring,
  validateProctoringSettings,
} from '../index';

/**
 * The policy layer (docs/BUILD-SPEC.md §15.1).
 *
 * Two behaviours are load-bearing and are asserted from several directions:
 *
 *   * **absence captures nothing** — a frozen Pass 2-8 version has no
 *     `proctoring` key, and must read as every switch off;
 *   * **snapshots cannot exist without the consent step** — refused at publish
 *     and, for anything that slipped past publish, neutralised at resolve.
 */

describe('normaliseProctoringSettings', () => {
  it('turns absence into the defaults, which capture nothing', () => {
    for (const absent of [undefined, null, 'nonsense', 42, []]) {
      const settings = normaliseProctoringSettings(absent);
      expect(settings).toEqual(DEFAULT_PROCTORING_SETTINGS);
      expect(settings.identity_check).toBe(false);
      expect(settings.live_snapshots).toBe(false);
    }
  });

  it('accepts the camelCase spellings the rest of settings_jsonb uses', () => {
    const settings = normaliseProctoringSettings({
      identityCheck: true,
      liveSnapshots: true,
      snapshotIntervalSec: 120,
      retentionDays: 7,
      declineAlternative: 'Sit in lab B2.',
      requireIdCard: false,
      requireFace: true,
    });

    expect(settings).toEqual({
      identity_check: true,
      live_snapshots: true,
      snapshot_interval_sec: 120,
      retention_days: 7,
      decline_alternative: 'Sit in lab B2.',
      require_id_card: false,
      require_face: true,
    });
  });

  it('prefers the snake_case key when a payload carries both', () => {
    const settings = normaliseProctoringSettings({
      snapshot_interval_sec: 300,
      snapshotIntervalSec: 60,
    });
    expect(settings.snapshot_interval_sec).toBe(300);
  });

  it('clamps rather than throws, because it reads frozen versions', () => {
    expect(normaliseProctoringSettings({ snapshot_interval_sec: 1 }).snapshot_interval_sec).toBe(
      MIN_SNAPSHOT_INTERVAL_SEC,
    );
    expect(
      normaliseProctoringSettings({ snapshot_interval_sec: 99_999 }).snapshot_interval_sec,
    ).toBe(MAX_SNAPSHOT_INTERVAL_SEC);
    expect(normaliseProctoringSettings({ retention_days: 9_999 }).retention_days).toBe(
      MAX_RETENTION_DAYS,
    );
    expect(normaliseProctoringSettings({ retention_days: -4 }).retention_days).toBe(1);
  });

  it('substitutes the default sentence for a blank alternative', () => {
    const settings = normaliseProctoringSettings({ decline_alternative: '   ' });
    expect(settings.decline_alternative).toBe(DEFAULT_PROCTORING_SETTINGS.decline_alternative);
    expect(settings.decline_alternative.length).toBeGreaterThan(0);
  });
});

describe('validateProctoringSettings', () => {
  it('accepts absence', () => {
    expect(validateProctoringSettings(undefined).ok).toBe(true);
    expect(validateProctoringSettings(null).ok).toBe(true);
  });

  it('accepts a complete, coherent block', () => {
    const result = validateProctoringSettings({
      identity_check: true,
      live_snapshots: true,
      snapshot_interval_sec: 180,
      retention_days: 14,
      decline_alternative: 'Report to the invigilator for a lab machine.',
      require_id_card: true,
      require_face: true,
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ['a non-boolean switch', { identity_check: 'yes' }, 'settings.proctoring.identity_check'],
    [
      'a fractional interval',
      { snapshot_interval_sec: 90.5 },
      'settings.proctoring.snapshot_interval_sec',
    ],
    [
      'an interval below the floor',
      { snapshot_interval_sec: 5 },
      'settings.proctoring.snapshot_interval_sec',
    ],
    [
      'an interval above the ceiling',
      { snapshot_interval_sec: 7200 },
      'settings.proctoring.snapshot_interval_sec',
    ],
    ['retention beyond the ceiling', { retention_days: 365 }, 'settings.proctoring.retention_days'],
    ['retention of zero days', { retention_days: 0 }, 'settings.proctoring.retention_days'],
  ])('refuses %s', (_label, block, path) => {
    const result = validateProctoringSettings(block);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(path);
  });

  it('refuses an interval short enough to be continuous recording', () => {
    const result = validateProctoringSettings({ snapshot_interval_sec: 2 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toMatch(/continuous recording/i);
    }
  });

  it('refuses an identity check with a deliberately blank alternative', () => {
    const result = validateProctoringSettings({
      identity_check: true,
      decline_alternative: '',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain('settings.proctoring.decline_alternative');
      expect(result.errors[0]?.message).toMatch(/not consent/i);
    }
  });

  it('allows a blank alternative when the check is off — there is nothing to decline', () => {
    expect(
      validateProctoringSettings({ identity_check: false, decline_alternative: '' }).ok,
    ).toBe(true);
  });

  it('refuses an identity check that would capture nothing', () => {
    const result = validateProctoringSettings({
      identity_check: true,
      require_id_card: false,
      require_face: false,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain('settings.proctoring.identity_check');
    }
  });

  it('refuses live snapshots without the consent step', () => {
    const result = validateProctoringSettings({
      identity_check: false,
      live_snapshots: true,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain('settings.proctoring.live_snapshots');
      expect(result.errors[0]?.message).toMatch(/never asked/i);
    }
  });
});

describe('resolveProctoring', () => {
  it('reports nothing active for a version that predates this pass', () => {
    const resolved = resolveProctoring(undefined);
    expect(resolved).toEqual({
      active: false,
      identityCheck: false,
      liveSnapshots: false,
      snapshotIntervalSec: null,
      retentionDays: DEFAULT_PROCTORING_SETTINGS.retention_days,
      declineAlternative: DEFAULT_PROCTORING_SETTINGS.decline_alternative,
      requireIdCard: false,
      requireFace: false,
    });
  });

  it('nulls the interval when snapshots are off, so nothing can act on it', () => {
    const resolved = resolveProctoring({
      identity_check: true,
      live_snapshots: false,
      snapshot_interval_sec: 120,
    });
    expect(resolved.identityCheck).toBe(true);
    expect(resolved.liveSnapshots).toBe(false);
    expect(resolved.snapshotIntervalSec).toBeNull();
  });

  /**
   * The fail-closed case. Publish refuses this combination, but a hand-edited
   * row, a restored backup or a future pass that forgets could still present
   * it — and resolution is what reads those.
   */
  it('neutralises snapshots-without-consent even when stored that way', () => {
    const resolved = resolveProctoring({ identity_check: false, live_snapshots: true });
    expect(resolved.liveSnapshots).toBe(false);
    expect(resolved.snapshotIntervalSec).toBeNull();
    expect(resolved.active).toBe(true);
  });

  it('suppresses the per-capture requirements when the check is off', () => {
    const resolved = resolveProctoring({
      identity_check: false,
      require_id_card: true,
      require_face: true,
    });
    expect(resolved.requireIdCard).toBe(false);
    expect(resolved.requireFace).toBe(false);
  });
});
