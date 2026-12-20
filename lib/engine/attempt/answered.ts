/**
 * "Is this stored value an answer?" — one definition, for every question type.
 *
 * It was previously spelled out inside the runner's hook, where it covered the
 * three Pass 1 shapes and silently answered `false` for everything Passes 7 and
 * 8 added: a matching grid, an ordering, an essay and an uploaded file all read
 * as unanswered, so the palette showed them blank and the submit summary
 * undercounted them.
 *
 * It moves here because Pass 10 makes it a RULE rather than a cosmetic: linear
 * navigation closes a question once it has been answered, so "answered" now
 * decides whether a write is accepted. `app.response_is_answered()` in migration
 * 0013 restates this in SQL — the server cannot ask TypeScript — and
 * tests/integration/navigation-timing.test.ts asserts the two agree shape by
 * shape.
 *
 * A CLEARED answer is not an answer. `{ selectedOptionId: null }` and
 * `{ pairs: [{ promptId: 'p1', targetId: null }] }` are both deliberate
 * clearings that the save path records (Pass 7: "a cleared answer is a SAVED
 * act"), and both must read as unanswered afterwards — otherwise clearing a
 * question under linear navigation would lock it with nothing in it.
 */

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function nonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

export function isAnsweredValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value !== 'object') return false;

  const record = value as Record<string, unknown>;

  // mcq_single / true_false
  if ('selectedOptionId' in record) return nonEmptyString(record.selectedOptionId);

  // mcq_multi
  if ('selectedOptionIds' in record) {
    return (
      Array.isArray(record.selectedOptionIds) &&
      record.selectedOptionIds.some((id) => nonEmptyString(id))
    );
  }

  // numeric — 0 is an answer, '' and null are not.
  if ('value' in record) {
    const inner = record.value;
    if (typeof inner === 'number') return Number.isFinite(inner);
    return nonEmptyString(inner);
  }

  // matching — at least one prompt actually paired.
  if ('pairs' in record) {
    return (
      Array.isArray(record.pairs) &&
      record.pairs.some(
        (pair) =>
          typeof pair === 'object' &&
          pair !== null &&
          nonEmptyString((pair as Record<string, unknown>).targetId),
      )
    );
  }

  // ordering
  if ('order' in record) return nonEmptyArray(record.order);

  // essay
  if ('text' in record) return nonEmptyString(record.text);

  // file_upload / photo_upload
  if ('artifactIds' in record) return nonEmptyArray(record.artifactIds);

  return false;
}
