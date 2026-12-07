import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathSecurityError } from '../src/security/vault-path.js';
import { commitVaultPaths } from '../src/vault/git-commit.js';
import { gitLogForPath } from '../src/vault/git-log.js';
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

async function commit(rel: string, content: string, subject: string, agent: 'owner' | 'claude-code', operation: string): Promise<string> {
  const abs = path.join(vault, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  const r = await commitVaultPaths(vault, lockDir, [rel], { subject, agent, operation });
  if (!r.committed) throw new Error('no commit');
  return r.sha;
}

beforeEach(async () => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai gitlog ')));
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

describe('gitLogForPath', () => {
  it('returns the commits of a path newest first with agent and operation trailers', async () => {
    const first = await commit('03-Knowledge/a.md', 'one', 'feat: create a', 'claude-code', 'create');
    const second = await commit('03-Knowledge/a.md', 'one two', 'feat: update a', 'owner', 'update');
    await commit('03-Knowledge/other.md', 'x', 'feat: other', 'owner', 'create');

    const log = await gitLogForPath(vault, '03-Knowledge/a.md', 20);
    expect(log).toHaveLength(2);
    expect(log[0]).toMatchObject({ sha: second, subject: 'feat: update a', agent: 'owner', operation: 'update' });
    expect(log[1]).toMatchObject({ sha: first, subject: 'feat: create a', agent: 'claude-code', operation: 'create' });
    for (const rec of log) {
      expect(rec.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(rec.author).toBe('yosai-gateway');
      expect(new Date(rec.date).toISOString().length).toBeGreaterThan(10);
      expect(Object.keys(rec).sort()).toEqual(['agent', 'author', 'date', 'operation', 'sha', 'subject']);
    }
  });

  it('honours the limit', async () => {
    for (let i = 0; i < 5; i++) await commit('a.md', `v${i}`, `commit ${i}`, 'owner', 'update');
    expect(await gitLogForPath(vault, 'a.md', 3)).toHaveLength(3);
    expect((await gitLogForPath(vault, 'a.md', 3))[0]!.subject).toBe('commit 4');
    expect(await gitLogForPath(vault, 'a.md', 100)).toHaveLength(5);
  });

  it('rejects a hostile limit', async () => {
    for (const bad of [0, -1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e9, '5' as unknown as number]) {
      await expect(gitLogForPath(vault, 'Welcome.md', bad)).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('does not cross a rename: the history of the new name starts at the rename', async () => {
    const body = 'A long enough body so that git detects the rename. '.repeat(20);
    await commit('Old Name.md', body, 'create the note', 'claude-code', 'create');
    fs.mkdirSync(path.join(vault, 'moved'));
    git(vault, 'mv', 'Old Name.md', 'moved/New Name.md');
    git(vault, 'commit', '-m', 'move the note', '-m', ['Agent: owner', 'Operation: move'].join(String.fromCharCode(10)));
    await commit('moved/New Name.md', `${body} more`, 'edit the note', 'owner', 'update');

    const log = await gitLogForPath(vault, 'moved/New Name.md', 20);
    expect(log.map((c) => c.subject)).toEqual(['edit the note', 'move the note']);
    expect(JSON.stringify(log)).not.toContain('Old Name');
    // The old name keeps its own commits (the create and the rename that removed it).
    expect((await gitLogForPath(vault, 'Old Name.md', 20)).map((c) => c.subject)).toEqual(['move the note', 'create the note']);
  });

  describe('no copy or rename heuristic: a visible note never shows the commits of another file', () => {
    const lines = (from: number, to: number): string =>
      Array.from({ length: to - from }, (_, i) => `line ${from + i}: the quick brown fox number ${from + i} jumps over the lazy dog`).join('\n');
    const hiddenShas = (rel: string): string[] => git(vault, 'log', '--all', '--format=%H', '--', rel).split('\n').filter(Boolean);

    async function hiddenWithHistory(rel: string, body: string): Promise<string[]> {
      await commit(rel, body, 'hidden: create', 'owner', 'create');
      await commit(rel, `${body}\nadded`, 'hidden: edit 1', 'owner', 'update');
      await commit(rel, `${body}\nadded\nagain`, 'hidden: edit 2', 'owner', 'update');
      return hiddenShas(rel);
    }

    it('the commit count does not depend on how much the text resembles a hidden file (no oracle)', async () => {
      const hiddenBody = lines(0, 100);
      const secret = await hiddenWithHistory('hidden.md', hiddenBody);
      expect(secret).toHaveLength(3);
      const variants: Record<string, string> = {
        'exact copy': `${hiddenBody}\nadded\nagain`,
        'about 65 percent similar': `${lines(0, 65)}\n${lines(500, 535)}`,
        'one word changed': `${hiddenBody}\nadded\nagain`.replace('number 50 ', 'number fifty '),
        unrelated: lines(2000, 2100),
      };
      const counts: Record<string, number> = {};
      for (const [name, body] of Object.entries(variants)) {
        const rel = `${name.replaceAll(' ', '-')}.md`;
        await commit(rel, body, `${name}: create`, 'claude-code', 'create');
        const edit = await commit(rel, `${body}\nmine`, `${name}: edit`, 'claude-code', 'update');
        const log = await gitLogForPath(vault, rel, 20);
        counts[name] = log.length;
        expect(log[0]!.sha).toBe(edit);
        for (const sha of secret) expect(log.map((c) => c.sha), name).not.toContain(sha);
        expect(JSON.stringify(log)).not.toContain('hidden:');
      }
      expect(Object.values(counts)).toEqual([2, 2, 2, 2]);
    });

    it('a copy that is later renamed has only its own commits', async () => {
      const body = lines(0, 80);
      const secret = await hiddenWithHistory('hidden.md', body);
      await commit('copy.md', body, 'copy: create', 'claude-code', 'create');
      git(vault, 'mv', 'copy.md', 'renamed.md');
      git(vault, 'commit', '-m', 'move the copy', '-m', ['Agent: owner', 'Operation: move'].join(String.fromCharCode(10)));
      const edit = await commit('renamed.md', `${body}\nmine`, 'renamed: edit', 'owner', 'update');
      const log = await gitLogForPath(vault, 'renamed.md', 20);
      expect(log.map((c) => c.subject)).toEqual(['renamed: edit', 'move the copy']);
      expect(log[0]!.sha).toBe(edit);
      for (const sha of secret) expect(log.map((c) => c.sha)).not.toContain(sha);
    });

    it('a subject that imitates a status line or a record separator changes nothing', async () => {
      const body = lines(0, 80);
      await commit('plain.md', body, 'one', 'owner', 'create');
      fs.writeFileSync(path.join(vault, 'plain.md'), `${body}\nx`);
      git(vault, 'add', 'plain.md');
      const msg = path.join(tmp, 'status.txt');
      fs.writeFileSync(msg, ['C100\tplain.md\tevil.md', '', 'body', '', 'Agent: owner', 'Operation: C100\tplain.md\tevil.md', ''].join(String.fromCharCode(10)));
      git(vault, 'commit', '-F', msg, 'plain.md');
      const log = await gitLogForPath(vault, 'plain.md', 20);
      expect(log).toHaveLength(2);
      expect(log[0]!.subject).toBe('C100 plain.md evil.md');
    });
  });

  it('accepts a name that starts with a dash and never reads it as an option', async () => {
    await commit('-x.md', 'dash', 'dash note', 'owner', 'create');
    await commit('--output=evil.md', 'completely different text', 'option-like note', 'owner', 'create');
    expect((await gitLogForPath(vault, '-x.md', 20)).map((c) => c.subject)).toEqual(['dash note']);
    expect((await gitLogForPath(vault, '--output=evil.md', 20)).map((c) => c.subject)).toEqual(['option-like note']);
    expect(await gitLogForPath(vault, '--no-such-flag', 20)).toEqual([]);
    expect(fs.existsSync(path.join(vault, 'evil.md'))).toBe(false);
    expect(fs.existsSync(path.join(vault, 'evil'))).toBe(false);
  });

  it('reports a gateway subject with the current path, and a hand-made subject verbatim', async () => {
    await commit('New Name.md', 'text one', 'memory_create: New Name.md', 'claude-code', 'memory_create');
    // One commit that touched two files, with a gateway-style subject naming the other one.
    fs.writeFileSync(path.join(vault, 'New Name.md'), 'text two');
    fs.writeFileSync(path.join(vault, 'Other Note.md'), 'other');
    git(vault, 'add', '--', 'New Name.md', 'Other Note.md');
    git(vault, 'commit', '-m', 'memory_update: Other Note.md', '-m', ['Agent: owner', 'Operation: memory_update'].join(String.fromCharCode(10)));
    // A commit made by hand keeps its subject, whatever it names.
    fs.writeFileSync(path.join(vault, 'New Name.md'), 'text three');
    git(vault, 'add', '--', 'New Name.md');
    git(vault, 'commit', '-m', 'vault backup: touched Hidden Private.md too', '-m', ['Agent: owner', 'Operation: backup'].join(String.fromCharCode(10)));
    const log = await gitLogForPath(vault, 'New Name.md', 20);
    expect(log.map((c) => c.subject)).toEqual([
      'vault backup: touched Hidden Private.md too',
      'memory_update: New Name.md',
      'memory_create: New Name.md',
    ]);
  });

  it('gives [] for an untracked path, an unborn repository, and a folder without .git', async () => {
    fs.writeFileSync(path.join(vault, 'untracked.md'), 'x');
    expect(await gitLogForPath(vault, 'untracked.md', 20)).toEqual([]);
    expect(await gitLogForPath(vault, 'does/not/exist.md', 20)).toEqual([]);

    const plain = path.join(tmp, 'plain folder');
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'a.md'), 'a');
    expect(await gitLogForPath(plain, 'a.md', 20)).toEqual([]);

    const unborn = path.join(tmp, 'unborn');
    fs.mkdirSync(unborn);
    git(unborn, 'init', '-b', 'main');
    fs.writeFileSync(path.join(unborn, 'a.md'), 'a');
    expect(await gitLogForPath(unborn, 'a.md', 20)).toEqual([]);

    const broken = path.join(tmp, 'broken');
    fs.mkdirSync(path.join(broken, '.git'), { recursive: true });
    expect(await gitLogForPath(broken, 'a.md', 20)).toEqual([]);
  });

  it('never falls back to the history of a parent repository', async () => {
    const parent = path.join(tmp, 'parent repo');
    const inner = path.join(parent, 'inner vault');
    fs.mkdirSync(inner, { recursive: true });
    git(parent, 'init', '-b', 'main');
    fs.writeFileSync(path.join(inner, 'a.md'), 'a');
    git(parent, 'add', '-A');
    git(parent, 'commit', '-m', 'in parent');
    expect(await gitLogForPath(inner, 'a.md', 20)).toEqual([]);
  });

  it('works for names with spaces and unicode', async () => {
    const rel = '03-Knowledge/Café résumé 日本語 (a1b2c3).md';
    await commit(rel, 'x', 'feat: unicode', 'owner', 'create');
    const log = await gitLogForPath(vault, rel, 20);
    expect(log).toHaveLength(1);
    expect(log[0]!.subject).toBe('feat: unicode');
  });

  it('treats the path literally: brackets and braces are not globs', async () => {
    await commit('a.md', 'x', 'only a', 'owner', 'create');
    await commit('b.md', 'y', 'only b', 'owner', 'create');
    await commit('a-b.md', 'z', 'only a-b', 'owner', 'create');
    for (const rel of ['[ab].md', '{a,b}.md', 'a-[b].md', 'sub/a.md']) {
      expect(await gitLogForPath(vault, rel, 20)).toEqual([]);
    }
  });

  it('rejects hostile paths before running git', async () => {
    const bad = [
      '',
      '..',
      '../x.md',
      'a/../b.md',
      '..\\x.md',
      '/abs/x.md',
      '\\abs\\x.md',
      'C:/x.md',
      'C:\\x.md',
      'a:b.md',
      '*.md',
      '?.md',
      ':(top)a.md',
      'a /b.md',
      'a./b.md',
      'a\u0000b.md',
      'a\nb.md',
      'a\\b.md',
      './a.md',
      'a//b.md',
      'a/',
      '.',
      'a/./b.md',
      '.git/config',
      '.git',
      '.GIT/config',
      '.obsidian/x.md',
      '_gateway-state/x.md',
      'x'.repeat(5000),
    ];
    for (const rel of bad) {
      await expect(gitLogForPath(vault, rel, 20), JSON.stringify(rel).slice(0, 40)).rejects.toBeInstanceOf(PathSecurityError);
    }
    await expect(gitLogForPath(vault, undefined as unknown as string, 20)).rejects.toBeInstanceOf(PathSecurityError);
  });

  it('parses a message with newlines, percent signs, control characters and fake records', async () => {
    fs.writeFileSync(path.join(vault, 'n.md'), 'x');
    git(vault, 'add', 'n.md');
    const fake = `\u001e${'a'.repeat(40)}`;
    const message = `evil %H %an %x00 %(trailers) subject ${fake} \u0007bell\ncontinued line\n\nbody with Operation: nope\n\nAgent: first%agent\nAgent: second\nOperation: op%n%x1e name\n`;
    const msgFile = path.join(tmp, 'msg.txt');
    fs.writeFileSync(msgFile, message);
    git(vault, 'commit', '--cleanup=verbatim', '-F', msgFile, 'n.md');
    await commit('n.md', 'xy', 'plain', 'owner', 'update');

    const log = await gitLogForPath(vault, 'n.md', 20);
    expect(log).toHaveLength(2);
    expect(log[0]!.subject).toBe('plain');
    const evil = log[1]!;
    expect(evil.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(evil.sha).not.toBe('a'.repeat(40));
    expect(evil.subject).toContain('evil %H %an %x00 %(trailers) subject');
    expect(evil.subject).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(evil.subject).toContain('continued line');
    expect(evil.agent).toBe('first%agent');
    expect(evil.operation).toBe('op%n%x1e name');
    expect(evil.author).toBe('yosai-test');
  });

  it('caps field lengths', async () => {
    fs.writeFileSync(path.join(vault, 'big.md'), 'x');
    git(vault, 'add', 'big.md');
    const msgFile = path.join(tmp, 'big.txt');
    fs.writeFileSync(msgFile, `${'s'.repeat(5000)}\n\nAgent: ${'g'.repeat(5000)}\nOperation: ${'o'.repeat(5000)}\n`);
    git(vault, 'commit', '-F', msgFile, 'big.md');
    const [rec] = await gitLogForPath(vault, 'big.md', 5);
    expect(rec!.subject.length).toBeLessThanOrEqual(300);
    expect(rec!.agent!.length).toBeLessThanOrEqual(100);
    expect(rec!.operation!.length).toBeLessThanOrEqual(100);
  });

  it('leaves out agent and operation when a commit has no such trailers', async () => {
    fs.writeFileSync(path.join(vault, 'h.md'), 'x');
    git(vault, 'add', 'h.md');
    git(vault, 'commit', '-m', 'by hand', 'h.md');
    const [rec] = await gitLogForPath(vault, 'h.md', 5);
    expect(rec).toBeDefined();
    expect(rec!.subject).toBe('by hand');
    expect('agent' in rec!).toBe(false);
    expect('operation' in rec!).toBe(false);
  });

  it('ignores repository settings that change the output format', async () => {
    await commit('c.md', 'x', 'feat: ünïcode subject', 'owner', 'create');
    git(vault, 'config', 'format.pretty', 'oneline');
    git(vault, 'config', 'log.showSignature', 'true');
    git(vault, 'config', 'log.decorate', 'full');
    git(vault, 'config', 'i18n.logOutputEncoding', 'latin1');
    git(vault, 'config', 'core.pager', 'false');
    const log = await gitLogForPath(vault, 'c.md', 5);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ subject: 'feat: ünïcode subject', agent: 'owner', operation: 'create' });
  });
});
