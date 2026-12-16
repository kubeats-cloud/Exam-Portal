import { describe, expect, it } from 'vitest';
import {
  captureAccepted,
  identityGate,
  missingCaptures,
  NO_IDENTITY_STATE,
  proctoringStateView,
  resolveProctoring,
  type IdentityState,
} from '../index';

/**
 * The gate between the consent screen and the clock (docs/BUILD-SPEC.md §15.1).
 *
 * The exit check this file is really about: "a DECLINE routes to the alternative
 * with no capture". That is two assertions, and both are here — the gate sends a
 * decliner to the alternative, and `captureAccepted()` refuses every kind of
 * image for them, so there is no request sequence that captures anyway.
 */

const OFF = resolveProctoring(undefined);
const CHECK_ONLY = resolveProctoring({ identity_check: true });
const CHECK_AND_SNAPSHOTS = resolveProctoring({
  identity_check: true,
  live_snapshots: true,
  snapshot_interval_sec: 120,
  decline_alternative: 'Sit in lab B2 under invigilation.',
});

const captured: IdentityState = {
  consent: 'consented',
  idCardCaptured: true,
  faceCaptured: true,
  verdict: 'pending',
  bypassed: false,
};

describe('identityGate', () => {
  it('lets an unproctored exam start, whatever the identity state says', () => {
    expect(identityGate(OFF, NO_IDENTITY_STATE).allowed).toBe(true);
    expect(identityGate(OFF, { ...captured, verdict: 'rejected' }).allowed).toBe(true);
  });

  it('holds the timer until the candidate has been asked', () => {
    const gate = identityGate(CHECK_ONLY, NO_IDENTITY_STATE);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe('consent_required');
    expect(gate.alternativeApplies).toBe(false);
    expect(gate.missing).toEqual(['id_card', 'face']);
  });

  it('routes a decline to the alternative, and asks for no photographs', () => {
    const gate = identityGate(CHECK_AND_SNAPSHOTS, {
      ...NO_IDENTITY_STATE,
      consent: 'declined',
    });

    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe('consent_declined');
    expect(gate.alternativeApplies).toBe(true);
    expect(gate.message).toBe('Sit in lab B2 under invigilation.');
    // The point: a decliner is never shown a capture list.
    expect(gate.missing).toEqual([]);
  });

  it('asks only for the photographs that are actually outstanding', () => {
    const gate = identityGate(CHECK_ONLY, {
      ...captured,
      faceCaptured: false,
    });
    expect(gate.reason).toBe('capture_required');
    expect(gate.missing).toEqual(['face']);
    expect(gate.message).toMatch(/photograph of yourself/i);
  });

  /**
   * §15.1 puts verification on the invigilator's dashboard, which runs on their
   * clock. Requiring it before the start would hold a hall of candidates at a
   * consent screen waiting for somebody to click.
   */
  it('starts the timer on a PENDING verdict once both photographs exist', () => {
    expect(identityGate(CHECK_ONLY, captured).allowed).toBe(true);
  });

  it('stops the paper on a REJECTED verdict', () => {
    const gate = identityGate(CHECK_ONLY, { ...captured, verdict: 'rejected' });
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toBe('identity_rejected');
    expect(gate.message).toMatch(/speak to them/i);
  });

  it('lets a bypass override everything, including a rejection', () => {
    const bypassed: IdentityState = {
      consent: 'declined',
      idCardCaptured: false,
      faceCaptured: false,
      verdict: 'rejected',
      bypassed: true,
    };
    expect(identityGate(CHECK_AND_SNAPSHOTS, bypassed).allowed).toBe(true);
  });

  it('reports the decline before the missing captures, never the other way round', () => {
    // A candidate who said no must not be asked for photographs again.
    const gate = identityGate(CHECK_ONLY, { ...NO_IDENTITY_STATE, consent: 'declined' });
    expect(gate.reason).toBe('consent_declined');
  });
});

describe('missingCaptures', () => {
  it('wants nothing from an exam that requires nothing', () => {
    expect(missingCaptures(OFF, { idCardCaptured: false, faceCaptured: false })).toEqual([]);
  });

  it('skips a capture the exam has switched off', () => {
    const idOnly = resolveProctoring({ identity_check: true, require_face: false });
    expect(missingCaptures(idOnly, { idCardCaptured: false, faceCaptured: false })).toEqual([
      'id_card',
    ]);
  });
});

describe('captureAccepted', () => {
  it('refuses every kind before consent has been recorded', () => {
    for (const kind of ['id_card', 'face', 'proctor_snapshot'] as const) {
      const verdict = captureAccepted(CHECK_AND_SNAPSHOTS, kind, { consent: null });
      expect(verdict.accepted).toBe(false);
    }
  });

  /** The "never silently capture on decline" rule, as a precondition. */
  it('refuses every kind after a decline', () => {
    for (const kind of ['id_card', 'face', 'proctor_snapshot'] as const) {
      const verdict = captureAccepted(CHECK_AND_SNAPSHOTS, kind, { consent: 'declined' });
      expect(verdict.accepted).toBe(false);
      if (!verdict.accepted) expect(verdict.message).toMatch(/declined/i);
    }
  });

  it('accepts the configured kinds once consent is recorded', () => {
    for (const kind of ['id_card', 'face', 'proctor_snapshot'] as const) {
      expect(captureAccepted(CHECK_AND_SNAPSHOTS, kind, { consent: 'consented' })).toEqual({
        accepted: true,
      });
    }
  });

  it('refuses a snapshot on an exam that only does the identity check', () => {
    const verdict = captureAccepted(CHECK_ONLY, 'proctor_snapshot', { consent: 'consented' });
    expect(verdict.accepted).toBe(false);
    if (!verdict.accepted) expect(verdict.message).toMatch(/does not take snapshots/i);
  });

  it('refuses a kind the exam has switched off', () => {
    const faceOnly = resolveProctoring({ identity_check: true, require_id_card: false });
    const verdict = captureAccepted(faceOnly, 'id_card', { consent: 'consented' });
    expect(verdict.accepted).toBe(false);
  });

  it('refuses everything when the whole module is off', () => {
    expect(captureAccepted(OFF, 'face', { consent: 'consented' }).accepted).toBe(false);
    expect(captureAccepted(OFF, 'proctor_snapshot', { consent: 'consented' }).accepted).toBe(false);
  });
});

describe('proctoringStateView', () => {
  it('carries the gate, so the runner never re-derives it', () => {
    const view = proctoringStateView({
      proctoring: CHECK_AND_SNAPSHOTS,
      state: captured,
      consentAt: '2026-12-16T09:00:00Z',
      capturedAt: '2026-12-16T09:01:00Z',
      verifiedAt: null,
      bypassedAt: null,
      snapshotCount: 3,
      lastSnapshotAt: '2026-12-16T09:05:00Z',
    });

    expect(view.gate.allowed).toBe(true);
    expect(view.snapshotCount).toBe(3);
    expect(view.snapshotIntervalSec).toBe(120);
    expect(view.declineAlternative).toBe('Sit in lab B2 under invigilation.');
  });

  it('never reports a negative snapshot count', () => {
    const view = proctoringStateView({
      proctoring: CHECK_AND_SNAPSHOTS,
      state: NO_IDENTITY_STATE,
      consentAt: null,
      capturedAt: null,
      verifiedAt: null,
      bypassedAt: null,
      snapshotCount: -7,
      lastSnapshotAt: null,
    });
    expect(view.snapshotCount).toBe(0);
  });
});
