import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { trimEndChars } from './trim.js';

/** Looked up on every call (not bound at load), so a test can count the calls. */
const realpathNative = (p: string): Promise<string> => promisify(fs.realpath.native)(p);

export type PathErrorCode = 'ABSOLUTE' | 'TRAVERSAL' | 'RESERVED' | 'INVALID_CHARS' | 'ESCAPES_VAULT';

export class PathSecurityError extends Error {
  readonly code: PathErrorCode;

  constructor(code: PathErrorCode, message: string) {
    super(message);
    this.name = 'PathSecurityError';
    this.code = code;
  }
}

const RESERVED_NAMES = new Set(['.git', '.obsidian', '_gateway-state']);
// Windows device names (with or without extension). Includes the superscript digits
// Windows also reserves for COM/LPT, and the CONIN$/CONOUT$ console handles.
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BAD_SEGMENT_CHARS = /[:<>"|?*]/;

function isReservedSegment(segment: string): boolean {
  // Windows ignores trailing dots and spaces, so `.git.` and `.git ` are `.git`.
  const name = trimEndChars(segment, '. ').toLowerCase();
  if (RESERVED_NAMES.has(name)) return true;
  // Device names are reserved regardless of extension: `CON.md`, `aux.tar.gz`.
  const base = trimEndChars(segment.toLowerCase().split('.')[0]!, ' ');
  return DEVICE_NAME.test(base);
}

function isInside(root: string, candidate: string): boolean {
  const fold = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
  const r = fold(root);
  const c = fold(candidate);
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * What the walk below does for a target that does not exist is `realpath(target)` (fails), `lstat(target)`
 * (fails) and `realpath(parent)`. For a target that exists, `realpath(target)` alone would answer, so a caller
 * that must not tell the two apart by time (a read of a hidden note against a read of a missing one) asks for
 * the same three calls here. The results are not used and errors are ignored: it is only the work that is
 * equalised (a failing call still costs a little more than a succeeding one; see docs/operations.md).
 */
async function probeLikeMissing(target: string): Promise<void> {
  await fs.promises.lstat(target).catch(() => undefined);
  await realpathNative(path.dirname(target)).catch(() => undefined);
}

/**
 * Real path of the deepest existing ancestor of `target`, plus the not-yet-existing
 * segments below it. A link that exists but cannot be resolved (dangling) fails closed.
 */
async function realpathOfDeepestAncestor(
  target: string,
  stopAt: string,
  equalise: boolean,
): Promise<{ ancestor: string; rest: string[] }> {
  const rest: string[] = [];
  let current = target;
  for (;;) {
    try {
      const ancestor = await realpathNative(current);
      if (equalise && rest.length === 0) await probeLikeMissing(current);
      return { ancestor, rest };
    } catch (err) {
      const code = errCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new PathSecurityError('ESCAPES_VAULT', `cannot verify path is inside the vault (${code ?? 'error'})`);
      }
    }
    try {
      await fs.promises.lstat(current);
      // It exists but realpath failed: a dangling link or junction. Never follow it.
      throw new PathSecurityError('ESCAPES_VAULT', 'path goes through an unresolvable link');
    } catch (err) {
      if (err instanceof PathSecurityError) throw err;
      const code = errCode(err);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new PathSecurityError('ESCAPES_VAULT', `cannot verify path is inside the vault (${code ?? 'error'})`);
      }
    }
    const parent = path.dirname(current);
    if (parent === current || current === stopAt) {
      throw new PathSecurityError('ESCAPES_VAULT', 'no existing ancestor inside the vault');
    }
    rest.unshift(path.basename(current));
    current = parent;
  }
}

/**
 * Resolve `relPath` (relative, `/` or `\` separated) against `vaultRoot` and return an absolute
 * path that is guaranteed to lie inside `realpath(vaultRoot)`. The target need not exist.
 *
 * Limits: the result is a check made at one moment (TOCTOU). A link or junction swapped in after
 * this returns is not defended against, so callers must not treat the path as permanently safe.
 * Hard links cannot be detected by `realpath`: a hard link inside the vault to a file outside it
 * looks like an ordinary file.
 *
 * `equalise` makes a path that exists make the same file-system calls as one that does not (see
 * `probeLikeMissing`); it is for the lookups whose answer must not depend on whether a hidden note is there.
 */
export async function resolveVaultPath(
  vaultRoot: string,
  relPath: string,
  options: { equalise?: boolean } = {},
): Promise<string> {
  if (typeof relPath !== 'string' || relPath.length === 0 || CONTROL_CHARS.test(relPath)) {
    throw new PathSecurityError('INVALID_CHARS', 'path is empty or contains control characters');
  }

  // Drive letter (`C:\x`, `C:x`), UNC / device prefixes and any leading separator.
  if (/^[A-Za-z]:/.test(relPath) || /^[\\/]/.test(relPath)) {
    throw new PathSecurityError('ABSOLUTE', 'absolute paths are not allowed');
  }

  const segments = relPath.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');

  // `.. ` is `..` once Windows strips trailing spaces.
  if (segments.some((s) => /^\.\. *$/.test(s))) {
    throw new PathSecurityError('TRAVERSAL', 'parent directory segments are not allowed');
  }
  if (segments.length === 0) {
    throw new PathSecurityError('INVALID_CHARS', 'path has no name segments');
  }
  if (segments.some(isReservedSegment)) {
    throw new PathSecurityError('RESERVED', 'path touches a reserved name');
  }
  if (segments.some((s) => /[. ]$/.test(s) || BAD_SEGMENT_CHARS.test(s))) {
    throw new PathSecurityError('INVALID_CHARS', 'path contains invalid characters');
  }

  let realRoot: string;
  try {
    realRoot = await realpathNative(vaultRoot);
    if (!(await fs.promises.stat(realRoot)).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch {
    throw new Error(`Vault root does not exist or is not a directory: ${vaultRoot}`);
  }

  const { ancestor, rest } = await realpathOfDeepestAncestor(path.join(realRoot, ...segments), realRoot, options.equalise === true);
  if (!isInside(realRoot, ancestor)) {
    throw new PathSecurityError('ESCAPES_VAULT', 'path resolves outside the vault');
  }

  const resolved = path.join(ancestor, ...rest);
  // Re-check the names as they really are on disk: 8.3 short names (`GIT~1`) and links
  // inside the vault must not be a way to reach a reserved location.
  const realSegments = path.relative(realRoot, resolved).split(path.sep).filter(Boolean);
  if (realSegments.some(isReservedSegment)) {
    throw new PathSecurityError('RESERVED', 'path resolves to a reserved name');
  }
  return resolved;
}
