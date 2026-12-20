import { fail, issue, ok, type Result } from '../result';
import { sectionAcceptsWrites, sectionStatus } from './sections';
import type {
  NavigationDecision,
  PositionProgress,
  ResolvedExamMode,
  SectionRuntime,
} from './types';

/**
 * The navigation strategies - which question a candidate may open, and which
 * answer they may still change.
 *
 * Two questions, and they are NOT the same question:
 *
 *   `canNavigateTo()`   may the cursor move there? Asked by the runner, from
 *                       client-held progress, to decide what to disable. It is
 *                       allowed to be a little more generous than the server.
 *   `acceptItemWrite()` may this answer be written? Asked by the SERVER, from
 *                       the responses table and the section rows, and restated
 *                       in `save_response()` so that a crafted client cannot
 *                       simply not ask. This is the one that is authoritative.
 *
 * Keeping them apart matters because they are answered from different evidence.
 * "Has this candidate visited question 7" is a client assertion the server
 * records but cannot verify; "has this candidate ANSWERED question 7" is a row.
 * So the UI rule may use `visited`, and the server rule uses only what is
 * written down - see `acceptLinearWrite()` for why that is sufficient.
 */

/** The highest position the candidate has reached. 0 when they have reached none. */
export function navigationFrontier(progress: readonly PositionProgress[]): number {
  let frontier = 0;
  for (const item of progress) {
    if (item.visited || item.answered) frontier = Math.max(frontier, item.position);
  }
  return frontier;
}

/**
 * Positions that LINEAR navigation has closed.
 *
 * The rule, exactly as the brief states it: "no going back to an answered
 * question". So a position is closed when it is answered AND the candidate has
 * moved past it. A SKIPPED question is not closed - a candidate who left
 * question 3 blank may come back to it, which is the behaviour every linear
 * paper in the field has and the one candidates expect.
 */
export function linearClosedPositions(progress: readonly PositionProgress[]): number[] {
  const frontier = navigationFrontier(progress);
  return progress
    .filter((item) => item.answered && item.position < frontier)
    .map((item) => item.position)
    .sort((a, b) => a - b);
}

/** Which section an item's position belongs to, or null. */
export function sectionOfPosition(
  sections: readonly SectionRuntime[],
  position: number,
): SectionRuntime | null {
  return sections.find((section) => section.positions.includes(position)) ?? null;
}

/**
 * May the cursor move to this position?
 *
 * Returns the REASON and a sentence, because a disabled button with no
 * explanation is the single most common way an exam interface loses a
 * candidate's trust. The sentences are here rather than in the component for the
 * usual reason: they are part of the rule, and they are tested.
 */
export function canNavigateTo(input: {
  mode: ResolvedExamMode;
  /** Where the cursor is now, 1-based. */
  from: number;
  /** Where it would go, 1-based. */
  to: number;
  totalItems: number;
  progress: readonly PositionProgress[];
  sections: readonly SectionRuntime[];
  graceSec: number;
  nowMs: number;
}): NavigationDecision {
  const { mode, from, to, totalItems, progress, sections, graceSec, nowMs } = input;

  if (!Number.isInteger(to) || to < 1 || to > totalItems) {
    return {
      allowed: false,
      reason: 'out_of_range',
      message: 'That question is not part of this paper.',
    };
  }

  if (to === from) return { allowed: true };

  /**
   * SECTIONS FIRST, because a locked section is a harder fact than a closed
   * question: under sectional navigation every question in a finished section is
   * unreachable, and telling the candidate "you have already answered that one"
   * would be true and useless. Pass 5's rule that refusal order is part of the
   * message.
   */
  const targetSection = sectionOfPosition(sections, to);
  if (targetSection) {
    const status = sectionStatus(targetSection, graceSec, nowMs);
    if (status === 'locked' || status === 'expired') {
      return {
        allowed: false,
        reason: 'section_locked',
        message:
          status === 'expired' || targetSection.lockReason === 'expired'
            ? `The time for "${targetSection.title}" has ended.`
            : `"${targetSection.title}" has been completed and cannot be reopened.`,
      };
    }

    if (mode.navigation === 'sectional') {
      const currentSection = sectionOfPosition(sections, from);
      if (
        currentSection &&
        currentSection.sectionId !== targetSection.sectionId &&
        sectionStatus(currentSection, graceSec, nowMs) === 'active'
      ) {
        /**
         * Moving between sections under sectional navigation is not a
         * navigation - it is an ACT, with a consequence (the section being left
         * locks). It goes through `enterSection`, which asks the candidate to
         * confirm and then records the transition server-side. Refusing it here
         * is what stops the palette quietly performing it.
         */
        return {
          allowed: false,
          reason: 'section_not_reachable',
          message: `Finish "${currentSection.title}" before moving to "${targetSection.title}".`,
        };
      }
    }
  }

  // Forward movement is never refused by a navigation mode. Only a locked or
  // unreachable section stops it, and both were asked about above.
  if (to > from) return { allowed: true };

  /**
   * BACKWARD. Under `linear` the question is which answers are closed, not
   * whether the cursor may move: a skipped question stays open, so a candidate
   * can return to it. Under any other mode that withholds `allowBackward`, going
   * back is simply refused.
   */
  if (mode.navigation === 'linear') {
    if (linearClosedPositions(progress).includes(to)) {
      return {
        allowed: false,
        reason: 'backward_closed',
        message:
          'You have already answered that question and moved on. This paper does not allow ' +
          'changing an answer you have left behind.',
      };
    }
    return { allowed: true };
  }

  if (!mode.allowBackward) {
    return {
      allowed: false,
      reason: 'backward_closed',
      message: 'This paper does not allow going back to an earlier question.',
    };
  }

  return { allowed: true };
}

/**
 * The server's rule for LINEAR: may this answer still be written?
 *
 * Derived from the responses table alone, which is what makes it enforceable.
 * An answer is closed once a LATER question has been answered - at that point
 * the candidate has demonstrably moved on, and "going back to an answered
 * question" is exactly what the write would be.
 *
 * It deliberately does not use `visited`. That flag is a client assertion the
 * save path records, so a crafted client could simply never set it and unlock
 * its own past; the set of answered positions cannot be understated the same way
 * without the candidate also giving up the answers.
 *
 * The consequence is that the server is slightly MORE permissive than the
 * runner: a candidate who answers question 1, walks forward to question 9
 * without answering anything, and then fixes question 1 is refused by the
 * interface and accepted by the server. That is the right way round. The
 * guarantee a linear paper actually makes is "you cannot revise an answer once
 * you have answered later material", and that is what is enforced; a stricter
 * server rule would have to trust a flag the candidate controls.
 */
export function acceptLinearWrite(input: {
  position: number;
  /** Positions that currently hold an answer, from `responses`. */
  answeredPositions: readonly number[];
}): Result<{ accept: true }> {
  const { position, answeredPositions } = input;

  const alreadyAnswered = answeredPositions.includes(position);
  if (!alreadyAnswered) return ok({ accept: true });

  const hasLaterAnswer = answeredPositions.some((answered) => answered > position);
  if (!hasLaterAnswer) return ok({ accept: true });

  return fail(
    issue(
      'position',
      'not_allowed',
      'this paper is answered in order; an answer cannot be changed once a later question has been answered',
    ),
  );
}

/**
 * The SECTION half of the write rule: is this position's section still open?
 *
 * Separate from the linear half because the two are answered from different
 * inputs, and the delivery path can afford them at different prices. This one
 * needs nothing but the section rows the candidate can already read, so the save
 * endpoint applies it from one indexed query; the linear one needs the exam's
 * MODE, which lives in a frozen settings blob no candidate may read.
 */
export function acceptSectionWrite(input: {
  position: number;
  sections: readonly SectionRuntime[];
  graceSec: number;
  nowMs: number;
}): Result<{ accept: true }> {
  const { position, sections, graceSec, nowMs } = input;

  const section = sectionOfPosition(sections, position);
  if (!section || sectionAcceptsWrites(section, graceSec, nowMs)) return ok({ accept: true });

  const status = sectionStatus(section, graceSec, nowMs);
  return fail(
    issue(
      'sectionId',
      'not_allowed',
      status === 'expired' || section.lockReason === 'expired'
        ? `the time for "${section.title}" has ended; answers in it can no longer be saved`
        : `"${section.title}" has been completed and can no longer be changed`,
    ),
  );
}

/**
 * The server's whole rule for one response write: section first, then linear.
 *
 * This is where the rule is WRITTEN DOWN, and `save_response()` in migration
 * 0013 is its mirror — the Pass 3 discipline that a delivery rule is enforced in
 * the service AND in the database.
 *
 * The two halves are applied at different places on the live path, deliberately:
 *
 *   * the SECTION half runs in `saveResponse()`, from one indexed read of rows
 *     the candidate can see, so the runner gets a sentence it can show;
 *   * the LINEAR half runs only in the database, because deciding it needs the
 *     exam's navigation mode (a frozen settings blob no candidate may read) and
 *     the set of answered positions — a second round trip on the hottest path in
 *     the system, to produce the sentence `save_response()` already returns
 *     verbatim (Pass 8: do not flatten a distinct refusal).
 *
 * Section first is the order a candidate needs: a closed section makes "you have
 * already answered that" true and useless.
 */
export function acceptItemWrite(input: {
  mode: ResolvedExamMode;
  position: number;
  sections: readonly SectionRuntime[];
  answeredPositions: readonly number[];
  graceSec: number;
  nowMs: number;
}): Result<{ accept: true }> {
  const { mode, position, sections, answeredPositions, graceSec, nowMs } = input;

  const section = acceptSectionWrite({ position, sections, graceSec, nowMs });
  if (!section.ok) return section;

  if (mode.navigation === 'linear') {
    return acceptLinearWrite({ position, answeredPositions });
  }

  return ok({ accept: true });
}

/**
 * The positions a candidate may still reach, for the palette.
 *
 * The palette shows every question of the paper - hiding them would hide how
 * long the paper is - but a position in a locked section, or closed by linear
 * navigation, is rendered as unreachable rather than as a destination. The
 * component asks this; it does not work it out.
 */
export function reachablePositions(input: {
  mode: ResolvedExamMode;
  totalItems: number;
  from: number;
  progress: readonly PositionProgress[];
  sections: readonly SectionRuntime[];
  graceSec: number;
  nowMs: number;
}): boolean[] {
  const reachable: boolean[] = [];
  for (let position = 1; position <= input.totalItems; position += 1) {
    reachable.push(canNavigateTo({ ...input, to: position }).allowed);
  }
  return reachable;
}
