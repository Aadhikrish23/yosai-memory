import fs from 'node:fs';
import path from 'node:path';
import { StorageError } from './errors.js';
import { sha256Hex } from './hash.js';

export interface BackupVersion {
  /** Absolute path of the .bak file. */
  path: string;
  /** UTC time the backup was taken, ISO 8601 with milliseconds, parsed from the file name. */
  takenAt: string;
  /** First 8 hex characters of the SHA-256 of the backed-up bytes. */
  hash8: string;
}

/** `<yyyymmddTHHMMSSmmm>-<hash8>[-<counter>].bak`. The counter only appears from the second backup in a millisecond. */
const NAME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})-([0-9a-f]{8})(?:-(\d+))?\.bak$/;

/** Upper bound on same-millisecond collisions before giving up. */
const MAX_ATTEMPTS = 1000;

/** Characters Windows forbids in a file name (plus control characters), and so also the `\` separator. */
const FORBIDDEN_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f]/;
const RESERVED_NAME_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

/**
 * Resolves the folder that holds the backups of `relPath`: `<statePath>/backups/files/<relPath>`.
 *
 * `relPath` is a vault-relative path with forward slashes. It is rejected (WRITE_FAILED) unless every
 * segment is a plain Windows-safe name: no empty, `.` or `..` segments (so no absolute paths, `//`, or
 * trailing `/`), no backslashes, drive letters or other forbidden characters, no trailing dot/space and
 * no reserved device names (CON, NUL, COM1, ...). The resolved folder is then checked to be inside the
 * backups root as a second line of defence.
 */
function backupDirFor(statePath: string, relPath: string): string {
  const reject = (why: string): never => {
    throw new StorageError('WRITE_FAILED', `Refusing to back up "${relPath}": ${why}`);
  };

  const root = path.resolve(statePath, 'backups', 'files');
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') reject('path has an empty, "." or ".." segment');
    if (FORBIDDEN_CHARS_RE.test(segment)) reject(`"${segment}" contains a character not allowed in a file name`);
    if (/[. ]$/.test(segment)) reject(`"${segment}" ends with a dot or space`);
    if (RESERVED_NAME_RE.test(segment.split('.')[0] as string)) reject(`"${segment}" is a reserved device name`);
  }

  const dir = path.resolve(root, ...segments);
  // path.relative compares case-insensitively on Windows.
  const rel = path.relative(root, dir);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    reject('path resolves outside the backups folder');
  }
  return dir;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

/** `yyyymmddTHHMMSSmmm` in UTC. */
function stamp(d: Date): string {
  return (
    `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}` +
    `T${pad(d.getUTCHours(), 2)}${pad(d.getUTCMinutes(), 2)}${pad(d.getUTCSeconds(), 2)}${pad(d.getUTCMilliseconds(), 3)}`
  );
}

interface ParsedName {
  stamp: string;
  takenAt: string;
  hash8: string;
  counter: number;
}

/** Parses a backup file name; `null` for names that do not match or hold an impossible date. */
function parseName(name: string): ParsedName | null {
  const m = NAME_RE.exec(name);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, ms, hash8, counter] = m as unknown as string[];
  const takenAt = `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z`;
  const date = new Date(takenAt);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== takenAt) return null; // e.g. month 13
  return {
    stamp: `${y}${mo}${d}T${h}${mi}${s}${ms}`,
    takenAt,
    hash8: hash8 as string,
    counter: counter === undefined ? 0 : Number(counter),
  };
}

/** Creates `file` exclusively (never replaces an existing one), writes `data`, fsyncs and closes it. */
async function writeExclusive(file: string, data: Buffer): Promise<void> {
  const handle = await fs.promises.open(file, 'wx'); // EEXIST propagates to the caller untouched
  let failure: { error: unknown } | undefined;
  try {
    await handle.writeFile(data);
    await handle.sync();
  } catch (error) {
    failure = { error };
  }
  try {
    await handle.close();
  } catch (error) {
    failure ??= { error };
  }
  if (failure) {
    // We created this file just now, so removing the partial copy cannot touch anyone else's backup.
    await fs.promises.rm(file, { force: true }).catch(() => undefined);
    throw failure.error;
  }
}

/**
 * Copies the current bytes of `absPath` to
 * `<statePath>/backups/files/<relPath>/<yyyymmddTHHMMSSmmm>-<hash8>.bak` and returns that path, or
 * `null` when `absPath` does not exist.
 *
 * The file is read once, hashed, and the backup is written from those same bytes, so `hash8` (first 8 hex
 * of the SHA-256) always describes exactly what the backup holds, even if the note changes meanwhile.
 * The backup is created exclusively and is never overwritten: if the name is taken (a second backup in
 * the same millisecond) a counter suffix (`-1`, `-2`, ...) is added.
 *
 * Throws `StorageError('WRITE_FAILED')` for a `relPath` that is not a safe plain relative path (see
 * `backupDirFor`) and for any read or write failure.
 */
export async function backupFile(
  statePath: string,
  relPath: string,
  absPath: string,
  opts: { now?: () => Date } = {},
): Promise<string | null> {
  const dir = backupDirFor(statePath, relPath);

  let bytes: Buffer;
  try {
    bytes = await fs.promises.readFile(absPath);
  } catch (cause) {
    if (errCode(cause) === 'ENOENT') return null;
    throw new StorageError('WRITE_FAILED', `Could not read "${absPath}" for backup: ${errorText(cause)}`, { cause });
  }

  const hash8 = sha256Hex(bytes).slice(0, 8);
  const ts = stamp((opts.now ?? (() => new Date()))());

  try {
    await fs.promises.mkdir(dir, { recursive: true });
  } catch (cause) {
    throw new StorageError('WRITE_FAILED', `Could not create backup folder "${dir}": ${errorText(cause)}`, { cause });
  }

  // Start after any backup already taken in this millisecond so the later one lists as newer; the
  // exclusive create below is what actually guarantees nothing is overwritten.
  let counter = 0;
  try {
    for (const name of await fs.promises.readdir(dir)) {
      const parsed = parseName(name);
      if (parsed && parsed.stamp === ts) counter = Math.max(counter, parsed.counter + 1);
    }
  } catch (cause) {
    throw new StorageError('WRITE_FAILED', `Could not list backup folder "${dir}": ${errorText(cause)}`, { cause });
  }

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++, counter++) {
    const file = path.join(dir, `${ts}-${hash8}${counter === 0 ? '' : `-${counter}`}.bak`);
    try {
      await writeExclusive(file, bytes);
      return file;
    } catch (cause) {
      if (errCode(cause) === 'EEXIST') continue; // taken meanwhile: try the next counter
      throw new StorageError('WRITE_FAILED', `Could not write backup "${file}": ${errorText(cause)}`, { cause });
    }
  }
  throw new StorageError('WRITE_FAILED', `Could not find a free backup name in "${dir}" after ${MAX_ATTEMPTS} attempts`);
}

/**
 * Backups of `relPath`, newest first (same-millisecond backups: higher counter first). Files that are
 * not regular `.bak` files in the expected name format are ignored. Returns [] when there are none.
 */
export async function listBackups(statePath: string, relPath: string): Promise<BackupVersion[]> {
  const dir = backupDirFor(statePath, relPath);

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (cause) {
    if (errCode(cause) === 'ENOENT' || errCode(cause) === 'ENOTDIR') return [];
    throw new StorageError('WRITE_FAILED', `Could not list backup folder "${dir}": ${errorText(cause)}`, { cause });
  }

  const found: Array<{ version: BackupVersion; stamp: string; counter: number; name: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parsed = parseName(entry.name);
    if (!parsed) continue;
    found.push({
      version: { path: path.join(dir, entry.name), takenAt: parsed.takenAt, hash8: parsed.hash8 },
      stamp: parsed.stamp,
      counter: parsed.counter,
      name: entry.name,
    });
  }

  found.sort((a, b) => {
    if (a.stamp !== b.stamp) return a.stamp < b.stamp ? 1 : -1;
    if (a.counter !== b.counter) return b.counter - a.counter;
    return a.name < b.name ? 1 : a.name > b.name ? -1 : 0; // deterministic last resort
  });
  return found.map((f) => f.version);
}
