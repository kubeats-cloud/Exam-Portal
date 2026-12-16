import { describe, expect, it } from 'vitest';
import {
  CLIENT_REPORTABLE_EVENT_TYPES,
  COUNTABLE_EVENT_TYPES,
  INTEGRITY_EVENT_TYPES,
  integrityDecision,
  integrityStateView,
  isClientReportable,
  isCountableEvent,
  isIntegrityEventType,
  resolveIntegrity,
  type IntegrityEventType,
  type ResolvedIntegrity,
} from '../index';

const T1 = (overrides: Partial<ResolvedIntegrity> = {}): ResolvedIntegrity => ({
  ...resolveIntegrity('T1', { max_warnings: 3, on_exceed: 'suspend_and_submit' }),
  ...overrides,
});

describe('event taxonomy', () => {
  it('lists every type exactly once', () => {
    expect(new Set(INTEGRITY_EVENT_TYPES).size).toBe(INTEGRITY_EVENT_TYPES.length);
  });

  it('counts leaving the paper, and only that', () => {
    expect([...COUNTABLE_EVENT_TYPES].sort()).toEqual([
      'fullscreen_exit',
      'visibility_hidden',
      'window_blur',
    ]);
  });

  it('counts the three countable types and nothing else', () => {
    for (const type of INTEGRITY_EVENT_TYPES) {
      expect(isCountableEvent(type)).toBe(COUNTABLE_EVENT_TYPES.includes(type));
    }
  });

  it('returning to fullscreen is compliance, not a breach', () => {
    expect(isCountableEvent('fullscreen_entered')).toBe(false);
  });

  it('never lets a browser claim a server-written type', () => {
    // A client that could post `auto_suspended` or `attempt_reopened` could
    // forge the invigilator's own timeline.
    const serverOnly: IntegrityEventType[] = [
      'auto_suspended',
      'session_superseded',
      'attempt_paused',
      'attempt_resumed',
      'attempt_extended',
      'attempt_reopened',
      'session_claimed',
      'login_locked',
      'login_unlocked',
    ];
    for (const type of serverOnly) expect(isClientReportable(type)).toBe(false);
    for (const type of CLIENT_REPORTABLE_EVENT_TYPES) expect(isClientReportable(type)).toBe(true);
  });

  it('recognises only known types', () => {
    expect(isIntegrityEventType('window_blur')).toBe(true);
    expect(isIntegrityEventType('definitely_cheating')).toBe(false);
    expect(isIntegrityEventType(7)).toBe(false);
    expect(isIntegrityEventType(null)).toBe(false);
  });
});

describe('integrityDecision', () => {
  const decide = (countedEvents: number, integrity = T1(), counted = true) =>
    integrityDecision({ integrity, countedEvents, counted });

  it('warns on each counted event up to the allowance', () => {
    expect(decide(1)).toMatchObject({ action: 'warn', warningNumber: 1, maxWarnings: 3, warningsLeft: 2 });
    expect(decide(2)).toMatchObject({ action: 'warn', warningNumber: 2, warningsLeft: 1 });
    expect(decide(3)).toMatchObject({ action: 'warn', warningNumber: 3, warningsLeft: 0 });
  });

  it('suspends only when the count EXCEEDS the allowance', () => {
    // "Warning 3 of 3" is a warning. The fourth event is the breach.
    expect(decide(3).action).toBe('warn');
    expect(decide(4)).toMatchObject({
      action: 'suspend',
      submitReason: 'integrity_suspended',
      warningsLeft: 0,
    });
  });

  it('stays suspended however far past the line the count goes', () => {
    expect(decide(99).action).toBe('suspend');
  });

  it('does nothing at all on a T0 exam', () => {
    const t0 = resolveIntegrity('T0', { max_warnings: 1 });
    expect(integrityDecision({ integrity: t0, countedEvents: 50, counted: true })).toMatchObject({
      action: 'none',
      submitReason: null,
    });
  });

  it('does nothing for an event that was recorded but not counted', () => {
    // A coalesced duplicate, or an observed-only type such as a blocked copy.
    expect(decide(2, T1(), false)).toMatchObject({ action: 'none', warningNumber: 0 });
    // The count it reports is still the server's.
    expect(decide(2, T1(), false).countedEvents).toBe(2);
  });

  it('warn_only never ends the exam, however high the count climbs', () => {
    const lenient = T1({ onExceed: 'warn_only' });
    expect(decide(4, lenient)).toMatchObject({ action: 'warn', warningNumber: 4, warningsLeft: 0 });
    expect(decide(40, lenient).action).toBe('warn');
  });

  it('with a zero allowance, the first counted event suspends', () => {
    const strict = T1({ maxWarnings: 0 });
    expect(decide(1, strict).action).toBe('suspend');
  });

  it('is a pure function of the count — the same count always decides the same way', () => {
    const integrity = T1();
    for (const n of [0, 1, 2, 3, 4, 5]) {
      expect(integrityDecision({ integrity, countedEvents: n, counted: true })).toEqual(
        integrityDecision({ integrity, countedEvents: n, counted: true }),
      );
    }
  });

  it('a count of zero warns about nothing', () => {
    expect(decide(0)).toMatchObject({ action: 'warn', warningNumber: 0 });
  });

  it('refuses to be told a negative or fractional count', () => {
    expect(decide(-5).countedEvents).toBe(0);
    expect(decide(2.9).countedEvents).toBe(2);
  });
});

describe('integrityStateView', () => {
  it('is what the runner renders on first load', () => {
    expect(integrityStateView(T1(), 2)).toEqual({
      tier: 'T1',
      enforced: true,
      fullscreenRequired: true,
      maxWarnings: 3,
      onExceed: 'suspend_and_submit',
      countedEvents: 2,
      warningsLeft: 1,
    });
  });

  it('never reports a negative number of warnings left', () => {
    expect(integrityStateView(T1(), 9).warningsLeft).toBe(0);
  });
});
