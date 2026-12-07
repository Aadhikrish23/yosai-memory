import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StorageError } from './errors.js';
import { sha256Hex } from './hash.js';

export interface LockOptions {
  /** Give up acquiring after this many ms with LOCK_TIMEOUT. Default 10000. */
  timeoutMs?: number;
  /** Age after which an unreadable/garbled lock file may be taken over. Default 60000. */
  staleMs?: number;
  /** Poll interval in ms while waiting (plus up to 50% random jitter). Default 25. */
  retryMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 60_000;
const DEFAULT_RETRY_MS = 25;

/** Error codes Windows produces when another program has the file open. */
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function errCode(err: unknown): string | undefined {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normaliseKey(key: string): string {
  const slashed = key.replaceAll('\\', '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

interface LockInfo {
  pid: number;
  token: string;
}

/** Parses lock file text; undefined when it is empty, partial or not a lock we wrote. */
function parseLock(text: string): LockInfo | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) return undefined;
    const { pid, token } = value as { pid?: unknown; token?: unknown };
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined;
    if (typeof token !== 'string' || token === '') return undefined;
    return { pid, token };
  } catch {
    return undefined;
  }
}

/** True unless the OS says there is no such process (EPERM means it exists). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) !== 'ESRCH';
  }
}

/** unlink that retries briefly on Windows sharing violations; ENOENT counts as success. */
async function removeFile(file: string): Promise<boolean> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fs.promises.unlink(file);
      return true;
    } catch (err) {
      const code = errCode(err);
      if (code === 'ENOENT') return true;
      if (!code || !BUSY_CODES.has(code)) return false;
      await sleep(10 * (attempt + 1));
    }
  }
  return false;
}

/**
 * Error codes meaning "this filesystem/OS cannot make hard links" (not "target exists").
 * EISDIR is what exFAT/FAT volumes report for link(); it is safe to include because it only
 * switches to the exclusive-create fallback instead of failing.
 */
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOSYS', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']);

/**
 * Tokens of takeover guards that THIS process currently holds. A guard record carrying our pid
 * but a token that is not in this set is a leak (for example its removal gave up after
 * EBUSY/EPERM retries): the pid is alive, so it would otherwise block takeovers for that key
 * until the process restarts. Such a guard counts as abandoned (see judgeGuard).
 */
const activeGuardTokens = new Set<string>();

/**
 * Creates `target` with exactly `content`, failing with EEXIST if it exists, so that the file
 * is NEVER observable empty or partial: the full content is written to a uniquely named temp
 * file in the same directory and then `link`ed to `target` (an atomic create-if-absent), and
 * the temp name is removed again. Every failure path removes the temp file.
 *
 * If the filesystem does not support hard links (the codes in LINK_UNSUPPORTED: EPERM, ENOSYS,
 * EXDEV, ENOTSUP, EOPNOTSUPP, EISDIR; never EEXIST) we fall back to exclusive create (`wx`)
 * followed by a write. That fallback keeps the old window in which the new file is briefly
 * empty, so on such filesystems a garbled lock/guard file can still be seen; it is then only
 * treated as stale once it is older than `staleMs` (locks) / GUARD_STALE_MS (guards) and
 * re-verified by identity before removal.
 */
async function publishFile(target: string, content: string): Promise<void> {
  const tmp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    await fs.promises.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
    try {
      await fs.promises.link(tmp, target);
      return;
    } catch (err) {
      const code = errCode(err);
      if (code === undefined || !LINK_UNSUPPORTED.has(code)) throw err;
    }
  } finally {
    await removeFile(tmp); // never throws; also covers a failed or partial temp write
  }
  await createExclusiveThenWrite(target, content);
}

/** Non-atomic fallback of publishFile: `wx` create, then write. Throws EEXIST if present. */
async function createExclusiveThenWrite(target: string, content: string): Promise<void> {
  const handle = await fs.promises.open(target, 'wx');
  let ino: bigint | undefined;
  let failure: { error: unknown } | undefined;
  try {
    ino = (await handle.stat({ bigint: true })).ino;
    await handle.writeFile(content, 'utf8');
  } catch (error) {
    failure = { error };
  }
  try {
    await handle.close();
  } catch (error) {
    failure ??= { error };
  }
  if (failure) {
    // Remove only the file we created: someone may have replaced it meanwhile.
    try {
      const now = await fs.promises.stat(target, { bigint: true });
      if (ino !== undefined && ino !== 0n && now.ino === ino) await removeFile(target);
    } catch {
      // already gone: nothing to clean up
    }
    throw failure.error;
  }
}

/** Cheap fingerprint of a file's identity: replaced or rewritten files change it. */
function identityOf(st: fs.BigIntStats): string {
  return `${st.ino}:${st.size}:${st.mtimeNs}`;
}

/** What we saw in the lock file when we decided it was stale. */
type StaleEvidence =
  /** Valid lock whose owner pid is dead. */
  | { kind: 'dead'; token: string }
  /** Unreadable/garbled/empty lock older than staleMs, with the identity we observed. */
  | { kind: 'garbled'; identity: string };

/** A garbled or empty takeover guard older than this is assumed to be a crash leftover. */
const GUARD_STALE_MS = 5_000;

/**
 * Removes the lock file we inspected as stale, so the caller can retry exclusive create.
 * Resolves true when this call held the guard (the caller may retry create at once).
 *
 * Why a guard: removing the lock path directly is not safe. Two contenders can both judge the
 * same stale lock stale; the first removes it and creates a fresh live lock, and the second
 * then removes that fresh lock (same path, different file: an ABA race) and two owners run at
 * once. Check and remove are separate steps, so they must be made exclusive.
 *
 * So takeovers are serialised by a guard file (`<lock>.takeover`, `{pid, token}`, published
 * atomically). Only the guard holder may remove a stale lock, and under the guard it
 * re-verifies against what is on disk NOW: a dead-owner lock must still carry the inspected
 * token; a garbled lock must still have the inspected identity, still be older than
 * `staleMs`, and still not parse. Owners only ever remove their own token on release and new
 * locks cannot be created while the file exists, so nothing else can change the lock file
 * while we hold the guard. A guard is abandoned only when its pid is dead (never by age, so a
 * live but stalled holder keeps it); see discardAbandonedGuard for the garbled-guard case.
 */
async function takeOver(lockFile: string, seen: StaleEvidence, staleMs: number): Promise<boolean> {
  const guardFile = `${lockFile}.takeover`;
  const guardToken = randomUUID();
  // Register the token BEFORE the guard can become visible: publishFile still does I/O after
  // the link succeeds (removing its temp file), and a same-process rival that sees the guard
  // in that window must find our token active, or it would judge the live guard leaked.
  activeGuardTokens.add(guardToken);
  try {
    await publishFile(guardFile, JSON.stringify({ pid: process.pid, token: guardToken }));
  } catch (err) {
    activeGuardTokens.delete(guardToken); // not published (or lost the race): do not leak the entry
    const code = errCode(err);
    if (code === 'EEXIST') await discardAbandonedGuard(guardFile);
    else if (code === undefined || !BUSY_CODES.has(code)) throw err;
    return false; // someone else is taking over (or the guard just cleared): caller waits
  }
  try {
    if (seen.kind === 'dead') {
      let text: string;
      try {
        text = await fs.promises.readFile(lockFile, 'utf8');
      } catch {
        return true; // gone or unreadable: caller loops and re-inspects
      }
      if (parseLock(text)?.token === seen.token) await removeFile(lockFile);
    } else if (await isStillStaleGarbled(lockFile, seen.identity, staleMs)) {
      await removeFile(lockFile);
    }
    return true;
  } finally {
    await releaseGuard(guardFile, guardToken);
    // Only after the release attempt: if it failed, the file is now a leaked guard of ours.
    activeGuardTokens.delete(guardToken);
  }
}

/** Re-applies the staleness rule to the lock file as it is now (identity, age, still garbled). */
async function isStillStaleGarbled(lockFile: string, identity: string, staleMs: number): Promise<boolean> {
  try {
    const before = await fs.promises.stat(lockFile, { bigint: true });
    if (identityOf(before) !== identity) return false; // replaced or rewritten since inspection
    if (Date.now() - Number(before.mtimeMs) <= staleMs) return false;
    let text = '';
    try {
      text = await fs.promises.readFile(lockFile, 'utf8');
    } catch (err) {
      if (errCode(err) === 'ENOENT') return false;
      // unreadable for another reason: stays "garbled"
    }
    if (parseLock(text)) return false; // now a valid lock
    const after = await fs.promises.stat(lockFile, { bigint: true });
    return identityOf(after) === identity;
  } catch {
    return false;
  }
}

/** Removes the guard only if it still carries our token. Never throws. */
async function releaseGuard(guardFile: string, guardToken: string): Promise<void> {
  try {
    if (parseLock(await fs.promises.readFile(guardFile, 'utf8'))?.token === guardToken) {
      await removeFile(guardFile);
    }
  } catch {
    // guard already gone or unreadable; nothing to do
  }
}

/** What made us judge a guard abandoned. */
type GuardEvidence = { kind: 'dead'; token: string } | { kind: 'garbled'; identity: string };

/** A guard is abandoned if its pid is dead, or if it is garbled/empty and older than GUARD_STALE_MS. */
async function judgeGuard(guardFile: string): Promise<GuardEvidence | undefined> {
  let text = '';
  try {
    text = await fs.promises.readFile(guardFile, 'utf8');
  } catch (err) {
    if (errCode(err) === 'ENOENT') return undefined;
  }
  const info = parseLock(text);
  if (info) {
    // Our own pid with a token we no longer hold is a leaked guard, not a live holder.
    const leaked = info.pid === process.pid && !activeGuardTokens.has(info.token);
    return leaked || !isPidAlive(info.pid) ? { kind: 'dead', token: info.token } : undefined;
  }
  try {
    const st = await fs.promises.stat(guardFile, { bigint: true });
    return Date.now() - Number(st.mtimeMs) > GUARD_STALE_MS
      ? { kind: 'garbled', identity: identityOf(st) }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True unless the moved-aside file is a leaked guard of this process (our pid, a token we no
 * longer hold): resurrecting that would bring back a guard nobody will ever release.
 */
async function isRestorableGuard(aside: string): Promise<boolean> {
  try {
    const info = parseLock(await fs.promises.readFile(aside, 'utf8'));
    return !(info && info.pid === process.pid && !activeGuardTokens.has(info.token));
  } catch {
    return true; // cannot tell: prefer restoring a possibly live guard
  }
}

/**
 * Clears a takeover guard whose holder crashed, or that this process leaked (see
 * activeGuardTokens). Never decides by age for a guard with a valid record: a live (even
 * stalled) holder keeps its guard. We move the guard aside, then confirm
 * the moved file is exactly the one we judged abandoned; if a different (live) guard was
 * swapped in between our check and the rename, we put it back with `link` (create-if-absent)
 * and drop the aside name.
 *
 * Remaining theoretical risk: in the few microseconds between that rename and the link-back
 * the guard path is vacant, so a third contender could publish its own guard; the restore then
 * fails with EEXIST and two contenders could briefly believe they hold the guard. This needs a
 * crashed guard holder plus two simultaneous cleaners plus a third contender in the same
 * microsecond window; closing it fully would need an OS-level lock primitive, which Node lacks.
 *
 * Filesystems without hard links: the project targets NTFS. Where link() is unsupported
 * (publishFile then uses its exclusive-create fallback) the put-back above cannot work, so it
 * is skipped and the original guard ABA window remains: a delayed cleaner can move a live
 * replacement guard aside and delete it.
 */
async function discardAbandonedGuard(guardFile: string): Promise<void> {
  try {
    const judged = await judgeGuard(guardFile);
    if (!judged) return;
    const aside = `${guardFile}.stale-${randomBytes(6).toString('hex')}`;
    await fs.promises.rename(guardFile, aside);
    let isJudged = false;
    try {
      if (judged.kind === 'dead') {
        isJudged = parseLock(await fs.promises.readFile(aside, 'utf8'))?.token === judged.token;
      } else {
        const st = await fs.promises.stat(aside, { bigint: true });
        const text = await fs.promises.readFile(aside, 'utf8').catch(() => '');
        isJudged = identityOf(st) === judged.identity && !parseLock(text);
      }
    } catch {
      isJudged = false;
    }
    if (!isJudged && (await isRestorableGuard(aside))) {
      try {
        await fs.promises.link(aside, guardFile);
      } catch {
        // A newer guard already exists (EEXIST): see the risk note above. Or hard links are
        // unsupported on this filesystem, in which case the put-back is skipped; see the note in the header comment above.
      }
    }
    await removeFile(aside);
  } catch {
    // raced with another cleaner or the holder: the caller will loop anyway
  }
}

/**
 * Runs `fn` while holding a cross-process lock for `key`, stored as a file in `lockDir`.
 * Contenders poll; an owner whose process is gone (or a long-garbled lock file) is taken over.
 * A lock whose owner pid is alive is never taken over, however old.
 */
export async function withFileLock<T>(
  lockDir: string,
  key: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS;

  const normalisedKey = normaliseKey(key);
  await fs.promises.mkdir(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, `${sha256Hex(normalisedKey).slice(0, 32)}.lock`);
  const token = randomUUID();
  const record = JSON.stringify({
    pid: process.pid,
    token,
    acquiredAt: new Date().toISOString(),
    key: normalisedKey,
  });

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await publishFile(lockFile, record);
      break;
    } catch (err) {
      if (errCode(err) !== 'EEXIST') {
        // On Windows a lock file that is being deleted yields EPERM/EACCES: treat as contention.
        const code = errCode(err);
        if (!code || !BUSY_CODES.has(code)) throw err;
      }
    }

    // `retryNow`: the lock vanished or we just cleared a stale one, so try to create again
    // without sleeping (the deadline is still enforced on every pass).
    let retryNow = false;
    const seen = await inspect(lockFile, staleMs);
    if (seen === 'gone') retryNow = true;
    else if (seen !== 'wait') retryNow = await takeOver(lockFile, seen, staleMs);

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new StorageError(
        'LOCK_TIMEOUT',
        `Timed out after ${timeoutMs}ms waiting for lock on "${key}" (${lockFile})`,
      );
    }
    if (!retryNow) await sleep(Math.min(remaining, retryMs + Math.random() * (retryMs / 2)));
  }

  try {
    return await fn();
  } finally {
    await release(lockFile, token);
  }
}

/**
 * Decides what to do about an existing lock file:
 * 'gone' (it vanished), 'wait' (owner may be alive or unknown yet), or the stale evidence.
 */
async function inspect(lockFile: string, staleMs: number): Promise<StaleEvidence | 'gone' | 'wait'> {
  let text = '';
  try {
    text = await fs.promises.readFile(lockFile, 'utf8');
  } catch (err) {
    if (errCode(err) === 'ENOENT') return 'gone';
    // unreadable for another reason: owner unknown, judged like a garbled file below
  }
  const info = parseLock(text);
  if (info) {
    // A valid lock with a live owner is never taken over, however old.
    return isPidAlive(info.pid) ? 'wait' : { kind: 'dead', token: info.token };
  }
  // Unreadable/garbled/empty lock: owner unknown, so only take over once old.
  try {
    const st = await fs.promises.stat(lockFile, { bigint: true });
    return Date.now() - Number(st.mtimeMs) > staleMs
      ? { kind: 'garbled', identity: identityOf(st) }
      : 'wait';
  } catch (err) {
    return errCode(err) === 'ENOENT' ? 'gone' : 'wait';
  }
}

/**
 * Removes the lock file only if it still carries our token. Never throws: a release problem
 * must not mask fn's result or error.
 */
async function release(lockFile: string, token: string): Promise<void> {
  try {
    for (let attempt = 0; attempt < 6; attempt++) {
      let text: string;
      try {
        text = await fs.promises.readFile(lockFile, 'utf8');
      } catch (err) {
        const code = errCode(err);
        if (code === 'ENOENT') return;
        if (code && BUSY_CODES.has(code)) {
          await sleep(10 * (attempt + 1));
          continue;
        }
        return;
      }
      if (parseLock(text)?.token !== token) return; // taken over: not ours to delete
      await removeFile(lockFile);
      return;
    }
  } catch {
    // swallowed on purpose
  }
}
