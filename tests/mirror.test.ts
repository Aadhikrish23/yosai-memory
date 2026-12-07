import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/main.js';
import { initVault } from '../src/vault/bootstrap.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

let tmp: string;
let vault: string;
let repo: string;
let list: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai mirror ')));
  vault = path.join(tmp, 'Yosai Memory');
  const state = path.join(tmp, '_gateway-state');
  repo = path.join(tmp, 'my repo');
  list = path.join(tmp, 'list.json');
  fs.mkdirSync(vault, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  await initVault({ vaultPath: vault, statePath: state }, { apply: true });
  env = { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function cli(argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdin: Readable.from([]),
    stdout: { write: (s: string) => ((out += s), true) },
    stderr: { write: (s: string) => ((err += s), true) },
    env: { ...env, ...extraEnv },
    isTTY: false,
  });
  return { code, out, err };
}

function source(name: string, content: string | Buffer): string {
  const file = path.join(repo, name);
  fs.writeFileSync(file, content);
  return file;
}

function pages(entries: Any[]): void {
  fs.writeFileSync(list, JSON.stringify({ pages: entries }));
}

const page = (src: string, title: string, extra: Any = {}): Any => ({
  project: 'App',
  source: src,
  folder: '02-Projects/Group/App',
  title,
  ...extra,
});

async function mirror(...more: string[]): Promise<{ code: number; rows: Any[] }> {
  const r = await cli(['mirror', '--list', list, '--json', ...more]);
  expect(r.out, r.err).not.toBe('');
  return { code: r.code, rows: JSON.parse(r.out).items };
}

const target = (title: string): string => path.join(vault, '02-Projects', 'Group', 'App', `${title}.md`);
const statuses = (rows: Any[]): string[] => rows.map((r) => r.status);

describe('yosai mirror', () => {
  it('dry run writes nothing; apply creates a clean-named tagged copy; a second run changes nothing', async () => {
    pages([page(source('SRS.md', '# Needs\r\n\r\nPlays games.\r\n'), 'App Requirements')]);
    expect(statuses((await mirror()).rows)).toEqual(['create']);
    expect(fs.existsSync(target('App Requirements'))).toBe(false);

    expect(statuses((await mirror('--apply')).rows)).toEqual(['create']);
    const first = fs.readFileSync(target('App Requirements'), 'utf8');
    expect(first).toContain('Plays games.');
    expect(first).toContain('Copy of `');
    expect(first).toMatch(/- mirror/);

    expect(statuses((await mirror('--apply')).rows)).toEqual(['unchanged']);
    expect(fs.readFileSync(target('App Requirements'), 'utf8')).toBe(first);
  });

  it('updates the copy when the source changes, overwriting an edit made in the vault', async () => {
    const src = source('SRS.md', 'one\n');
    pages([page(src, 'App Requirements')]);
    await mirror('--apply');
    fs.appendFileSync(target('App Requirements'), 'edited in obsidian\n');
    fs.writeFileSync(src, 'two\n');
    expect(statuses((await mirror('--apply')).rows)).toEqual(['update']);
    const text = fs.readFileSync(target('App Requirements'), 'utf8');
    expect(text).toContain('two');
    expect(text).not.toContain('edited in obsidian');
  });

  it('never overwrites a page that is not a copy', async () => {
    fs.mkdirSync(path.dirname(target('x')), { recursive: true });
    const mine = '---\nid: mem-11111111-1111-4111-8111-111111111111\ntype: project\ntitle: App Status\nstatus: draft\ntier: auto\nsensitivity: normal\ncreated: 2026-01-01T00:00:00.000Z\nupdated: 2026-01-01T00:00:00.000Z\ncreated_by: owner\nupdated_by: owner\nsource: owner\ntags: []\nlinks: []\n---\nmy words\n';
    fs.writeFileSync(target('App Status'), mine);
    pages([page(source('README.md', 'other\n'), 'App Status')]);
    const r = await mirror('--apply');
    expect(r.code).toBe(1);
    expect(r.rows[0]).toMatchObject({ status: 'failed', reason: 'not a copy page' });
    expect(fs.readFileSync(target('App Status'), 'utf8')).toBe(mine);
  });

  it('skips a secret, a missing file, an oversized one and a binary one, and still does the rest', async () => {
    pages([
      page(source('secret.md', 'password: Hunter2pass!\n'), 'App Secret'),
      page(path.join(repo, 'gone.md'), 'App Gone'),
      page(source('big.md', 'a '.repeat(100_001)), 'App Big'),
      page(source('bin.md', Buffer.from([0, 1, 2, 255])), 'App Bin'),
      page(source('ok.md', 'fine\n'), 'App Plan'),
    ]);
    const r = await mirror('--apply');
    expect(statuses(r.rows)).toEqual(['skipped', 'skipped', 'skipped', 'skipped', 'create']);
    expect(r.rows[0].reason).toContain('secret');
    expect(fs.readdirSync(path.dirname(target('x')))).toEqual(['App Plan.md']);
    expect(JSON.stringify(r.rows)).not.toContain('Hunter2pass');
  });

  it('--project limits the run', async () => {
    const src = source('a.md', 'a\n');
    pages([page(src, 'App Plan'), page(src, 'Other Plan', { project: 'Other', folder: '02-Projects/Other' })]);
    expect((await mirror('--project', 'Other')).rows.map((r) => r.title)).toEqual(['Other Plan']);
  });

  it('refuses a bad list as a whole and writes nothing', async () => {
    const src = source('a.md', 'a\n');
    const bad: Any[][] = [
      [page(src, 'X', { folder: '04-Memory' })],
      [page(src, 'X', { folder: '02-Projects/../04-Memory' })],
      [page(src, 'X', { folder: '01-Identity/x' })],
      [page('relative.md', 'X')],
      [page(src, 'Same'), page(src, 'same')],
      [page(src, 'X', { extra: 1 })],
    ];
    for (const entries of bad) {
      pages(entries);
      const r = await cli(['mirror', '--list', list, '--apply']);
      expect(r.code, JSON.stringify(entries)).toBe(1);
    }
    expect(fs.readdirSync(path.join(vault, '04-Memory'))).toEqual(['README.md']);
  });

  it('copies a flagged file only while every flagged line is one the owner cleared', async () => {
    const line = 'password: Hunter2pass!';
    const cleared = createHash('sha256').update(line).digest('hex').slice(0, 16);
    const src = source('a.md', `intro\r\n${line}\r\n`);
    pages([page(src, 'App Plan', { reviewedLines: [cleared] })]);
    expect(statuses((await mirror('--apply')).rows)).toEqual(['create']);
    fs.appendFileSync(src, 'password: Another9secret!\n');
    expect((await mirror('--apply')).rows[0]).toMatchObject({ status: 'skipped' });
  });

  it('does not pile up copies beside a page it cannot read', async () => {
    fs.mkdirSync(path.dirname(target('x')), { recursive: true });
    fs.writeFileSync(target('App Plan'), '---\nsensitivity: secret\n---\nmine\n');
    pages([page(source('a.md', 'a\n'), 'App Plan')]);
    expect((await mirror()).rows[0]).toMatchObject({ status: 'failed', reason: 'unreadable page at that path' });
    await mirror('--apply');
    expect(fs.readdirSync(path.dirname(target('x')))).toEqual(['App Plan.md']);
  });

  it('does not follow a junction out of the allowed areas', async () => {
    fs.symlinkSync(path.join(vault, '04-Memory'), path.join(vault, '02-Projects', 'J'), 'junction');
    pages([page(source('a.md', 'a\n'), 'Via J', { folder: '02-Projects/J' })]);
    expect((await mirror('--apply')).rows[0]).toMatchObject({ status: 'failed', reason: 'page leaves the allowed folders' });
    expect(fs.readdirSync(path.join(vault, '04-Memory'))).toEqual(['README.md']);
  });

  it('an empty source is unchanged on the second run', async () => {
    pages([page(source('a.md', '\r\n\r\n  \n'), 'App Plan')]);
    await mirror('--apply');
    expect(statuses((await mirror('--apply')).rows)).toEqual(['unchanged']);
  });

  it('refuses in the dry run what apply would refuse', async () => {
    const src = source('a.md', 'a\n');
    for (const extra of [{ title: 'Case sensitivity' }, { title: ' ' }, { folder: '02-Projects/a/b/c/d/e/f' }, { folder: '02-Projects/App.md' }]) {
      pages([page(src, 'X', extra)]);
      expect((await cli(['mirror', '--list', list])).code, JSON.stringify(extra)).toBe(1);
    }
  });

  it('is owner only', async () => {
    pages([page(source('a.md', 'a\n'), 'App Plan')]);
    const r = await cli(['mirror', '--list', list, '--apply'], { YOSAI_AGENT: 'claude-code' });
    expect(r.code).not.toBe(0);
    expect(fs.existsSync(target('App Plan'))).toBe(false);
  });
});
