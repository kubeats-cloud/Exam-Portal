'use client';

import type { ResponseValue } from '@/lib/contracts';

/**
 * The offline outbox (docs/BUILD-SPEC.md §6 step 3, §10).
 *
 * Every answer is written to IndexedDB **before** it is sent. That ordering is
 * the whole point: if the network drops, the tab crashes or the laptop sleeps
 * mid-exam, the answer is already durable on the device and replays on reconnect.
 * This is the direct fix for the NTA "lost answer" trap the spec calls out.
 *
 * Design notes:
 *   * Keyed by `idempotencyKey`, which the server also enforces as unique — so a
 *     replay of a write that actually landed is recognised, not duplicated.
 *   * One record per (item, seq). A newer answer for the same item supersedes the
 *     older pending one locally, so a candidate changing their mind five times
 *     offline replays once, not five times.
 *   * No dependencies. IndexedDB directly, because the runner must stay small.
 */

const DB_NAME = 'exam-portal-outbox';
const DB_VERSION = 1;
const STORE = 'responses';

export interface OutboxItem {
  /** Primary key. Also the server's idempotency key. */
  idempotencyKey: string;
  attemptId: string;
  attemptItemId: string;
  value: ResponseValue;
  seq: number;
  flagged: boolean;
  visited: boolean;
  /** The device's clock at the moment of answering. Recorded, never trusted. */
  clientTs: string;
  /** Attempts made to send this item, for backoff and for the status chip. */
  tries: number;
  queuedAt: number;
}

/**
 * Where writes live when IndexedDB cannot be used (a private window, a locked-down
 * lab browser). It does not survive a reload, but the write is still SENT: without
 * it, an answer that could not be queued was never sent to the server at all.
 */
const memory = new Map<string, OutboxItem>();

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this browser'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'idempotencyKey' });
        store.createIndex('byAttempt', 'attemptId', { unique: false });
        store.createIndex('byItem', ['attemptId', 'attemptItemId'], { unique: false });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('could not open the outbox'));
  });
}

function tx<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const request = run(transaction.objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('outbox operation failed'));
        transaction.oncomplete = () => db.close();
      }),
  );
}

/** True when this browser can persist the outbox at all. */
export async function outboxAvailable(): Promise<boolean> {
  try {
    const db = await openDb();
    db.close();
    return true;
  } catch {
    return false;
  }
}

/**
 * Queues an answer, superseding any older pending write for the same item.
 *
 * Superseding locally is what keeps a long offline stretch cheap: twenty changes
 * to one question replay as one write, carrying the newest seq.
 */
export async function enqueue(item: OutboxItem): Promise<void> {
  const pending = await pendingForItem(item.attemptId, item.attemptItemId);
  const stale = pending.filter((candidate) => candidate.seq < item.seq);

  try {
    await tx('readwrite', (store) => store.put(item));
  } catch (cause) {
    for (const old of stale) memory.delete(old.idempotencyKey);
    memory.set(item.idempotencyKey, item);
    // Still reported: the caller has to tell the candidate it is not durable.
    throw cause;
  }

  for (const old of stale) {
    await tx('readwrite', (store) => store.delete(old.idempotencyKey)).catch(() => {});
  }
}

export async function remove(idempotencyKey: string): Promise<void> {
  memory.delete(idempotencyKey);
  await tx('readwrite', (store) => store.delete(idempotencyKey)).catch(() => {});
}

export async function markTried(idempotencyKey: string): Promise<void> {
  const held = memory.get(idempotencyKey);
  if (held) memory.set(idempotencyKey, { ...held, tries: held.tries + 1 });

  try {
    const existing = await tx<OutboxItem | undefined>('readonly', (store) =>
      store.get(idempotencyKey),
    );
    if (!existing) return;
    await tx('readwrite', (store) => store.put({ ...existing, tries: existing.tries + 1 }));
  } catch {
    // A failed bookkeeping write must never break the exam.
  }
}

export async function pendingForAttempt(attemptId: string): Promise<OutboxItem[]> {
  let stored: OutboxItem[] = [];
  try {
    stored = await tx<OutboxItem[]>('readonly', (store) => store.getAll());
  } catch {
    // Unusable here; whatever was queued is in `memory`.
  }
  return [...stored, ...memory.values()]
    .filter((item) => item.attemptId === attemptId)
    .sort((a, b) => a.queuedAt - b.queuedAt);
}

async function pendingForItem(attemptId: string, attemptItemId: string): Promise<OutboxItem[]> {
  const all = await pendingForAttempt(attemptId);
  return all.filter((item) => item.attemptItemId === attemptItemId);
}

export async function pendingCount(attemptId: string): Promise<number> {
  return (await pendingForAttempt(attemptId)).length;
}

/** Clears an attempt's queue once it is finalised and nothing more can be saved. */
export async function clearAttempt(attemptId: string): Promise<void> {
  const pending = await pendingForAttempt(attemptId);
  for (const item of pending) await remove(item.idempotencyKey);
}

/**
 * A unique, readable idempotency key.
 *
 * `crypto.randomUUID` where available; otherwise a timestamp plus randomness,
 * because a lab machine on an old browser must still sit the exam.
 */
export function newIdempotencyKey(attemptItemId: string, seq: number): string {
  const unique =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

  return `${attemptItemId.replace(/-/g, '').slice(0, 12)}-${seq}-${unique}`;
}
