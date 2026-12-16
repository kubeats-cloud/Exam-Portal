import { describe, expect, it } from 'vitest';
import { canReopen } from '../../integrity/invigilation';
import {
  acceptResponseWrite,
  acceptsWrites,
  applyTransition,
  ATTEMPT_STATUSES,
  canTransition,
  isTerminal,
  nextStatus,
  paletteCounts,
  paletteState,
  PALETTE_STATES,
  submissionSummary,
  TERMINAL_STATUSES,
  type AttemptAction,
} from '../state-machine';
import type { AttemptStatus } from '../../types';

describe('attempt state machine', () => {
  it('knows which statuses are terminal', () => {
    // Pass 8: NEEDS_MANUAL is terminal for WRITES. The sitting is over and the
    // answers are evidence; only the marking is still to come.
    expect(TERMINAL_STATUSES).toEqual([
      'SUBMITTED',
      'AUTO_SUBMITTED',
      'NEEDS_MANUAL',
      'VOIDED',
    ]);
    for (const status of TERMINAL_STATUSES) expect(isTerminal(status)).toBe(true);
    expect(isTerminal('PRECREATED')).toBe(false);
    expect(isTerminal('IN_PROGRESS')).toBe(false);
  });

  it('accepts writes only while IN_PROGRESS', () => {
    for (const status of ATTEMPT_STATUSES) {
      expect(acceptsWrites(status)).toBe(status === 'IN_PROGRESS');
    }
  });

  const allowed: Array<[AttemptStatus, AttemptAction, AttemptStatus]> = [
    ['PRECREATED', 'start', 'IN_PROGRESS'],
    ['IN_PROGRESS', 'submit', 'SUBMITTED'],
    ['IN_PROGRESS', 'timeout', 'AUTO_SUBMITTED'],
    ['IN_PROGRESS', 'invigilator_submit', 'SUBMITTED'],
    ['IN_PROGRESS', 'void', 'VOIDED'],
    ['PRECREATED', 'void', 'VOIDED'],
  ];

  it.each(allowed)('%s --%s--> %s', (from, action, to) => {
    expect(canTransition(from, action)).toBe(true);
    expect(nextStatus(action)).toBe(to);

    const result = applyTransition(from, action);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe(to);
      expect(result.value.alreadyFinal).toBe(false);
    }
  });

  const refused: Array<[AttemptStatus, AttemptAction]> = [
    ['SUBMITTED', 'start'],
    ['AUTO_SUBMITTED', 'start'],
    ['VOIDED', 'start'],
    ['PRECREATED', 'submit'],
    ['PRECREATED', 'timeout'],
  ];

  it.each(refused)('refuses %s --%s-->', (from, action) => {
    expect(canTransition(from, action)).toBe(false);
    const result = applyTransition(from, action);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toContain(`cannot ${action}`);
  });

  /**
   * Starting an attempt that is already IN_PROGRESS is the RESUME path, not an
   * error: a reload, a retry or a double-tap must land the candidate back in
   * their exam with the deadline they already have.
   */
  it('treats start on an IN_PROGRESS attempt as an idempotent resume', () => {
    expect(canTransition('IN_PROGRESS', 'start')).toBe(false);

    const result = applyTransition('IN_PROGRESS', 'start');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('IN_PROGRESS');
      expect(result.value.alreadyFinal).toBe(false);
    }
  });

  /**
   * The property that makes the delayed auto-submit job safe to retry: a
   * finalisation applied to an already-finalised attempt is a successful no-op.
   */
  describe('idempotent finalisation', () => {
    it.each(['submit', 'timeout', 'invigilator_submit'] as AttemptAction[])(
      '%s on an already SUBMITTED attempt is a no-op',
      (action) => {
        const result = applyTransition('SUBMITTED', action);
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.value.status).toBe('SUBMITTED');
          expect(result.value.alreadyFinal).toBe(true);
        }
      },
    );

    it('timeout on an AUTO_SUBMITTED attempt is a no-op', () => {
      const result = applyTransition('AUTO_SUBMITTED', 'timeout');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.alreadyFinal).toBe(true);
    });

    it('a real submit after an auto-submit does not change the status', () => {
      const result = applyTransition('AUTO_SUBMITTED', 'submit');
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.status).toBe('AUTO_SUBMITTED');
    });

    it('reports the submit reason for a fresh transition', () => {
      const submitted = applyTransition('IN_PROGRESS', 'submit');
      if (!submitted.ok) throw new Error('expected ok');
      expect(submitted.value.reason).toBe('user');

      const timedOut = applyTransition('IN_PROGRESS', 'timeout');
      if (!timedOut.ok) throw new Error('expected ok');
      expect(timedOut.value.reason).toBe('timeout');

      const byStaff = applyTransition('IN_PROGRESS', 'invigilator_submit');
      if (!byStaff.ok) throw new Error('expected ok');
      expect(byStaff.value.reason).toBe('invigilator');
    });
  });
});

describe('acceptResponseWrite', () => {
  it('accepts the first write to an item', () => {
    const result = acceptResponseWrite({ status: 'IN_PROGRESS', storedSeq: null, incomingSeq: 1 });
    expect(result.ok).toBe(true);
  });

  it('accepts a strictly higher seq', () => {
    expect(
      acceptResponseWrite({ status: 'IN_PROGRESS', storedSeq: 4, incomingSeq: 5 }).ok,
    ).toBe(true);
  });

  it('refuses an equal seq (a duplicate)', () => {
    const result = acceptResponseWrite({ status: 'IN_PROGRESS', storedSeq: 5, incomingSeq: 5 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('seq');
  });

  it('refuses a lower seq (an out-of-order replay)', () => {
    const result = acceptResponseWrite({ status: 'IN_PROGRESS', storedSeq: 9, incomingSeq: 3 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('newer answer is already saved');
    }
  });

  it('accepts seq 0 as a first write', () => {
    expect(acceptResponseWrite({ status: 'IN_PROGRESS', storedSeq: null, incomingSeq: 0 }).ok).toBe(
      true,
    );
  });

  it.each([-1, 1.5, Number.NaN])('refuses a seq of %p', (incomingSeq) => {
    expect(
      acceptResponseWrite({ status: 'IN_PROGRESS', storedSeq: null, incomingSeq }).ok,
    ).toBe(false);
  });

  it('refuses a write to an attempt that has not started', () => {
    const result = acceptResponseWrite({ status: 'PRECREATED', storedSeq: null, incomingSeq: 1 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toContain('not been started');
  });

  it.each(['SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED'] as AttemptStatus[])(
    'refuses a write to a %s attempt with a clear message',
    (status) => {
      const result = acceptResponseWrite({ status, storedSeq: 1, incomingSeq: 99 });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[0]?.message).toContain('already submitted');
      }
    },
  );
});

/** The five palette states the runner shows, by colour AND shape. */
describe('palette', () => {
  it('has exactly five states', () => {
    expect(PALETTE_STATES).toHaveLength(5);
  });

  it.each([
    ['untouched', { visited: false, answered: false, flagged: false }, 'not_visited'],
    ['seen but blank', { visited: true, answered: false, flagged: false }, 'not_answered'],
    ['answered', { visited: true, answered: true, flagged: false }, 'answered'],
    ['marked, blank', { visited: true, answered: false, flagged: true }, 'marked'],
    ['marked, answered', { visited: true, answered: true, flagged: true }, 'answered_marked'],
  ])('%s → %s', (_label, progress, expected) => {
    expect(paletteState(progress)).toBe(expected);
  });

  it('treats a flag on an unvisited item as marked', () => {
    // Not reachable in the UI, but the function must not lie about it.
    expect(paletteState({ visited: false, answered: false, flagged: true })).toBe('marked');
  });

  it('counts a mixed paper', () => {
    const counts = paletteCounts([
      { visited: false, answered: false, flagged: false },
      { visited: false, answered: false, flagged: false },
      { visited: true, answered: false, flagged: false },
      { visited: true, answered: true, flagged: false },
      { visited: true, answered: true, flagged: false },
      { visited: true, answered: true, flagged: false },
      { visited: true, answered: false, flagged: true },
      { visited: true, answered: true, flagged: true },
    ]);

    expect(counts).toEqual({
      not_visited: 2,
      not_answered: 1,
      answered: 3,
      marked: 1,
      answered_marked: 1,
    });
  });

  it('counts an empty paper as all zeroes', () => {
    expect(paletteCounts([])).toEqual({
      not_visited: 0,
      not_answered: 0,
      answered: 0,
      marked: 0,
      answered_marked: 0,
    });
  });

  it('counts every item exactly once', () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      visited: i % 2 === 0,
      answered: i % 3 === 0,
      flagged: i % 5 === 0,
    }));
    const counts = paletteCounts(items);
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    expect(total).toBe(20);
  });
});

describe('submissionSummary', () => {
  it('summarises what the confirm modal shows', () => {
    const summary = submissionSummary([
      { visited: true, answered: true, flagged: false },
      { visited: true, answered: true, flagged: true },
      { visited: true, answered: false, flagged: true },
      { visited: false, answered: false, flagged: false },
    ]);

    expect(summary).toEqual({ total: 4, answered: 2, unanswered: 2, marked: 2 });
  });

  it('counts a marked-and-answered item as answered', () => {
    const summary = submissionSummary([{ visited: true, answered: true, flagged: true }]);
    expect(summary.answered).toBe(1);
    expect(summary.marked).toBe(1);
  });

  it('handles an untouched paper', () => {
    const summary = submissionSummary([
      { visited: false, answered: false, flagged: false },
      { visited: false, answered: false, flagged: false },
    ]);
    expect(summary).toEqual({ total: 2, answered: 0, unanswered: 2, marked: 0 });
  });
});

/* ---------------------------------------------------------------------------
 * Pass 5: pause, superseded sessions, and the ORDER the refusals come in
 * ------------------------------------------------------------------------- */

describe('acceptResponseWrite — the Pass 5 gates', () => {
  const live = { status: 'IN_PROGRESS' as const, storedSeq: null, incomingSeq: 1 };

  it('refuses a write while an invigilator has the clock stopped', () => {
    const result = acceptResponseWrite({ ...live, paused: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toMatch(/paused/i);
  });

  it('refuses a write from a session a newer one superseded', () => {
    const result = acceptResponseWrite({ ...live, sessionValid: false });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.path).toBe('sessionId');
    expect(result.errors[0]?.message).toMatch(/another window|no longer active/i);
  });

  it('accepts a live write with both gates open', () => {
    expect(acceptResponseWrite({ ...live, paused: false, sessionValid: true }).ok).toBe(true);
  });

  it('treats the gates as absent when they are not supplied — Pass 3 callers', () => {
    // The k6 harness and the integration suite have no browser and no session.
    expect(acceptResponseWrite(live).ok).toBe(true);
  });

  /**
   * ORDER. Once an attempt is finalised, nothing else about it is the reason a
   * write failed: a late write after a timeout must say "already submitted",
   * not "this exam is open in another window". (It said the latter until the
   * Pass 3 timeout E2E caught it.)
   */
  it('a FINALISED attempt answers "already submitted", whatever else is true', () => {
    for (const status of ['SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED'] as const) {
      const result = acceptResponseWrite({
        status,
        storedSeq: null,
        incomingSeq: 1,
        paused: true,
        sessionValid: false,
      });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.errors[0]?.message, status).toMatch(/already submitted/i);
    }
  });

  it('a superseded session on a live attempt is reported before a pause', () => {
    // "Go back to the other window" is something a candidate can act on; a
    // pause resolves itself.
    const result = acceptResponseWrite({ ...live, paused: true, sessionValid: false });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.path).toBe('sessionId');
  });
});

describe('the reopen transition', () => {
  it('is the one edge that leaves a terminal state', () => {
    for (const from of ['SUBMITTED', 'AUTO_SUBMITTED'] as const) {
      const result = applyTransition(from, 'reopen');
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.status).toBe('IN_PROGRESS');
      // A reopen is not a finalisation, so it carries no submit reason.
      expect(result.value.reason).toBeNull();
      expect(result.value.alreadyFinal).toBe(false);
    }
  });

  it('refuses an attempt that was never started', () => {
    expect(applyTransition('PRECREATED', 'reopen').ok).toBe(false);
  });

  /**
   * Reopening an attempt that is ALREADY in progress is the one case where the
   * state machine and the action rule deliberately differ.
   *
   * `applyTransition` sees from === to and reports an idempotent no-op, which is
   * the right answer for a transition engine: nothing needs to change.
   * `canReopen()` — the rule the service and the RPC actually apply — refuses
   * it, because an invigilator pressing "reopen" on a candidate who is sitting
   * the paper has misread the board, and absorbing that silently would hide the
   * mistake rather than correct it.
   */
  it('is a no-op in the transition engine, and a refusal in the action rule', () => {
    const transition = applyTransition('IN_PROGRESS', 'reopen');
    expect(transition.ok).toBe(true);
    if (transition.ok) expect(transition.value.status).toBe('IN_PROGRESS');

    const rule = canReopen({
      status: 'IN_PROGRESS',
      paused: false,
      deadlineAtMs: 0,
      resultReleased: false,
    });
    expect(rule.ok).toBe(false);
  });

  it('integrity_suspend finalises with its own reason', () => {
    const result = applyTransition('IN_PROGRESS', 'integrity_suspend');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe('AUTO_SUBMITTED');
    expect(result.value.reason).toBe('integrity_suspended');
  });

  it('suspending an already-finalised attempt is a no-op, like any finalisation', () => {
    const result = applyTransition('SUBMITTED', 'integrity_suspend');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.alreadyFinal).toBe(true);
  });
});
