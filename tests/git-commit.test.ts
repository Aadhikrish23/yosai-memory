import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageError } from '../src/storage/errors.js';
import { commitVaultPaths, type CommitInfo } from '../src/vault/git-commit.js';
import { ensureVaultGit } from '../src/vault/git.js';

let tmp: string;
let vault: string;
let lockDir: string;
let savedEnv: Record<string, string | undefined>;

const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];

const TEST_FLAGS = ['-c', 'user.name=yosai-test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...TEST_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function commitCount(cwd: string): number {
  return Number(git(cwd, 'rev-list', '--count', 'HEAD'));
}

function toSlash(p: string): string {
  return p.replaceAll('\\', '/');
}

beforeEach(async () => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai commit ')));
  const emptyConfig = path.join(tmp, 'empty gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  vault = path.join(tmp, 'My Vault', 'Yosai Memory');
  lockDir = path.join(tmp, 'locks');
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, 'Welcome.md'), 'Welcome');
  await ensureVaultGit(vault, { apply: true });
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('commitVaultPaths', () => {
  it('commits a new file with Agent and Operation trailers', async () => {
    fs.writeFileSync(path.join(vault, 'Note.md'), 'hello');
    const before = commitCount(vault);

    const result = await commitVaultPaths(vault, lockDir, ['Note.md'], {
      subject: 'feat: add note',
      agent: 'owner',
      operation: 'create',
    });

    expect(result.committed).toBe(true);
    expect(commitCount(vault)).toBe(before + 1);
    if (!result.committed) throw new Error('unreachable');
    expect(result.sha).toBe(git(vault, 'rev-parse', 'HEAD'));
    expect(git(vault, 'log', '-1', '--format=%B')).toBe('feat: add note\n\nAgent: owner\nOperation: create');
    expect(git(vault, 'log', '-1', '--format=%(trailers:only,unfold)')).toBe('Agent: owner\nOperation: create');
    expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('Note.md');
  });

  it('adds a Note trailer when a noteId is given', async () => {
    fs.writeFileSync(path.join(vault, 'Note.md'), 'hello');
    await commitVaultPaths(vault, lockDir, ['Note.md'], {
      subject: 'feat: add note',
      agent: 'gateway',
      operation: 'create',
      noteId: '0190-abc',
    });
    expect(git(vault, 'log', '-1', '--format=%(trailers:only,unfold)')).toBe(
      'Agent: gateway\nOperation: create\nNote: 0190-abc',
    );
  });

  it('returns no-changes when the file is unchanged', async () => {
    const before = commitCount(vault);
    const result = await commitVaultPaths(vault, lockDir, ['Welcome.md'], {
      subject: 'noop',
      agent: 'owner',
      operation: 'update',
    });
    expect(result).toEqual({ committed: false, reason: 'no-changes' });
    expect(commitCount(vault)).toBe(before);
  });

  it('returns no-repo for a folder without .git', async () => {
    const plain = path.join(tmp, 'plain folder');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'a.md'), 'a');
    const result = await commitVaultPaths(plain, lockDir, ['a.md'], {
      subject: 'x',
      agent: 'owner',
      operation: 'create',
    });
    expect(result).toEqual({ committed: false, reason: 'no-repo' });
  });

  it('does not fall back to a parent repository when .git is missing or broken', async () => {
    const parent = path.join(tmp, 'parent repo');
    const inner = path.join(parent, 'vault inside');
    fs.mkdirSync(inner, { recursive: true });
    git(parent, 'init', '-b', 'main');
    fs.writeFileSync(path.join(parent, 'seed.md'), 's');
    git(parent, 'add', '-A');
    git(parent, 'commit', '-m', 'seed');
    const parentHead = git(parent, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(inner, 'a.md'), 'a');
    const info = { subject: 'x', agent: 'owner', operation: 'create' } as const;

    expect(await commitVaultPaths(inner, lockDir, ['a.md'], info)).toEqual({ committed: false, reason: 'no-repo' });

    fs.mkdirSync(path.join(inner, '.git')); // exists but is not a usable repository
    await expect(commitVaultPaths(inner, lockDir, ['a.md'], info)).rejects.toMatchObject({
      name: 'StorageError',
      code: 'WRITE_FAILED',
    });
    expect(git(parent, 'rev-parse', 'HEAD')).toBe(parentHead);
  });

  it('commits only the given paths when another file is staged', async () => {
    fs.writeFileSync(path.join(vault, 'Mine.md'), 'mine');
    fs.writeFileSync(path.join(vault, 'Other.md'), 'other');
    git(vault, 'add', '--', 'Other.md');

    const result = await commitVaultPaths(vault, lockDir, ['Mine.md'], {
      subject: 'feat: mine',
      agent: 'owner',
      operation: 'create',
    });

    expect(result.committed).toBe(true);
    expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('Mine.md');
    expect(git(vault, 'status', '--porcelain')).toBe('A  Other.md');
  });

  it('10 concurrent commits for different files all succeed, one commit each', { timeout: 20_000 }, async () => {
    const before = commitCount(vault);
    const names = Array.from({ length: 10 }, (_, i) => `Concurrent ${i}.md`);
    for (const n of names) fs.writeFileSync(path.join(vault, n), n);

    const results = await Promise.all(
      names.map((n) =>
        commitVaultPaths(vault, lockDir, [n], { subject: `feat: ${n}`, agent: 'owner', operation: 'create' }),
      ),
    );

    expect(results.every((r) => r.committed)).toBe(true);
    expect(commitCount(vault)).toBe(before + 10);
    expect(new Set(results.map((r) => (r.committed ? r.sha : ''))).size).toBe(10);
    expect(git(vault, 'status', '--porcelain')).toBe('');
  });

  it('paths with spaces and unicode are committed', async () => {
    const name = 'Café notes ✓ 日本語.md';
    fs.mkdirSync(path.join(vault, 'Sub Folder'));
    fs.writeFileSync(path.join(vault, 'Sub Folder', name), 'x');

    const result = await commitVaultPaths(vault, lockDir, [`Sub Folder/${name}`], {
      subject: 'feat: unicode',
      agent: 'owner',
      operation: 'create',
    });

    expect(result.committed).toBe(true);
    expect(git(vault, '-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD')).toBe(
      `Sub Folder/${name}`,
    );
  });

  it('treats paths literally, not as globs or pathspec magic', async () => {
    // The glob character * and the magic prefix : cannot appear in NTFS file names, so glob safety
    // is checked with look-alike siblings: a literal "[ab].md" must not also commit a.md or b.md.
    fs.writeFileSync(path.join(vault, 'Notes [draft] #1.md'), 'a');
    fs.writeFileSync(path.join(vault, 'C# tips.md'), 'b');
    fs.writeFileSync(path.join(vault, '[ab].md'), 'c');
    fs.writeFileSync(path.join(vault, 'a.md'), 'd');
    fs.writeFileSync(path.join(vault, 'x.md'), 'e');
    const info = { subject: 'feat: literal', agent: 'owner', operation: 'create' } as const;

    await commitVaultPaths(vault, lockDir, ['Notes [draft] #1.md'], info);
    expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('Notes [draft] #1.md');

    await commitVaultPaths(vault, lockDir, ['C# tips.md'], info);
    expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('C# tips.md');

    await commitVaultPaths(vault, lockDir, ['[ab].md'], info);
    expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('[ab].md');

    // Globs and pathspec magic match no literal file, so they must fail instead of picking up x.md/a.md.
    await expect(commitVaultPaths(vault, lockDir, ['*.md'], info)).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    await expect(commitVaultPaths(vault, lockDir, [':(top)x.md'], info)).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    });
    expect(git(vault, 'status', '--porcelain').split('\n').sort()).toEqual(['?? a.md', '?? x.md']);
  });

  it('commits a deleted file', async () => {
    fs.rmSync(path.join(vault, 'Welcome.md'));
    const result = await commitVaultPaths(vault, lockDir, ['Welcome.md'], {
      subject: 'feat: delete',
      agent: 'owner',
      operation: 'delete',
    });
    expect(result.committed).toBe(true);
    expect(git(vault, 'show', '--name-status', '--format=', 'HEAD')).toBe('D\tWelcome.md');
  });

  it('rejects bad input with WRITE_FAILED and commits nothing', async () => {
    fs.writeFileSync(path.join(vault, 'Note.md'), 'hello');
    const before = commitCount(vault);
    const ok: CommitInfo = { subject: 'feat: x', agent: 'owner', operation: 'create' };
    const abs = toSlash(path.join(vault, 'Note.md'));
    fs.mkdirSync(path.join(vault, 'Sub'));
    fs.writeFileSync(path.join(vault, 'Sub', 'inner.md'), 'inner');

    const bad: Array<[string[], Partial<CommitInfo>]> = [
      [[], {}],
      [[''], {}],
      [[abs], {}],
      [['/Note.md'], {}],
      [['../Note.md'], {}],
      [['Sub/../../Note.md'], {}],
      [['..\\Note.md'], {}],
      [['.'], {}],
      [['./Note.md'], {}],
      [['Sub/'], {}],
      [['Sub/.'], {}],
      [['Sub//inner.md'], {}],
      [['Sub\\\\inner.md'], {}],
      [['Sub'], {}], // a real directory
      [['Note.md', 'Sub'], {}], // one bad path refuses the whole call
      [['Note.md'], { subject: '   ' }],
      [['Note.md'], { subject: 'a\nAgent: gateway' }],
      [['Note.md'], { operation: 'create\nAgent: gateway' }],
      [['Note.md'], { operation: '' }],
      [['Note.md'], { noteId: 'x\nOperation: delete' }],
    ];
    for (const [paths, override] of bad) {
      const err = await commitVaultPaths(vault, lockDir, paths, { ...ok, ...override }).catch((e: unknown) => e);
      expect(err, JSON.stringify([paths, override])).toBeInstanceOf(StorageError);
      expect((err as StorageError).code).toBe('WRITE_FAILED');
    }
    expect(commitCount(vault)).toBe(before);
  });

  it('wraps a failing git commit as WRITE_FAILED with the cause', async () => {
    fs.writeFileSync(path.join(vault, 'Note.md'), 'hello');
    const failing = path.join(tmp, 'failing gitconfig');
    fs.writeFileSync(failing, '[commit]\n\tcleanup = bogus\n');
    process.env.GIT_CONFIG_GLOBAL = failing;

    const err = await commitVaultPaths(vault, lockDir, ['Note.md'], {
      subject: 'feat: x',
      agent: 'owner',
      operation: 'create',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StorageError);
    expect((err as StorageError).code).toBe('WRITE_FAILED');
    expect((err as StorageError).cause).toBeDefined();
  });

  it('a refused dot/directory call changes nothing, and a later file call still commits only its file', async () => {
    fs.mkdirSync(path.join(vault, 'Sub'));
    fs.writeFileSync(path.join(vault, 'Sub', 'inner.md'), 'inner');
    fs.writeFileSync(path.join(vault, 'User-untracked.md'), 'u');
    fs.writeFileSync(path.join(vault, 'User-staged.md'), 's');
    git(vault, 'add', '--', 'User-staged.md');
    fs.writeFileSync(path.join(vault, 'Welcome.md'), 'edited by the user');
    fs.writeFileSync(path.join(vault, 'Mine.md'), 'mine');

    const snapshot = (): string =>
      [
        git(vault, 'rev-parse', 'HEAD'),
        git(vault, 'status', '--porcelain', '-uall'),
        git(vault, 'ls-files', '-s'),
        fs.readFileSync(path.join(vault, 'Welcome.md'), 'utf8'),
      ].join('\n--\n');
    const before = snapshot();
    const info: CommitInfo = { subject: 'feat: x', agent: 'owner', operation: 'update' };

    for (const bad of ['.', 'Sub', 'Sub/']) {
      await expect(commitVaultPaths(vault, lockDir, [bad], info)).rejects.toMatchObject({ code: 'WRITE_FAILED' });
      await expect(commitVaultPaths(vault, lockDir, ['Mine.md', bad], info)).rejects.toMatchObject({
        code: 'WRITE_FAILED',
      });
      expect(snapshot()).toBe(before);
    }

    const result = await commitVaultPaths(vault, lockDir, ['Mine.md'], info);
    expect(result.committed).toBe(true);
    expect(git(vault, 'show', '--name-only', '--format=', 'HEAD')).toBe('Mine.md');
    expect(git(vault, 'status', '--porcelain', '-uall').split('\n').sort()).toEqual([
      ' M Welcome.md',
      '?? Sub/inner.md',
      '?? User-untracked.md',
      'A  User-staged.md',
    ]);
    expect(fs.readFileSync(path.join(vault, 'Welcome.md'), 'utf8')).toBe('edited by the user');
  });

  it('refuses a link (junction/symlink) that points at a directory', async () => {
    // Creating links may need privileges on some systems; skip quietly where it is not allowed.
    fs.mkdirSync(path.join(vault, 'Real Dir'));
    fs.writeFileSync(path.join(vault, 'Real Dir', 'inner.md'), 'inner');
    try {
      fs.symlinkSync(path.join(vault, 'Real Dir'), path.join(vault, 'Link'), 'junction');
    } catch {
      return;
    }
    const before = commitCount(vault);
    const statusBefore = git(vault, 'status', '--porcelain', '-uall');
    await expect(
      commitVaultPaths(vault, lockDir, ['Link'], { subject: 'x', agent: 'owner', operation: 'update' }),
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(commitCount(vault)).toBe(before);
    expect(git(vault, 'status', '--porcelain', '-uall')).toBe(statusBefore);
  });

  it('makes the first commit of a repository with an unborn HEAD, leaving other staged files staged', async () => {
    const fresh = path.join(tmp, 'fresh repo');
    fs.mkdirSync(fresh);
    git(fresh, 'init', '-b', 'main');
    fs.writeFileSync(path.join(fresh, 'Mine.md'), 'mine');
    fs.writeFileSync(path.join(fresh, 'Other.md'), 'other');
    git(fresh, 'add', '--', 'Other.md');

    const result = await commitVaultPaths(fresh, lockDir, ['Mine.md'], {
      subject: 'feat: first',
      agent: 'owner',
      operation: 'create',
    });

    expect(result.committed).toBe(true);
    expect(commitCount(fresh)).toBe(1);
    expect(git(fresh, 'show', '--name-only', '--format=', 'HEAD')).toBe('Mine.md');
    expect(git(fresh, 'status', '--porcelain')).toBe('A  Other.md');
  });
});
