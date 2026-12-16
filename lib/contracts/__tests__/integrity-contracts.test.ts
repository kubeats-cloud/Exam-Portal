import { describe, expect, it } from 'vitest';
import {
  CLIENT_REPORTABLE_EVENT_TYPES,
  INTEGRITY_EVENT_TYPES,
  INTEGRITY_ON_EXCEED,
  INVIGILATOR_ACTIONS,
  MAX_EXTENSION_SEC,
  MAX_REOPEN_ALLOWANCE_SEC,
  SUBMIT_REASONS,
} from '@/lib/engine';
import {
  AuditAction,
  ClaimSessionInput,
  ClientIntegrityEventType,
  ExamSettingsInput,
  ExtendAttemptInput,
  IntegrityOnExceed,
  IntegritySettingsInput,
  InvigilatorAction,
  ReopenAttemptInput,
  ReportIntegrityInput,
  SaveResponseInput,
  SubmitReason,
  UnlockLoginInput,
} from '../index';

/**
 * Pass 5 contracts.
 *
 * The first block is the price of keeping Zod's inferred types as unions of
 * literals: the enum members are written out in lib/contracts rather than
 * derived from lib/engine's arrays, so these tests are what stops the two lists
 * drifting apart. Everything after it is the security-relevant half — what the
 * edge refuses to accept at all.
 */

describe('the contract enums match the engine', () => {
  it('submit reasons', () => {
    expect([...SubmitReason.options].sort()).toEqual([...SUBMIT_REASONS].sort());
  });

  it('client-reportable integrity event types', () => {
    expect([...ClientIntegrityEventType.options].sort()).toEqual(
      [...CLIENT_REPORTABLE_EVENT_TYPES].sort(),
    );
  });

  it('on_exceed values', () => {
    expect([...IntegrityOnExceed.options].sort()).toEqual([...INTEGRITY_ON_EXCEED].sort());
  });

  it('invigilator actions', () => {
    expect([...InvigilatorAction.options].sort()).toEqual([...INVIGILATOR_ACTIONS].sort());
  });

  it('every audit action Pass 5 writes is in the queryable vocabulary', () => {
    // The SQL functions write these directly; if the enum does not list them,
    // the admin console cannot filter for them and nobody finds them.
    for (const action of [
      'attempt.integrity_suspend',
      'attempt.session_superseded',
      'attempt.pause',
      'attempt.resume',
      'attempt.extend',
      'attempt.reopen',
      'auth.login_locked',
      'auth.unlock',
    ]) {
      expect(AuditAction.safeParse(action).success, action).toBe(true);
    }
  });
});

describe('ReportIntegrityInput refuses what a browser cannot honestly observe', () => {
  const base = { sessionId: 'session-aaaaaaaa-1111' };

  it('accepts the observable types', () => {
    for (const type of CLIENT_REPORTABLE_EVENT_TYPES) {
      expect(ReportIntegrityInput.safeParse({ ...base, type }).success, type).toBe(true);
    }
  });

  it('REFUSES every server-written type', () => {
    const serverOnly = INTEGRITY_EVENT_TYPES.filter(
      (type) => !(CLIENT_REPORTABLE_EVENT_TYPES as readonly string[]).includes(type),
    );
    expect(serverOnly.length).toBeGreaterThan(5);

    for (const type of serverOnly) {
      expect(
        ReportIntegrityInput.safeParse({ ...base, type }).success,
        `${type} must not be postable by a client`,
      ).toBe(false);
    }
  });

  it('has NO field through which a client could send a count or a verdict', () => {
    // The schema is strict, so any of these makes the whole body invalid. That
    // is the point: the count is the server's and arrives from nowhere else.
    for (const extra of [
      { countedEvents: 0 },
      { warningNumber: 1 },
      { counted: false },
      { action: 'none' },
      { maxWarnings: 99 },
    ]) {
      expect(
        ReportIntegrityInput.safeParse({ ...base, type: 'window_blur', ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
  });

  it('bounds the free-form detail', () => {
    expect(
      ReportIntegrityInput.safeParse({
        ...base,
        type: 'window_blur',
        detail: { visibilityState: 'hidden' },
      }).success,
    ).toBe(true);

    expect(
      ReportIntegrityInput.safeParse({
        ...base,
        type: 'window_blur',
        detail: { note: 'x'.repeat(500) },
      }).success,
    ).toBe(false);
  });
});

describe('session ids', () => {
  it('accepts an opaque, unguessable id', () => {
    expect(
      ClaimSessionInput.safeParse({ sessionId: '0f6c6c3e-7d6e-4e55-bb90-9f0e6a1d2c34' }).success,
    ).toBe(true);
  });

  it('refuses one short enough to guess, or long enough to be a payload', () => {
    expect(ClaimSessionInput.safeParse({ sessionId: 'abc' }).success).toBe(false);
    expect(ClaimSessionInput.safeParse({ sessionId: 'x'.repeat(200) }).success).toBe(false);
  });

  it('refuses characters that are not part of an identifier', () => {
    expect(ClaimSessionInput.safeParse({ sessionId: "sess'; drop--" }).success).toBe(false);
  });

  it('is optional on a response save — Pass 3 clients have none', () => {
    const parsed = SaveResponseInput.safeParse({
      value: { selectedOptionId: 'A' },
      seq: 1,
      idempotencyKey: 'abcdefgh',
    });
    expect(parsed.success).toBe(true);
  });
});

describe('invigilator action inputs', () => {
  it('bounds an extension to the engine\'s ceiling', () => {
    expect(ExtendAttemptInput.safeParse({ extraSec: MAX_EXTENSION_SEC }).success).toBe(true);
    expect(ExtendAttemptInput.safeParse({ extraSec: MAX_EXTENSION_SEC + 1 }).success).toBe(false);
    expect(ExtendAttemptInput.safeParse({ extraSec: 0 }).success).toBe(false);
    expect(ExtendAttemptInput.safeParse({ extraSec: -60 }).success).toBe(false);
  });

  it('defaults a reopen allowance rather than leaving it unset', () => {
    expect(ReopenAttemptInput.parse({}).allowanceSec).toBe(900);
    expect(
      ReopenAttemptInput.safeParse({ allowanceSec: MAX_REOPEN_ALLOWANCE_SEC + 1 }).success,
    ).toBe(false);
  });

  it('every action takes a reason, defaulted to empty but never absent', () => {
    expect(ExtendAttemptInput.parse({ extraSec: 60 }).reason).toBe('');
    expect(
      UnlockLoginInput.parse({ userId: '0f6c6c3e-7d6e-4e55-bb90-9f0e6a1d2c34' }).reason,
    ).toBe('');
  });

  it('refuses an unknown field rather than ignoring it', () => {
    expect(
      ExtendAttemptInput.safeParse({ extraSec: 60, allowanceSec: 99_999 }).success,
    ).toBe(false);
  });
});

describe('integrity settings on an exam version', () => {
  it('defaults when the block is absent — every pre-Pass-5 version has none', () => {
    const settings = ExamSettingsInput.parse({
      timing: {},
      navigation: {},
      feedback: {},
      shuffle: {},
    });
    expect(settings.integrity).toEqual({
      fullscreen_required: true,
      max_warnings: 3,
      on_exceed: 'suspend_and_submit',
    });
  });

  it('folds the camelCase spellings into the stored shape', () => {
    expect(
      IntegritySettingsInput.parse({
        fullscreenRequired: false,
        maxWarnings: 5,
        onExceed: 'warn_only',
      }),
    ).toEqual({ fullscreen_required: false, max_warnings: 5, on_exceed: 'warn_only' });
  });

  it('refuses a nonsense allowance', () => {
    expect(IntegritySettingsInput.safeParse({ max_warnings: -1 }).success).toBe(false);
    expect(IntegritySettingsInput.safeParse({ max_warnings: 2.5 }).success).toBe(false);
    expect(IntegritySettingsInput.safeParse({ on_exceed: 'expel' }).success).toBe(false);
  });
});
