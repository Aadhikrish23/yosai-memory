import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface VaultGitReport {
  /** A new repository was (or, in a dry run, would be) created. */
  initialized: boolean;
  /** The initial commit was (or would be) made. */
  committed: boolean;
  /** A new `.gitignore` was (or would be) written. */
  ignoreWritten: boolean;
  /**
   * Set (to `true`) only when the vault has a `.git` that holds no commits at all: most likely left
   * over from an interrupted run. Nothing was changed; the owner has to look at it.
   */
  incompleteRepo?: boolean;
}

const GITIGNORE_LINES = ['.obsidian/workspace*.json', '.obsidian/cache', '.trash/'];
const COMMIT_SUBJECT = 'chore: initialise vault';
const COMMIT_TRAILERS = 'Agent: gateway\nOperation: init';

/**
 * Per-command settings only; nothing is ever written to any git config. The gateway's identity is
 * passed with `-c`, and hooks, fsmonitor, the template directory and the repository-location
 * environment variables are neutralised or overridden for every command. Other settings in the
 * user's global or system config (for example core.excludesFile or attribute filters) can still apply.
 */
const GIT_FLAGS = [
  '-c',
  'user.name=yosai-gateway',
  '-c',
  'user.email=gateway@localhost',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false',
  // No hook of any kind (global, system or template) may run inside the user's vault. Pointing
  // hooksPath at a location that holds no hooks covers the hooks --no-verify does not skip (post-commit etc.).
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.longpaths=true',
];

/** Variables that tell git where the repository, work tree or index is, or limit discovery. */
const REPO_LOCATION_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
];

/** `git add -A` / `git diff` output can be large for a big vault; do not let the default 1 MiB cap fail a run. */
const MAX_BUFFER = 256 * 1024 * 1024;

function gitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (REPO_LOCATION_ENV.includes(key.toUpperCase())) delete env[key];
  }
  return env;
}

/** Optional limits for one run: read-only callers (history) bound the time and output of a single call. */
export interface RunVaultGitOptions {
  /** Kill git after this many ms (the error then has `killed: true`). Default: no timeout. */
  timeoutMs?: number;
  /** Largest stdout in bytes (the error then has code `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`). Default 256 MiB. */
  maxBuffer?: number;
}

/**
 * Runs git with the hardened flags and scrubbed environment and returns stdout. Rejects with the
 * execFile error (its `code` is the exit code) when git exits non-zero.
 */
export async function runVaultGit(cwd: string, args: string[], opts: RunVaultGitOptions = {}): Promise<string> {
  const { stdout } = await execFileAsync('git', [...GIT_FLAGS, ...args], {
    cwd,
    env: gitEnv(),
    maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
    ...(opts.timeoutMs === undefined ? {} : { timeout: opts.timeoutMs }),
    windowsHide: true,
  });
  return stdout;
}

/** `git diff --cached --quiet` exits 1 when something is staged, 0 when nothing is. */
async function hasStagedChanges(cwd: string): Promise<boolean> {
  try {
    await runVaultGit(cwd, ['diff', '--cached', '--quiet']);
    return false;
  } catch (err) {
    if ((err as { code?: unknown } | undefined)?.code === 1) return true;
    throw err;
  }
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

async function entryExists(abs: string): Promise<boolean> {
  try {
    await fs.promises.lstat(abs);
    return true;
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

/**
 * True when the repository in `<vault>/.git` has no commit at all. Any failure to read it counts as
 * "no commits". `--git-dir` pins git to this `.git`, so a broken or empty `.git` folder cannot make
 * git fall back to a parent repository's history.
 */
async function repoHasNoCommits(vaultPath: string): Promise<boolean> {
  const gitDir = `--git-dir=${path.join(vaultPath, '.git')}`;
  try {
    await runVaultGit(vaultPath, [gitDir, 'rev-parse', '--verify', '--quiet', 'HEAD']);
    return false;
  } catch {
    // HEAD is unborn or unreadable. A repository that has commits on some other branch is not empty.
  }
  try {
    const out = await runVaultGit(vaultPath, [gitDir, 'rev-list', '--max-count=1', '--all']);
    return out.trim() === '';
  } catch {
    return true;
  }
}

async function vaultHasFiles(vaultPath: string): Promise<boolean> {
  const entries = await fs.promises.readdir(vaultPath, { recursive: true, withFileTypes: true });
  return entries.some((e) => e.isFile());
}

/**
 * Give the vault its own Git history: `git init -b main`, a `.gitignore` for Obsidian's volatile
 * files, and one initial commit. A vault that already has its own `.git` with history is never
 * touched. A `.git` without any commit is also left alone but reported as `incompleteRepo` (it is
 * probably left over from an interrupted run). A parent repository does not count: the vault gets
 * its own. With `apply: false` nothing is written and the return value describes what would happen.
 */
export async function ensureVaultGit(vaultPath: string, opts: { apply: boolean }): Promise<VaultGitReport> {
  // `.git` may be a directory or (worktrees/submodules) a file; a parent repo does not count.
  if (await entryExists(path.join(vaultPath, '.git'))) {
    if (await repoHasNoCommits(vaultPath)) {
      return { initialized: false, committed: false, ignoreWritten: false, incompleteRepo: true };
    }
    return { initialized: false, committed: false, ignoreWritten: false };
  }

  const ignoreMissing = !(await entryExists(path.join(vaultPath, '.gitignore')));

  if (!opts.apply) {
    return {
      initialized: true,
      committed: ignoreMissing || (await vaultHasFiles(vaultPath)),
      ignoreWritten: ignoreMissing,
    };
  }

  // The pre-check above proved there was no `.git` before this call, so any `.git` present after a
  // failure is ours and is removed, leaving the vault as it was (a stray repo would otherwise be
  // mistaken for the user's own on the next run). A `.gitignore` is removed only if this call wrote it.
  let ignoreWritten = false;
  try {
    // An empty --template stops a global init.templateDir from copying hooks into the vault.
    await runVaultGit(vaultPath, ['init', '--template=', '-b', 'main']);

    try {
      await fs.promises.writeFile(path.join(vaultPath, '.gitignore'), `${GITIGNORE_LINES.join('\n')}\n`, {
        flag: 'wx',
      });
      ignoreWritten = true;
    } catch (err) {
      if (errCode(err) !== 'EEXIST') throw err;
    }

    await runVaultGit(vaultPath, ['add', '-A']);
    if (!(await hasStagedChanges(vaultPath))) {
      return { initialized: true, committed: false, ignoreWritten };
    }

    // --no-verify: no pre-commit/commit-msg hook may run or veto. Two -m options make two paragraphs.
    await runVaultGit(vaultPath, ['commit', '--no-verify', '-m', COMMIT_SUBJECT, '-m', COMMIT_TRAILERS]);
    return { initialized: true, committed: true, ignoreWritten };
  } catch (err) {
    const problems: string[] = [];
    try {
      await fs.promises.rm(path.join(vaultPath, '.git'), {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    } catch (rmErr) {
      problems.push(`could not remove .git: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`);
    }
    if (ignoreWritten) {
      try {
        await fs.promises.rm(path.join(vaultPath, '.gitignore'), { force: true });
      } catch (rmErr) {
        problems.push(`could not remove .gitignore: ${rmErr instanceof Error ? rmErr.message : String(rmErr)}`);
      }
    }
    const reason = (err instanceof Error ? err.message : String(err)).trim();
    const extra = problems.length > 0 ? ` (rollback incomplete: ${problems.join('; ')})` : '';
    throw new Error(`git initialisation failed and was rolled back: ${reason}${extra}`, { cause: err });
  }
}
