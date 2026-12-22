import 'server-only';

import { randomInt } from 'node:crypto';
import { TEMP_PASSWORD_LENGTH } from '@/lib/contracts';

/**
 * Temporary passwords for provisioned candidates (parity backlog §E #1).
 *
 * ## Why this is its own module
 *
 * It is the one place in the portal that mints a credential, so it is the one
 * place worth looking at when somebody asks how strong they are. Everything
 * else about provisioning is plumbing.
 *
 * ## The alphabet
 *
 * 56 characters, with `0 O o 1 l I` removed. A temporary password is READ —
 * off a printed list, out of a CSV, over a telephone to a candidate who has
 * lost it — and `l` against `1` in a sans-serif font is a support call. The
 * cost is about a fifth of a bit per character, which 14 characters absorbs
 * without noticing: ~81 bits, against a login throttle (Pass 5) that locks the
 * (account, IP) pair long before an attacker reaches a millionth of that.
 *
 * Punctuation is deliberately absent for the same reason — a `|` that a
 * spreadsheet or a terminal eats is a credential that silently does not work.
 *
 * ## Why the composition is guaranteed rather than hoped for
 *
 * The auth server's own policy here is `lower_upper_letters_digits` with a
 * minimum of 8. A uniformly random 14-character draw satisfies it virtually
 * always — and "virtually always" means that roughly one provisioning run in
 * ten thousand would have one account refused by the auth server, reported as
 * a failed row, for no reason an administrator could act on. So one character
 * of each class is placed deliberately and the result is shuffled.
 *
 * ## Where the output goes
 *
 * Into the HTTP response of the creation, once. It is not written to any table,
 * not put on a queue and not logged; `lib/services/candidates/index.ts` is the
 * only caller and its header says the same thing. A lost password is a reset,
 * not a lookup.
 */

const LOWER = 'abcdefghijkmnpqrstuvwxyz'; // no l, no o
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I, no O
const DIGITS = '23456789'; //                 no 0, no 1
const ALPHABET = `${LOWER}${UPPER}${DIGITS}`;

/** One character, uniformly, from `source`. `randomInt` is rejection-sampled. */
function pick(source: string): string {
  return source[randomInt(source.length)] as string;
}

/**
 * A temporary password.
 *
 * `randomInt` (not `Math.random`) because this is a credential: the global PRNG
 * is seeded per process and predictable from its own output, and a batch of two
 * hundred passwords is exactly the sample size that makes that matter.
 */
export function generateTempPassword(length: number = TEMP_PASSWORD_LENGTH): string {
  const size = Math.max(10, length);

  const characters = [pick(LOWER), pick(UPPER), pick(DIGITS)];
  while (characters.length < size) characters.push(pick(ALPHABET));

  // Fisher–Yates, so the guaranteed three are not always in positions 0-2.
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const swap = randomInt(index + 1);
    const held = characters[index] as string;
    characters[index] = characters[swap] as string;
    characters[swap] = held;
  }

  return characters.join('');
}
