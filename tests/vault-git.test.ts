import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureVaultGit } from '../src/vault/git.js';

let tmp: string;
let vault: string;
let savedEnv: Record<string, string | undefined>;

const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

// Same per-command identity/config flags as the module under test, so the tests never depend on
// (or touch) the user's global git config.
const TEST_FLAGS = [
  '-c',
  'user.name=yosai-test',
  '-c',
  'user.email=test@localhost',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.autocrlf=false',
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...TEST_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function toSlash(p: string): string {
  return p.replaceAll('\\', '/');
}

/** A global config under which `git commit` (but not init/add) fails: an invalid cleanup mode. */
function failingCommitConfig(): string {
  const file = path.join(tmp, 'failing gitconfig');
  fs.writeFileSync(file, '[commit]\n\tcleanup = bogus\n');
  return file;
}

function commitCount(cwd: string): number {
  return Number(git(cwd, 'rev-list', '--count', 'HEAD'));
}

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai git ')));
  // Never read the machine's global/system git config (it could run hooks or change behaviour).
  const emptyConfig = path.join(tmp, 'empty gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
  vault = path.join(tmp, 'My Vault', 'Yosai Memory');
  fs.mkdirSync(path.join(vault, '.obsidian'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'Welcome.md'), 'Welcome');
  fs.writeFileSync(path.join(vault, '.obsidian', 'app.json'), '{}');
  fs.writeFileSync(path.join(vault, '.obsidian', 'workspace.json'), '{}');
  fs.writeFileSync(path.join(vault, '.obsidian', 'workspaces.json'), '{}');
  fs.writeFileSync(path.join(vault, '.obsidian', 'workspace-mobile.json'), '{}');
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  // Git object files are read-only on Windows, hence force.
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ensureVaultGit', () => {
  it('dry run does not create .git', async () => {
    const report = await ensureVaultGit(vault, { apply: false });
    expect(report).toEqual({ initialized: true, committed: true, ignoreWritten: true });
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
  });

  it("apply creates a repo with exactly one commit whose message contains 'Operation: init'", async () => {
    const report = await ensureVaultGit(vault, { apply: true });
    expect(report).toEqual({ initialized: true, committed: true, ignoreWritten: true });
    expect(commitCount(vault)).toBe(1);
    const message = git(vault, 'log', '-1', '--format=%B');
    expect(message).toBe('chore: initialise vault\n\nAgent: gateway\nOperation: init');
    expect(git(vault, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(git(vault, 'log', '-1', '--format=%an <%ae>')).toBe('yosai-gateway <gateway@localhost>');
    expect(git(vault, 'status', '--porcelain')).toBe('');
  });

  it('writes the expected .gitignore', async () => {
    await ensureVaultGit(vault, { apply: true });
    expect(fs.readFileSync(path.join(vault, '.gitignore'), 'utf8')).toBe(
      ['.obsidian/workspace*.json', '.obsidian/cache', '.trash/', ''].join('\n'),
    );
  });

  it('workspace*.json files are not tracked but app.json and Welcome.md are', async () => {
    await ensureVaultGit(vault, { apply: true });
    const tracked = git(vault, 'ls-files').split('\n').sort();
    expect(tracked).toContain('Welcome.md');
    expect(tracked).toContain('.obsidian/app.json');
    expect(tracked).not.toContain('.obsidian/workspace.json');
    expect(tracked).not.toContain('.obsidian/workspaces.json');
    expect(tracked).not.toContain('.obsidian/workspace-mobile.json');
  });

  it('second call changes nothing', async () => {
    await ensureVaultGit(vault, { apply: true });
    const head = git(vault, 'rev-parse', 'HEAD');
    const second = await ensureVaultGit(vault, { apply: true });
    expect(second).toEqual({ initialized: false, committed: false, ignoreWritten: false });
    expect(commitCount(vault)).toBe(1);
    expect(git(vault, 'rev-parse', 'HEAD')).toBe(head);
  });

  it('an existing repository is left untouched', async () => {
    git(vault, 'init', '-b', 'trunk');
    git(vault, 'add', '-A');
    git(vault, 'commit', '-m', 'existing history');
    fs.writeFileSync(path.join(vault, 'Later.md'), 'uncommitted');
    const head = git(vault, 'rev-parse', 'HEAD');

    const report = await ensureVaultGit(vault, { apply: true });

    expect(report).toEqual({ initialized: false, committed: false, ignoreWritten: false });
    expect(commitCount(vault)).toBe(1);
    expect(git(vault, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(vault, 'symbolic-ref', '--short', 'HEAD')).toBe('trunk');
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
    expect(git(vault, 'status', '--porcelain')).toContain('Later.md');
  });

  it('a .git without any commit is reported as incomplete and nothing is changed', async () => {
    git(vault, 'init', '-b', 'main');
    const before = fs.readdirSync(path.join(vault, '.git')).sort();

    const applied = await ensureVaultGit(vault, { apply: true });
    const dry = await ensureVaultGit(vault, { apply: false });

    const expected = { initialized: false, committed: false, ignoreWritten: false, incompleteRepo: true };
    expect(applied).toEqual(expected);
    expect(dry).toEqual(expected);
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
    expect(fs.readdirSync(path.join(vault, '.git')).sort()).toEqual(before);
    expect(() => git(vault, 'rev-parse', '--verify', 'HEAD')).toThrow();
  });

  it('an empty .git folder is incomplete even when a parent repository has commits', async () => {
    const parent = path.join(tmp, 'parent with history');
    const inner = path.join(parent, 'vault inside');
    fs.mkdirSync(inner, { recursive: true });
    git(parent, 'init', '-b', 'main');
    fs.writeFileSync(path.join(parent, 'a.md'), 'a');
    git(parent, 'add', '-A');
    git(parent, 'commit', '-m', 'parent history');
    fs.mkdirSync(path.join(inner, '.git'));

    expect(await ensureVaultGit(inner, { apply: true })).toEqual({
      initialized: false,
      committed: false,
      ignoreWritten: false,
      incompleteRepo: true,
    });
    expect(fs.existsSync(path.join(inner, '.gitignore'))).toBe(false);
  });

  it('a repository whose HEAD is unborn but has commits on another branch is left untouched', async () => {
    git(vault, 'init', '-b', 'main');
    git(vault, 'add', '-A');
    git(vault, 'commit', '-m', 'history');
    git(vault, 'checkout', '--orphan', 'fresh');

    expect(await ensureVaultGit(vault, { apply: true })).toEqual({
      initialized: false,
      committed: false,
      ignoreWritten: false,
    });
  });

  it('dry run on an existing repository reports nothing to do', async () => {
    git(vault, 'init', '-b', 'main');
    git(vault, 'add', '-A');
    git(vault, 'commit', '-m', 'history');
    expect(await ensureVaultGit(vault, { apply: false })).toEqual({
      initialized: false,
      committed: false,
      ignoreWritten: false,
    });
  });

  it('an existing .gitignore is not overwritten', async () => {
    const mine = 'my-private-stuff/\n';
    fs.writeFileSync(path.join(vault, '.gitignore'), mine);
    const report = await ensureVaultGit(vault, { apply: true });
    expect(report).toEqual({ initialized: true, committed: true, ignoreWritten: false });
    expect(fs.readFileSync(path.join(vault, '.gitignore'), 'utf8')).toBe(mine);
    expect(commitCount(vault)).toBe(1);
  });

  it('a vault inside a parent git repository still gets its own repository', async () => {
    const parent = path.join(tmp, 'parent repo');
    const inner = path.join(parent, 'vault inside');
    fs.mkdirSync(inner, { recursive: true });
    git(parent, 'init', '-b', 'main');
    fs.writeFileSync(path.join(inner, 'Note.md'), 'note');

    const report = await ensureVaultGit(inner, { apply: true });

    expect(report).toEqual({ initialized: true, committed: true, ignoreWritten: true });
    expect(fs.existsSync(path.join(inner, '.git'))).toBe(true);
    expect(git(inner, 'rev-parse', '--show-toplevel')).toBe(toSlash(inner));
    expect(commitCount(inner)).toBe(1);
    // The parent repository has no commits and was not modified.
    expect(() => git(parent, 'rev-parse', '--verify', 'HEAD')).toThrow();
  });

  it('does not run hooks from a global core.hooksPath', async () => {
    const hooks = path.join(tmp, 'global hooks');
    const marker = path.join(tmp, 'hook-ran.txt');
    fs.mkdirSync(hooks);
    for (const name of ['pre-commit', 'commit-msg', 'post-commit', 'post-checkout', 'post-merge']) {
      fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} >> "${toSlash(marker)}"\n`, { mode: 0o755 });
    }
    const config = path.join(tmp, 'hooks gitconfig');
    fs.writeFileSync(config, `[core]\n\thooksPath = ${toSlash(hooks)}\n`);
    process.env.GIT_CONFIG_GLOBAL = config;

    // Sanity check that these hooks really fire when nothing neutralises them.
    const control = path.join(tmp, 'control');
    fs.mkdirSync(control);
    git(control, 'init', '-b', 'main');
    fs.writeFileSync(path.join(control, 'a.md'), 'a');
    git(control, 'add', '-A');
    git(control, 'commit', '-m', 'control');
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);

    const report = await ensureVaultGit(vault, { apply: true });

    expect(report.committed).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('ignores GIT_DIR from the environment', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    process.env.GIT_DIR = elsewhere;

    let report;
    try {
      report = await ensureVaultGit(vault, { apply: true });
    } finally {
      delete process.env.GIT_DIR;
    }

    expect(report).toEqual({ initialized: true, committed: true, ignoreWritten: true });
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(commitCount(vault)).toBe(1);
    expect(git(vault, 'rev-parse', '--show-toplevel')).toBe(toSlash(vault));
  });

  it('rolls back a half-made repository when the commit fails, so a retry can succeed', async () => {
    const goodConfig = process.env.GIT_CONFIG_GLOBAL as string;
    process.env.GIT_CONFIG_GLOBAL = failingCommitConfig();

    await expect(ensureVaultGit(vault, { apply: true })).rejects.toThrow(
      /git initialisation failed and was rolled back/,
    );
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(vault, '.gitignore'))).toBe(false);
    expect(fs.existsSync(path.join(vault, 'Welcome.md'))).toBe(true);

    process.env.GIT_CONFIG_GLOBAL = goodConfig;
    const report = await ensureVaultGit(vault, { apply: true });
    expect(report).toEqual({ initialized: true, committed: true, ignoreWritten: true });
    expect(commitCount(vault)).toBe(1);
  });

  it('keeps a pre-existing .gitignore when rolling back', async () => {
    process.env.GIT_CONFIG_GLOBAL = failingCommitConfig();
    fs.writeFileSync(path.join(vault, '.gitignore'), 'mine/\n');

    await expect(ensureVaultGit(vault, { apply: true })).rejects.toThrow(/rolled back/);
    expect(fs.readFileSync(path.join(vault, '.gitignore'), 'utf8')).toBe('mine/\n');
    expect(fs.existsSync(path.join(vault, '.git'))).toBe(false);
  });
});
