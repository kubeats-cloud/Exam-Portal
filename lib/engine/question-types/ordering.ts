import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import { createRng, deriveSeed } from '../draw/rng';
import { canonicalise, shuffle } from '../draw/select';
import type {
  CandidatePresentation,
  CandidateView,
  MatchEntry,
  OrderingKey,
  OrderingPayload,
  OrderingValue,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  ScoringPolicy,
} from '../types';
import {
  mediaTargetIds,
  scoreFromCredit,
  validateEntryList,
  validatePolicy,
  validateQuestionMedia,
  withMedia,
} from './shared';
import { orderingQtiExport } from './qti-fragments';

/**
 * ordering — put a set of items into the correct sequence.
 *
 * ## The item
 *
 * `payload.items` is the set; `answerKey.order` is the correct sequence, given as
 * item ids. The key must be a true permutation of the items: every item exactly
 * once. "Sort these five events" with four of them in the key is a defect, not a
 * harder question.
 *
 * ## Scoring — the partial-credit metric, and why this one
 *
 * The credit fraction is **pairwise concordance** (Kendall's tau, rescaled to
 * [0, 1]): of the N(N−1)/2 unordered pairs of items, the share the candidate put
 * in the correct relative order.
 *
 * The obvious alternative — "how many items are in their correct absolute
 * position" — is the wrong measure for a sequence, and badly so. A candidate who
 * has the whole sequence right but inserts one extra item at the front has
 * displaced every item by one and scores ZERO under absolute position, while
 * having demonstrably understood the ordering. Concordance scores that answer
 * near full marks, which is what any human marker would give it. Concordance
 * also degrades smoothly: one adjacent transposition always costs exactly one
 * pair, wherever in the sequence it happens, so the mark does not depend on
 * where a candidate's single mistake fell.
 *
 * Two properties of the metric that have to be stated rather than discovered:
 *
 *   * **At N = 2 there is one pair, so `partial` collapses to all-or-nothing.**
 *     That is arithmetic, not a bug: with two items there is no such thing as
 *     being partly right.
 *   * **A random permutation scores about 0.5.** Concordance of a shuffle is
 *     symmetric around a half, so under `partial` a candidate who guesses earns
 *     roughly half marks. Where that matters — and on a 1-mark item it usually
 *     does not, while on a 10-mark item it very much does — use
 *     `partial_with_penalty`, under which a guess is worth about
 *     (maxMarks − negativeMarks) / 2, or `none`.
 *
 * Items the candidate never placed take part in no pair: they earn no credit and
 * attract no penalty, exactly as an unmatched prompt does in `matching`.
 *
 *   'none'                  exact sequence → +maxMarks, else −negativeMarks
 *   'partial'               +maxMarks × concordance
 *   'partial_with_penalty'  +maxMarks × concordance − negativeMarks × discordance
 *
 * An unordered (absent, or empty) response scores 0 under every policy.
 *
 * ## Presentation
 *
 * The presented order is shuffled per attempt from the attempt's seed, through
 * the Pass 2 Fisher–Yates. Note what this cannot do: the handler is given no
 * answer key on the candidate path — by construction, `toCandidatePayload`
 * receives a version whose key is null — so it cannot avoid a shuffle that
 * happens to BE the correct order. With N ≥ 4 that is at most a 1-in-24 chance
 * and the item is still answered by the candidate; at N = 2 or 3 an exam that
 * cares should not be using ordering items at all.
 */

export type OrderingDefinition = QuestionDefinition<OrderingPayload, OrderingKey>;
export type OrderingVersion = QuestionVersionLike<OrderingPayload, OrderingKey>;

export const MIN_ORDER_ITEMS = 2;
export const MAX_ORDER_ITEMS = 20;

export function validateOrderingPayload(
  payload: unknown,
  path = 'payload',
): Result<OrderingPayload> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];

  const items = validateEntryList((payload as OrderingPayload).items, `${path}.items`, {
    min: MIN_ORDER_ITEMS,
    max: MAX_ORDER_ITEMS,
  });
  if (!isOk(items)) issues.push(...items.errors);

  const media = validateQuestionMedia(
    payload,
    mediaTargetIds(isOk(items) ? items.value : []),
    `${path}.media`,
  );
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);
  if (!isOk(items) || !isOk(media)) {
    return fail(issue(path, 'invalid_type', 'payload could not be read'));
  }

  return ok(withMedia({ items: items.value }, media.value) as OrderingPayload);
}

export function validateOrderingDefinition(
  definition: OrderingDefinition,
): Result<OrderingDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validateOrderingPayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const order = (definition.answerKey as OrderingKey | undefined)?.order;

  if (!Array.isArray(order)) {
    issues.push(issue('answerKey.order', 'required', 'answerKey.order must be an array'));
  } else if (isOk(payload)) {
    const itemIds = new Set(payload.value.items.map((entry) => entry.id));
    const seen = new Set<string>();

    order.forEach((id, index) => {
      const at = `answerKey.order.${index}`;
      if (typeof id !== 'string' || !itemIds.has(id)) {
        issues.push(issue(at, 'inconsistent', `"${String(id)}" is not one of the items`));
        return;
      }
      if (seen.has(id)) {
        issues.push(issue(at, 'duplicate', `item "${id}" appears twice in the correct order`));
        return;
      }
      seen.add(id);
    });

    for (const id of itemIds) {
      if (!seen.has(id)) {
        issues.push(
          issue('answerKey.order', 'required', `item "${id}" has no place in the correct order`),
        );
      }
    }
  }

  const policy = validatePolicy(
    {
      maxMarks: definition.defaultMarks,
      negativeMarks: definition.negativeMarks,
      partialCredit: 'none',
    },
    'marks',
  );
  if (!isOk(policy)) {
    issues.push(
      ...policy.errors.map((e) =>
        issue(
          e.path.replace('marks.maxMarks', 'defaultMarks').replace('marks.', ''),
          e.code,
          e.message,
        ),
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

export function toOrderingCandidatePayload(
  version: OrderingVersion,
  presentation?: CandidatePresentation,
): Result<CandidateView<OrderingPayload>> {
  const payload = validateOrderingPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  const seed = presentation?.seed;
  const shuffling = presentation?.shuffle === true && seed !== undefined && seed !== null;

  // Canonicalised by id before shuffling, so the order the author or the
  // database supplied cannot influence what the seed produces.
  const items: MatchEntry[] = shuffling
    ? shuffle(
        canonicalise(payload.value.items.map((entry) => ({ key: entry.id, entry }))),
        createRng(deriveSeed(String(seed), `items:${version.id}`)),
      ).map((keyed) => keyed.entry)
    : [...payload.value.items];

  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: withMedia({ items }, payload.value.media),
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateOrderingResponse(value: unknown): Result<OrderingValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const order = (value as { order?: unknown }).order;
  if (order === null || order === undefined) return ok(null);

  if (!Array.isArray(order)) {
    return fail(issue('value.order', 'invalid_type', 'order must be an array'));
  }

  const issues: EngineIssue[] = [];
  const seen = new Set<string>();
  const cleaned: string[] = [];

  order.forEach((id, index) => {
    const at = `value.order.${index}`;
    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(issue(at, 'invalid_type', 'an item id is required'));
      return;
    }
    if (seen.has(id)) {
      issues.push(issue(at, 'duplicate', `item "${id}" appears twice`));
      return;
    }
    seen.add(id);
    cleaned.push(id);
  });

  if (issues.length > 0) return fail(...issues);
  if (cleaned.length === 0) return ok(null);

  return ok({ order: cleaned });
}

/**
 * Pairwise concordance of a submitted sequence against the correct one.
 *
 * Exported because it is the metric a mark scheme has to be able to quote, and
 * because its edges are what the unit table exercises. Returns the share of
 * pairs in the correct relative order, the share in the wrong one, and the pair
 * count — `concordant + discordant < 1` exactly when the candidate left items
 * unplaced.
 *
 * O(N²) over at most 20 items: 190 comparisons, which is nothing beside the
 * clarity of not having to reason about an inversion-counting merge sort.
 */
export function orderingConcordance(
  submitted: readonly string[],
  correct: readonly string[],
): { concordant: number; discordant: number; pairs: number } {
  const rank = new Map<string, number>();
  correct.forEach((id, index) => rank.set(id, index));

  const total = correct.length;
  const pairs = (total * (total - 1)) / 2;
  if (pairs === 0) return { concordant: 0, discordant: 0, pairs: 0 };

  // Only ids the key knows, in the order the candidate placed them. An id the
  // paper never contained takes part in no pair rather than displacing one.
  const placed = submitted.filter((id) => rank.has(id));

  let concordant = 0;
  let discordant = 0;

  for (let i = 0; i < placed.length; i += 1) {
    for (let j = i + 1; j < placed.length; j += 1) {
      const a = rank.get(placed[i] as string) as number;
      const b = rank.get(placed[j] as string) as number;
      if (a < b) concordant += 1;
      else discordant += 1;
    }
  }

  return { concordant: concordant / pairs, discordant: discordant / pairs, pairs };
}

export function gradeOrdering(
  value: OrderingValue,
  answerKey: OrderingKey,
  policy: ScoringPolicy,
): number {
  if (value === null || value.order.length === 0) return 0;

  const correct = answerKey.order ?? [];
  if (correct.length < 2) return 0;

  const { concordant, discordant } = orderingConcordance(value.order, correct);

  /**
   * "Exact" is decided by the SEQUENCE, not by the metric.
   *
   * Concordance reaches 1 only for the correct sequence of all the items, so the
   * two agree — but relying on a float comparison to decide full marks would be
   * one refactor away from a rounding bug awarding full marks for an answer that
   * is merely very good. The sequence check is the honest test.
   */
  const exact =
    value.order.length === correct.length && value.order.every((id, i) => id === correct[i]);

  if (exact) return scoreFromCredit(policy, 1, 0);
  return scoreFromCredit(policy, concordant, discordant);
}

export const orderingHandler: QuestionTypeHandler<
  OrderingPayload,
  OrderingValue,
  OrderingKey,
  OrderingPayload
> = {
  manual: false,
  key: 'ordering',
  validateDefinition: (definition) => validateOrderingDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toOrderingCandidatePayload(version, presentation),
  validateResponse: validateOrderingResponse,
  grade: gradeOrdering,
  toQtiExport: (version) => orderingQtiExport(version),
};
