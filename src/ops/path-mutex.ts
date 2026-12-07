/**
 * An in-process mutex per note: callers with the same key run one after another, in arrival order. Used by
 * `update` and `link` around resolve + read + `updateNote`, so two gateway calls on one note never race each
 * other into a ConflictError (and a conflict copy). Writers outside this process (Obsidian) are not covered:
 * the store's base-hash check still catches them.
 *
 * - Keys are the canonical vault-relative path, ASCII-lower-cased (NTFS does not distinguish case).
 * - The map holds an entry only while a key is busy: it is dropped once the queue for that key settles, so it never
 *   grows beyond the number of notes being written right now.
 * - Waiting is bounded: a caller waits at most `waitMs` (default 30 s, above the store's 10 s file lock plus
 *   index work) for the holders before it, then fails with StorageError('LOCK_TIMEOUT') and frees its place in
 *   the queue at once. The holder itself is never interrupted (its store calls have their own timeouts).
 */
import { StorageError } from '../storage/errors.js';
import { asciiLower } from './text-util.js';

export type PathMutex = <T>(key: string, fn: () => Promise<T>) => Promise<T>;

const DEFAULT_WAIT_MS = 30_000;

export function createPathMutex(opts: { waitMs?: number } = {}): PathMutex & { size(): number } {
  const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
  const tails = new Map<string, Promise<void>>();

  const run = async <T>(rawKey: string, fn: () => Promise<T>): Promise<T> => {
    const key = asciiLower(rawKey);
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => mine);
    tails.set(key, tail);
    // The entry goes when this place in the queue is really over (holders before it done AND this one
    // released), never earlier: a waiter that timed out must not let later callers skip a running holder.
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    const done = (): void => release();

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        previous,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new StorageError('LOCK_TIMEOUT', 'the note is busy; try again')), waitMs);
        }),
      ]);
    } catch (err) {
      done();
      throw err;
    } finally {
      clearTimeout(timer);
    }
    try {
      return await fn();
    } finally {
      done();
    }
  };
  return Object.assign(run, { size: () => tails.size });
}

/** One mutex per store (= per service), shared by every operation that serialises on note paths (update, link, approve). */
const storeMutexes = new WeakMap<object, PathMutex>();

export function storeMutex(store: object): PathMutex {
  let m = storeMutexes.get(store);
  if (!m) {
    m = createPathMutex();
    storeMutexes.set(store, m);
  }
  return m;
}
