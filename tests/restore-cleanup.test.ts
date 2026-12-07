import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/main.js';

let root: string;
let vault: string;
let state: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai-restore-'));
  vault = path.join(root, 'vault');
  state = path.join(root, 'state');
  fs.mkdirSync(path.join(vault, '02-Projects'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: vault });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  let out = '';
  const io = {
    stdin: new PassThrough(),
    stdout: { write: (c: string) => (out += c) },
    stderr: { write: (c: string) => (out += c) },
    env: { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state, ...env },
    isTTY: false,
  };
  const code = await runCli(args, io);
  return { code, out };
}

const REL = '02-Projects/Plan.md';
const file = (): string => path.join(vault, REL);

/** A note written once and updated by mirroring a changed source, so each update leaves a backup. */
async function writeVersions(...bodies: string[]): Promise<void> {
  const src = path.join(root, 'src.md');
  const list = path.join(root, 'list.json');
  fs.writeFileSync(list, JSON.stringify({ pages: [{ project: 'p', source: src, folder: '02-Projects', title: 'Plan' }] }));
  for (const body of bodies) {
    fs.writeFileSync(src, `${body}\n`);
    expect((await cli(['mirror', '--list', list, '--apply'])).code).toBe(0);
  }
}

const versions = async (): Promise<string[]> =>
  JSON.parse((await cli(['--json', 'restore', REL])).out).versions.map((v: { version: string }) => v.version);

describe('yosai restore', () => {
  it('shows the change first and restores the exact bytes only with --apply', async () => {
    await writeVersions('first');
    const first = fs.readFileSync(file());
    await writeVersions('second');
    const second = fs.readFileSync(file());
    const [v] = await versions();

    const dry = await cli(['restore', REL, '--version', v!]);
    expect(dry.out).toContain('+ first');
    expect(dry.out).toContain('- second');
    expect(fs.readFileSync(file())).toEqual(second);

    expect((await cli(['restore', REL, '--version', v!, '--apply'])).code).toBe(0);
    expect(fs.readFileSync(file())).toEqual(first);
    expect(await versions()).toHaveLength(2); // the replaced text was backed up
  });

  it('brings back a deleted note, and one damaged into non-UTF-8 bytes', async () => {
    await writeVersions('first', 'second');
    const [v] = await versions();
    fs.rmSync(file());
    expect((await cli(['restore', REL, '--version', v!, '--apply'])).code).toBe(0);
    expect(fs.readFileSync(file(), 'utf8')).toContain('first');

    fs.writeFileSync(file(), Buffer.from([0xff, 0xfe, 0x00]));
    expect((await cli(['restore', REL, '--version', v!, '--apply'])).code).toBe(0);
    expect(fs.readFileSync(file(), 'utf8')).toContain('first');
  });

  it('does not revive a note that moved away, or replace a different note at its old path', async () => {
    await writeVersions('first', 'second');
    const [v] = await versions();
    const text = fs.readFileSync(file(), 'utf8');
    fs.renameSync(file(), path.join(vault, '02-Projects', 'Moved.md'));
    const moved = await cli(['restore', REL, '--version', v!, '--apply']);
    expect(moved.code).toBe(1);
    expect(moved.out).toContain('02-Projects/Moved.md');
    expect(fs.existsSync(file())).toBe(false);

    fs.rmSync(path.join(vault, '02-Projects', 'Moved.md'));
    const other = text.replace(/mem-[0-9a-f-]{36}/, 'mem-11111111-1111-4111-8111-111111111111');
    fs.writeFileSync(file(), other);
    const reused = await cli(['restore', REL, '--version', v!, '--apply']);
    expect(reused.code).toBe(1);
    expect(reused.out).toContain('different note');
    expect(fs.readFileSync(file(), 'utf8')).toBe(other);
  });

  it('recreates a deleted note under its own spelling', async () => {
    await writeVersions('first', 'second');
    const [v] = await versions();
    fs.rmSync(file());
    expect((await cli(['restore', '02-projects/plan.md', '--version', v!, '--apply'])).code).toBe(0);
    expect(fs.readdirSync(path.join(vault, '02-Projects'))).toEqual(['Plan.md']);
  });

  it('refuses a damaged backup, an agent, and a path outside the vault', async () => {
    await writeVersions('first', 'second');
    const [v] = await versions();
    expect((await cli(['restore', REL], { YOSAI_AGENT: 'claude-code' })).code).toBe(1);
    expect((await cli(['restore', '../outside.md'])).code).toBe(1);
    const dir = path.join(state, 'backups', 'files', '02-Projects', 'Plan.md');
    const [bak] = fs.readdirSync(dir);
    fs.truncateSync(path.join(dir, bak!), 10);
    const before = fs.readFileSync(file());
    const r = await cli(['restore', REL, '--version', v!, '--apply']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('damaged');
    expect(fs.readFileSync(file())).toEqual(before);
  });
});

describe('yosai cleanup', () => {
  it('keeps the newest backups and removes only dead writers temp files, only with --apply', async () => {
    await writeVersions('a', 'b', 'c', 'd');
    const newest = (await versions())[0];
    const dead = path.join(vault, '02-Projects', '.Plan.md.999999999-0123456789ab.yosai-tmp');
    const live = path.join(vault, '02-Projects', `.Plan.md.${process.pid}-0123456789ab.yosai-tmp`);
    const mine = path.join(vault, '02-Projects', 'notes.yosai-tmp');
    for (const f of [dead, live, mine]) fs.writeFileSync(f, 'x');

    const dry = JSON.parse((await cli(['--json', 'cleanup', '--keep', '1'])).out);
    expect(dry).toMatchObject({ applied: false, oldBackups: 2, tempFiles: 1 });
    expect(await versions()).toHaveLength(3);

    expect((await cli(['cleanup', '--keep', '1', '--apply'])).code).toBe(0);
    expect(await versions()).toEqual([newest]);
    expect([dead, live, mine].map((f) => fs.existsSync(f))).toEqual([false, true, true]);
    expect((await cli(['cleanup', '--keep', '0'])).code).toBe(1);
  });
});
