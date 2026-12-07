import fs from 'node:fs';
import path from 'node:path';
import type { ActorId } from '../agents.js';
import { StorageError } from '../storage/errors.js';
import { withFileLock } from '../storage/lock.js';
import { runVaultGit } from './git.js';

export interface CommitInfo {
  /** First line of the commit message. Single line, non-empty. */
  subject: string;
  /** Who made the change; recorded in the `Agent:` trailer. */
  agent: ActorId;
  /** What was done (for example `create`); recorded in the `Operation:` trailer. Single line. */
  operation: string;
  /** Note the change belongs to; recorded in the `Note:` trailer when given. Single line. */
  noteId?: string;
}

export type CommitResult =
  | { committed: true; sha: string }
  | { committed: false; reason: 'no-repo' | 'no-changes' };

/** All commits of one vault are serialised under this lock key (git's index is not concurrency-safe). */
const GIT_LOCK_KEY = '__git__';

function fail(message: string, cause?: unknown): StorageError {
  return new StorageError('WRITE_FAILED', message, cause === undefined ? undefined : { cause });
}

function isSingleLine(value: string): boolean {
  return !/[\r\n\0]/.test(value);
}

/** Validates one vault-relative path and returns it in the form git expects (forward slashes). */
function checkRelPath(rel: unknown): string {
  if (typeof rel !== 'string' || rel === '' || !isSingleLine(rel)) {
    throw fail(`Invalid path for commit: ${JSON.stringify(rel)}`);
  }
  const slashed = rel.replaceAll('\\', '/');
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) {
    throw fail(`Commit path must be relative to the vault: ${rel}`);
  }
  const segments = slashed.split('/');
  if (segments.some((segment) => segment === '..')) {
    throw fail(`Commit path must not contain "..": ${rel}`);
  }
  // "." names a directory and empty segments come from "a//b", a trailing "/" or a leading "./":
  // none of them is a plain file path, and a directory would be committed with everything under it.
  if (segments.some((segment) => segment === '' || segment === '.')) {
    throw fail(`Commit path must be a plain file path (no ".", empty segments or trailing "/"): ${rel}`);
  }
  return slashed;
}

/**
 * Refuses any path that currently is a directory (or a link to one): git would commit everything
 * under it, not just the given paths. A path that does not exist is fine (a deletion).
 */
async function refuseDirectories(vaultPath: string, paths: string[]): Promise<void> {
  for (const rel of paths) {
    const abs = path.join(vaultPath, ...rel.split('/'));
    let isDir: boolean;
    try {
      const st = await fs.promises.lstat(abs);
      isDir = st.isDirectory();
      if (!isDir && st.isSymbolicLink()) {
        try {
          isDir = (await fs.promises.stat(abs)).isDirectory();
        } catch {
          isDir = false; // dangling link: it is just a file-like entry
        }
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      throw fail(`Cannot inspect ${abs}`, err);
    }
    if (isDir) throw fail(`Commit path is a directory, not a file: ${rel}`);
  }
}

function validate(relPaths: string[], info: CommitInfo): { paths: string[]; subject: string; trailers: string } {
  if (!Array.isArray(relPaths) || relPaths.length === 0) throw fail('commitVaultPaths needs at least one path');
  const paths = relPaths.map(checkRelPath);

  const subject = typeof info.subject === 'string' ? info.subject.trim() : '';
  if (subject === '' || !isSingleLine(subject)) throw fail('Commit subject must be a single non-empty line');
  for (const [label, value] of [
    ['agent', info.agent],
    ['operation', info.operation],
  ] as const) {
    if (typeof value !== 'string' || value.trim() === '' || !isSingleLine(value)) {
      throw fail(`Commit ${label} must be a single non-empty line`);
    }
  }
  if (info.noteId !== undefined && (typeof info.noteId !== 'string' || info.noteId === '' || !isSingleLine(info.noteId))) {
    throw fail('Commit noteId must be a single non-empty line');
  }

  let trailers = `Agent: ${info.agent}\nOperation: ${info.operation}`;
  if (info.noteId !== undefined) trailers += `\nNote: ${info.noteId}`;
  return { paths, subject, trailers };
}

async function hasGitEntry(vaultPath: string): Promise<boolean> {
  try {
    await fs.promises.lstat(path.join(vaultPath, '.git'));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw fail(`Cannot inspect ${path.join(vaultPath, '.git')}`, err);
  }
}

/**
 * Commits exactly `relPaths` (vault-relative, literal paths) as one commit whose message ends with
 * `Agent:` / `Operation:` (and optionally `Note:`) trailers. Other staged or modified files are left
 * alone. Commits are serialised per vault with a file lock in `lockDir`.
 *
 * `relPaths` must be plain file paths: no directories (or links to directories), `.`, `..`, empty
 * segments or a trailing `/`, because git would commit everything under a directory. To commit a
 * deletion pass the removed path (it must exist in HEAD or the index, else `git add` fails with
 * WRITE_FAILED). To commit a rename pass both the old and the new path in one call.
 *
 * Staging is not rolled back: `add` replaces any different staged version of the given paths with the
 * working-tree content, and if `commit` fails after `add` the given paths stay staged.
 *
 * Returns `no-repo` when `<vault>/.git` does not exist and `no-changes` when the paths match HEAD.
 * Git is always pinned to the vault's own `.git` (never a parent repository) and runs through
 * `runVaultGit` (hooks off, repository-location environment scrubbed, `--no-verify`). Any git failure,
 * including a `.git` that is not a usable repository, throws `StorageError('WRITE_FAILED')`.
 */
export async function commitVaultPaths(
  vaultPath: string,
  lockDir: string,
  relPaths: string[],
  info: CommitInfo,
): Promise<CommitResult> {
  const { paths, subject, trailers } = validate(relPaths, info);
  if (!(await hasGitEntry(vaultPath))) return { committed: false, reason: 'no-repo' };
  await refuseDirectories(vaultPath, paths);

  // Anchor git to this vault's own repository and treat every path literally (no globs/magic).
  const anchor = [
    '--literal-pathspecs',
    `--git-dir=${path.join(vaultPath, '.git')}`,
    `--work-tree=${vaultPath}`,
  ];
  const run = (args: string[]): Promise<string> => runVaultGit(vaultPath, [...anchor, ...args]);

  return withFileLock(lockDir, GIT_LOCK_KEY, async (): Promise<CommitResult> => {
    try {
      await run(['add', '--', ...paths]);

      // `diff --cached --quiet` exits 1 when the given paths have staged changes, 0 when they have none.
      try {
        await run(['diff', '--cached', '--quiet', '--no-ext-diff', '--', ...paths]);
        return { committed: false, reason: 'no-changes' };
      } catch (err) {
        if ((err as { code?: unknown } | undefined)?.code !== 1) throw err;
      }

      // Only the paths that now differ from HEAD (their index names): a path git has never known (removed again
      // after it was staged but never committed) would make `commit --only` fail with an unknown pathspec.
      const changed = (await run(['diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-renames', '--', ...paths]))
        .split('\0')
        .filter((p) => p !== '');
      const commitPaths = changed.length > 0 ? changed : paths;
      // --only: commit just these paths, even if other files are staged.
      await run(['commit', '--no-verify', '--only', '-m', subject, '-m', trailers, '--', ...commitPaths]);
      const sha = (await run(['rev-parse', 'HEAD'])).trim();
      return { committed: true, sha };
    } catch (err) {
      if (err instanceof StorageError) throw err;
      const detail = ((err as { stderr?: unknown } | undefined)?.stderr ?? (err as Error | undefined)?.message ?? '')
        .toString()
        .trim();
      throw fail(`git commit of ${paths.length} path(s) failed: ${detail}`, err);
    }
  });
}
