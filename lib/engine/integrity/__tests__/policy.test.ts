import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INTEGRITY_SETTINGS,
  MAX_WARNINGS_CEILING,
  normaliseIntegritySettings,
  resolveIntegrity,
  validateIntegritySettings,
} from '../index';

describe('normaliseIntegritySettings', () => {
  it('returns the defaults for a version that has no integrity block', () => {
    // Every exam version published in Passes 2-4 is frozen and carries none.
    expect(normaliseIntegritySettings(undefined)).toEqual(DEFAULT_INTEGRITY_SETTINGS);
    expect(normaliseIntegritySettings(null)).toEqual(DEFAULT_INTEGRITY_SETTINGS);
    expect(normaliseIntegritySettings('T1')).toEqual(DEFAULT_INTEGRITY_SETTINGS);
    expect(normaliseIntegritySettings({})).toEqual(DEFAULT_INTEGRITY_SETTINGS);
  });

  it('reads the canonical snake_case shape', () => {
    expect(
      normaliseIntegritySettings({
        fullscreen_required: false,
        max_warnings: 1,
        on_exceed: 'warn_only',
      }),
    ).toEqual({ fullscreen_required: false, max_warnings: 1, on_exceed: 'warn_only' });
  });

  it('accepts the camelCase spellings and normalises them', () => {
    expect(
      normaliseIntegritySettings({
        fullscreenRequired: false,
        maxWarnings: 7,
        onExceed: 'warn_only',
      }),
    ).toEqual({ fullscreen_required: false, max_warnings: 7, on_exceed: 'warn_only' });
  });

  it('prefers the canonical key when both spellings are present', () => {
    expect(
      normaliseIntegritySettings({ max_warnings: 2, maxWarnings: 9 }).max_warnings,
    ).toBe(2);
  });

  it('falls back per field rather than wholesale', () => {
    const settings = normaliseIntegritySettings({ max_warnings: 'three', on_exceed: 'warn_only' });
    expect(settings.max_warnings).toBe(DEFAULT_INTEGRITY_SETTINGS.max_warnings);
    expect(settings.on_exceed).toBe('warn_only');
  });

  it('clamps an absurd allowance rather than trusting it', () => {
    expect(normaliseIntegritySettings({ max_warnings: 10_000 }).max_warnings).toBe(
      MAX_WARNINGS_CEILING,
    );
  });

  it('rejects a negative or fractional allowance', () => {
    expect(normaliseIntegritySettings({ max_warnings: -1 }).max_warnings).toBe(3);
    expect(normaliseIntegritySettings({ max_warnings: 1.5 }).max_warnings).toBe(3);
  });

  it('accepts zero — a legal, strict configuration', () => {
    expect(normaliseIntegritySettings({ max_warnings: 0 }).max_warnings).toBe(0);
  });
});

describe('validateIntegritySettings', () => {
  it('accepts absence', () => {
    expect(validateIntegritySettings(undefined).ok).toBe(true);
    expect(validateIntegritySettings(null).ok).toBe(true);
  });

  it('accepts a well-formed block', () => {
    const result = validateIntegritySettings({
      fullscreen_required: true,
      max_warnings: 3,
      on_exceed: 'suspend_and_submit',
    });
    expect(result.ok).toBe(true);
  });

  it('refuses a non-object', () => {
    const result = validateIntegritySettings(42);
    expect(result.ok).toBe(false);
  });

  it('names every bad field rather than only the first', () => {
    const result = validateIntegritySettings({
      fullscreen_required: 'yes',
      max_warnings: 999,
      on_exceed: 'expel',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.map((e) => e.path).sort()).toEqual([
      'settings.integrity.fullscreen_required',
      'settings.integrity.max_warnings',
      'settings.integrity.on_exceed',
    ]);
  });

  it('refuses a fractional allowance', () => {
    expect(validateIntegritySettings({ max_warnings: 2.5 }).ok).toBe(false);
  });
});

describe('resolveIntegrity', () => {
  it('never enforces anything on a T0 exam', () => {
    const resolved = resolveIntegrity('T0', {
      fullscreen_required: true,
      max_warnings: 1,
      on_exceed: 'suspend_and_submit',
    });
    expect(resolved.enforced).toBe(false);
    // Explicitly: a T0 exam does not take the screen over, whatever is stored.
    expect(resolved.fullscreenRequired).toBe(false);
  });

  it('enforces on T1', () => {
    const resolved = resolveIntegrity('T1', { fullscreen_required: true, max_warnings: 2 });
    expect(resolved).toEqual({
      tier: 'T1',
      enforced: true,
      fullscreenRequired: true,
      maxWarnings: 2,
      onExceed: 'suspend_and_submit',
    });
  });

  it('treats an unknown tier as T0 — the safe end of the lever', () => {
    expect(resolveIntegrity('T9', {}).tier).toBe('T0');
    expect(resolveIntegrity(undefined, {}).enforced).toBe(false);
  });

  it('keeps max_warnings readable even when the tier does not enforce it', () => {
    // Switching an exam from T0 to T1 must change the policy, not the numbers.
    expect(resolveIntegrity('T0', { max_warnings: 5 }).maxWarnings).toBe(5);
  });
});
