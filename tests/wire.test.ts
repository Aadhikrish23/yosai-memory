import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/main.js';
import { initVault } from '../src/vault/bootstrap.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const AGENT = 'claude-chat';
const OTHER_SECRET = 'OTHER-VALUE-do-not-print-8812';

let tmp: string;
let state: string;
let vault: string;
let server: string;
let home: string;
let log: string;
let fake: string;
let env: NodeJS.ProcessEnv;

/** A stand-in for the claude executable: records argv and CLAUDE_CONFIG_DIR and edits a temp `.claude.json`. */
const FAKE_CLAUDE = `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const dir = process.env.CLAUDE_CONFIG_DIR;
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, dir: dir ?? null }) + '\\n');
if (process.env.FAKE_FAIL === args[1] || (process.env.FAKE_FAIL_MATCH && args[5]?.includes(process.env.FAKE_FAIL_MATCH))) { console.error('boom ' + '${OTHER_SECRET}'); process.exit(7); }
const file = path.join(dir ?? process.env.USERPROFILE, '.claude.json');
const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
config.mcpServers ??= {};
if (args[1] === 'add-json') config.mcpServers[args[4]] = JSON.parse(args[5]);
if (args[1] === 'remove') delete config.mcpServers[args[4]];
if (process.env.FAKE_NOOP !== '1') fs.writeFileSync(file, JSON.stringify(config, null, 2));
`;

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai wire & ')));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  home = path.join(tmp, 'home & user');
  server = path.join(tmp, 'repo dir', 'yosai-mcp.js');
  log = path.join(tmp, 'fake.log');
  fake = path.join(tmp, 'fake claude.mjs');
  for (const d of [vault, home, path.dirname(server)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(server, '');
  fs.writeFileSync(fake, FAKE_CLAUDE);
  await initVault({ vaultPath: vault, statePath: state }, { apply: true });
  env = { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state, USERPROFILE: home, HOME: home, FAKE_LOG: log, SystemRoot: process.env.SystemRoot };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function cli(argv: string[], extraEnv: NodeJS.ProcessEnv = {}, serverScript = server): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdin: Readable.from([]),
    stdout: { write: (s: string) => ((out += s), true) },
    stderr: { write: (s: string) => ((err += s), true) },
    env: { ...env, ...extraEnv },
    isTTY: false,
    serverScript,
  });
  return { code, out, err };
}

async function ok(argv: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const r = await cli(argv, extraEnv);
  expect(r.code, `${r.err}${r.out}`).toBe(0);
  expect(r.out + r.err).not.toContain(OTHER_SECRET);
  return r.out;
}

function files(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        out[`${path.relative(root, abs)}/`] = '';
        walk(abs);
      } else out[path.relative(root, abs)] = fs.readFileSync(abs, 'base64');
    }
  };
  walk(root);
  return out;
}

const backupDir = (): string => path.join(state, 'config-backups');
const backups = (): string[] =>
  fs.existsSync(backupDir()) ? fs.readdirSync(backupDir()).filter((n) => n.endsWith('.json') && !n.endsWith('.meta.json')).sort().map((n) => path.join(backupDir(), n)) : [];
const metaOf = (backup: string): Any => JSON.parse(fs.readFileSync(backup.slice(0, -5) + '.meta.json', 'utf8'));
const calls = (): Array<{ args: string[]; dir: string | null }> =>
  fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
const expectedEntry = (): Any => ({
  command: process.execPath,
  args: [server],
  env: { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state, YOSAI_AGENT: AGENT },
});

describe('yosai wire desktop', () => {
  let config: string;
  const original = `\uFEFF{\r\n    "theme": "dark",\r\n    "mcpServers": {\r\n        "other": { "command": "x", "env": { "K": "${OTHER_SECRET}" } }\r\n    },\r\n    "z": [1, 2]\r\n}\r\n`;
  const args = (extra: string[] = []): string[] => ['wire', 'desktop', '--config-file', config, '--agent', AGENT, ...extra];

  beforeEach(() => {
    config = path.join(home, 'claude_desktop_config.json');
    fs.writeFileSync(config, original);
  });

  it('dry run shows the entry and changes nothing', async () => {
    const before = files(tmp);
    const out = await ok(args());
    expect(out).toContain('yosai-memory');
    expect(out).toContain(JSON.stringify(server));
    expect(out).toContain('--apply');
    expect(files(tmp)).toEqual(before);
  });

  it('adds only our entry, keeps BOM and CRLF, is idempotent and restores byte for byte', async () => {
    await ok(args(['--apply']));
    const text = fs.readFileSync(config, 'utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.split('\r\n').length).toBeGreaterThan(5);
    expect(text.replaceAll('\r\n', '')).not.toContain('\n');
    expect(text).toContain('\r\n    "theme"');
    const parsed = JSON.parse(text.slice(1));
    expect(parsed.theme).toBe('dark');
    expect(parsed.z).toEqual([1, 2]);
    expect(parsed.mcpServers.other).toEqual({ command: 'x', env: { K: OTHER_SECRET } });
    expect(parsed.mcpServers['yosai-memory']).toEqual(expectedEntry());

    const [backup] = backups();
    expect(fs.readFileSync(backup!, 'utf8')).toBe(original);
    expect(metaOf(backup!)).toMatchObject({ original: config, kind: 'desktop', existed: true });
    expect(metaOf(backup!).sha256).toMatch(/^[0-9a-f]{64}$/);

    const out = await ok(args(['--apply']));
    expect(out).toContain('already');
    expect(fs.readFileSync(config, 'utf8')).toBe(text);
    expect(backups()).toHaveLength(1);

    const beforeDry = files(tmp);
    await ok(['wire', 'restore', backup!]);
    expect(files(tmp)).toEqual(beforeDry);
    await ok(['wire', 'restore', backup!, '--apply']);
    expect(fs.readFileSync(config).equals(Buffer.from(original))).toBe(true);
    expect(backups()).toHaveLength(2);
    expect(fs.readFileSync(backups().find((b) => b !== backup)!, 'utf8')).toBe(text);
  });

  it('replaces an older entry of ours only', async () => {
    await ok(args(['--apply']));
    await ok(['wire', 'desktop', '--config-file', config, '--agent', 'claude-code', '--apply']);
    const parsed = JSON.parse(fs.readFileSync(config, 'utf8').slice(1));
    expect(parsed.mcpServers['yosai-memory'].env.YOSAI_AGENT).toBe('claude-code');
    expect(Object.keys(parsed.mcpServers)).toEqual(['other', 'yosai-memory']);
  });

  it('creates a missing file, and restore removes it again', async () => {
    fs.rmSync(config);
    await ok(args(['--apply']));
    expect(JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers['yosai-memory']).toEqual(expectedEntry());
    const [backup] = backups();
    expect(metaOf(backup!)).toMatchObject({ existed: false });
    await ok(['wire', 'restore', backup!, '--apply']);
    expect(fs.existsSync(config)).toBe(false);
  });

  it.each([
    ['invalid JSON', `{"a": "${OTHER_SECRET}",}`],
    ['an array root', '[1]'],
    ['a null root', 'null'],
    ['mcpServers that is not an object', '{"mcpServers": []}'],
    ['a duplicate key', '{"a": 1, "a": 2}'],
    ['an empty file', ''],
  ])('refuses %s and leaves it untouched', async (_name, text) => {
    fs.writeFileSync(config, text);
    const before = files(tmp);
    const r = await cli(args(['--apply']));
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain(OTHER_SECRET);
    expect(files(tmp)).toEqual(before);
  });

  it('refuses a bad agent, a missing build and an agent actor', async () => {
    const before = files(tmp);
    for (const r of [
      await cli(['wire', 'desktop', '--config-file', config, '--agent', 'owner', '--apply']),
      await cli(['wire', 'desktop', '--config-file', config, '--agent', 'nobody', '--apply']),
      await cli(['--as', AGENT, ...args(['--apply'])]),
      await cli(args(['--apply']), { YOSAI_AGENT: AGENT }),
    ]) {
      expect(r.code).toBe(1);
      expect(r.err).toContain('POLICY_DENIED');
    }
    const unbuilt = await cli(args(['--apply']), {}, path.join(tmp, 'nope.js'));
    expect(unbuilt.code).toBe(1);
    expect(unbuilt.err).toContain('npm run build');
    expect((await cli(['wire', 'desktop', '--agent', AGENT])).code).toBe(2);
    expect((await cli(['wire', 'nonsense'])).code).toBe(2);
    expect((await cli(args(['--claude', fake]))).code).toBe(2);
    expect(files(tmp)).toEqual(before);
  });

  it('refuses to restore a file that is not one of its backups or was altered', async () => {
    await ok(args(['--apply']));
    const [backup] = backups();
    expect((await cli(['wire', 'restore', config, '--apply'])).code).toBe(1);
    fs.appendFileSync(backup!, ' ');
    const now = fs.readFileSync(config);
    expect((await cli(['wire', 'restore', backup!, '--apply'])).code).toBe(1);
    expect(fs.readFileSync(config).equals(now)).toBe(true);
  });

  it('does not remove a file that changed after it was read', async () => {
    const { removeIfUnchanged } = await import('../src/wire/desktop.js');
    const read = fs.readFileSync(config);
    fs.writeFileSync(config, '{"changed": true}');
    expect(() => removeIfUnchanged(config, read)).toThrow(/changed/);
    expect(fs.readFileSync(config, 'utf8')).toBe('{"changed": true}');
    removeIfUnchanged(config, Buffer.from('{"changed": true}'));
    expect(fs.existsSync(config)).toBe(false);
  });

  it('refuses a valid backup pair that is not in the backup folder', async () => {
    await ok(args(['--apply']));
    const [backup] = backups();
    const elsewhere = path.join(state, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const copy = path.join(elsewhere, path.basename(backup!));
    fs.copyFileSync(backup!, copy);
    fs.copyFileSync(backup!.slice(0, -5) + '.meta.json', copy.slice(0, -5) + '.meta.json');
    const now = fs.readFileSync(config);
    const r = await cli(['wire', 'restore', copy, '--apply']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('is not a backup');
    expect(fs.readFileSync(config).equals(now)).toBe(true);
  });

  it('acts only on a file named claude_desktop_config.json', async () => {
    const other = path.join(home, 'settings.json');
    fs.writeFileSync(other, '{"keep": 1}');
    const r = await cli(['wire', 'desktop', '--config-file', other, '--agent', AGENT, '--apply']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('claude_desktop_config.json');
    expect((await cli(['wire', 'desktop', '--config-file=', '--agent', AGENT, '--apply'])).code).toBe(1);
    expect(fs.readFileSync(other, 'utf8')).toBe('{"keep": 1}');
    expect(backups()).toEqual([]);

    // a hand-made .meta.json that points somewhere else is refused, whether it would overwrite or delete
    await ok(args(['--apply']));
    const [backup] = backups();
    const metaFile = backup!.slice(0, -5) + '.meta.json';
    for (const existed of [true, false]) {
      fs.writeFileSync(metaFile, JSON.stringify({ ...metaOf(backup!), original: other, existed }));
      const refused = await cli(['wire', 'restore', backup!, '--apply']);
      expect(refused.code).toBe(1);
      expect(fs.readFileSync(other, 'utf8')).toBe('{"keep": 1}');
    }
  });

  it.each([
    ['a big integer', '{"mcpServers": {"x": {"id": 12345678901234567890}}}', 'mcpServers.x.id'],
    ['an overflow', '{"a": [0, 1e400]}', 'a.1'],
    ['a decimal point', '{"ratio": 1.0}', 'ratio'],
    ['an exponent', '{"n": 1E5}', 'n'],
  ])('refuses to rewrite %s, naming the setting only', async (_name, text, where) => {
    fs.writeFileSync(config, text);
    const before = files(tmp);
    const r = await cli(args(['--apply']));
    expect(r.code).toBe(1);
    expect(r.err).toContain(`"${where}"`);
    expect(r.err).not.toContain('12345678901234567890');
    expect(files(tmp)).toEqual(before);
  });

  it('accepts ordinary numbers and number-like text inside strings', async () => {
    fs.writeFileSync(config, '{"a": -1.5, "b": 100, "c": 0, "d": "1.0 and 1e400", "e\\"1.0": 2}');
    await ok(args(['--apply']));
    expect(JSON.parse(fs.readFileSync(config, 'utf8')).d).toBe('1.0 and 1e400');
  });

  it('does not overwrite a file that changed after it was read', async () => {
    const { planDesktop, applyDesktop } = await import('../src/wire/desktop.js');
    const plan = planDesktop(config, expectedEntry());
    fs.writeFileSync(config, '{"changed": true}');
    await expect(applyDesktop(plan, state)).rejects.toThrow(/changed/);
    expect(fs.readFileSync(config, 'utf8')).toBe('{"changed": true}');
    expect(fs.readdirSync(home)).toEqual(['claude_desktop_config.json']);
  });
});

describe('yosai wire code', () => {
  let dir: string;
  let file: string;
  const original = JSON.stringify({ oauthAccount: { token: OTHER_SECRET }, mcpServers: { other: { command: 'x' } } });
  const args = (extra: string[] = [], configDir = dir): string[] => ['wire', 'code', '--config-dir', configDir, '--agent', AGENT, '--claude', fake, ...extra];

  beforeEach(() => {
    dir = path.join(tmp, 'cfg b & co');
    file = path.join(dir, '.claude.json');
    fs.mkdirSync(dir);
    fs.writeFileSync(file, original);
  });

  it('dry run runs nothing and changes nothing', async () => {
    const before = files(tmp);
    const out = await ok(args());
    expect(out).toContain('mcp add-json --scope user yosai-memory');
    expect(calls()).toEqual([]);
    expect(files(tmp)).toEqual(before);
  });

  it('backs up, calls the official CLI with whole arguments, and is idempotent', async () => {
    await ok(args(['--apply']));
    const [call] = calls();
    expect(call!.dir).toBe(dir);
    expect(call!.args.slice(0, 5)).toEqual(['mcp', 'add-json', '--scope', 'user', 'yosai-memory']);
    expect(call!.args).toHaveLength(6);
    expect(JSON.parse(call!.args[5]!)).toEqual({ type: 'stdio', ...expectedEntry() });
    const [backup] = backups();
    expect(fs.readFileSync(backup!, 'utf8')).toBe(original);
    expect(metaOf(backup!)).toMatchObject({ original: file, kind: 'code', existed: true, configDir: dir });

    const out = await ok(args(['--apply']));
    expect(out).toContain('already');
    expect(calls()).toHaveLength(1);
    expect(backups()).toHaveLength(1);
  });

  it('--replace removes first', async () => {
    await ok(args(['--apply']));
    await ok(args(['--apply', '--replace']));
    expect(calls().map((c) => c.args[1])).toEqual(['add-json', 'remove', 'add-json']);
    expect(calls()[1]!.args).toEqual(['mcp', 'remove', '--scope', 'user', 'yosai-memory']);
  });

  const oldEntry = { type: 'stdio', command: 'old.exe', args: ['x y'], env: { OLD_KEY: OTHER_SECRET } };
  const withOld = (): void => fs.writeFileSync(file, JSON.stringify({ mcpServers: { 'yosai-memory': oldEntry } }));
  const entryNow = (): unknown => JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['yosai-memory'];

  it('puts the old entry back when --replace cannot add the new one', async () => {
    withOld();
    const r = await cli(args(['--apply', '--replace']), { FAKE_FAIL_MATCH: AGENT });
    expect(r.code).toBe(1);
    expect(r.err).toContain('The old entry is back');
    expect(r.out + r.err).not.toContain(OTHER_SECRET);
    expect(entryNow()).toEqual(oldEntry);
    expect(calls().map((c) => c.args[1])).toEqual(['remove', 'add-json', 'add-json']);
  });

  it('says how to recover when the old entry cannot be put back', async () => {
    withOld();
    const r = await cli(args(['--apply', '--replace']), { FAKE_FAIL: 'add-json' });
    expect(r.code).toBe(1);
    expect(r.err).toContain('The old entry is NOT back');
    expect(r.err).toContain(backups()[0]!);
    expect(r.err).toContain('mcpServers');
    expect(r.out + r.err).not.toContain(OTHER_SECRET);
    expect(entryNow()).toBeUndefined();
  });

  it('says that undo after --replace does not bring the old entry back', async () => {
    withOld();
    expect(await ok(args(['--apply', '--replace']))).toContain('does not bring the previous entry back');
  });

  it.each(['', '   '])('refuses an empty --config-dir (%j)', async (value) => {
    const before = files(tmp);
    const r = await cli(['wire', 'code', `--config-dir=${value}`, '--agent', AGENT, '--claude', fake, '--apply']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('--config-dir is empty');
    expect(calls()).toEqual([]);
    expect(files(tmp)).toEqual(before);
  });

  it('refuses a code backup whose metadata names another file', async () => {
    await ok(args(['--apply']));
    const [backup] = backups();
    const metaFile = backup!.slice(0, -5) + '.meta.json';
    fs.writeFileSync(metaFile, JSON.stringify({ ...metaOf(backup!), original: path.join(dir, 'other.json') }));
    const r = await cli(['wire', 'restore', backup!, '--claude', fake, '--apply']);
    expect(r.code).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it('leaves CLAUDE_CONFIG_DIR unset for the default folder', async () => {
    await ok(args(['--apply'], 'default'), { CLAUDE_CONFIG_DIR: dir });
    expect(calls()[0]!.dir).toBeNull();
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers['yosai-memory']).toBeDefined();
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(metaOf(backups()[0]!)).toMatchObject({ existed: false, configDir: 'default' });
  });

  it('restore removes only our entry through the CLI', async () => {
    await ok(args(['--apply']));
    const [backup] = backups();
    const before = files(tmp);
    await ok(['wire', 'restore', backup!, '--claude', fake]);
    expect(files(tmp)).toEqual(before);
    const out = await ok(['wire', 'restore', backup!, '--claude', fake, '--apply']);
    expect(out).toContain(backup!);
    expect(calls().at(-1)).toEqual({ args: ['mcp', 'remove', '--scope', 'user', 'yosai-memory'], dir });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.mcpServers).toEqual({ other: { command: 'x' } });
    expect(parsed.oauthAccount.token).toBe(OTHER_SECRET);
    expect(await ok(['wire', 'restore', backup!, '--claude', fake, '--apply'])).toContain('nothing to remove');
  });

  it('fails with exit 1 and keeps the backup when the CLI fails or does nothing', async () => {
    for (const extra of [{ FAKE_FAIL: 'add-json' }, { FAKE_NOOP: '1' }] as NodeJS.ProcessEnv[]) {
      const r = await cli(args(['--apply']), extra);
      expect(r.code).toBe(1);
      expect(r.err).toContain('config-backups');
      expect(r.out + r.err).not.toContain(OTHER_SECRET);
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
    }
    expect(backups()).toHaveLength(2);
  });

  it('refuses an unreadable config, a missing folder, a shell script as claude and an agent actor', async () => {
    const cmd = path.join(tmp, 'claude.cmd');
    fs.writeFileSync(cmd, '@echo off\r\n');
    expect((await cli(['wire', 'code', '--config-dir', dir, '--agent', AGENT, '--claude', cmd, '--apply'])).code).toBe(1);
    expect((await cli(args(['--apply'], path.join(tmp, 'nowhere')))).code).toBe(1);
    expect((await cli(['--as', AGENT, ...args(['--apply'])])).err).toContain('POLICY_DENIED');
    fs.writeFileSync(file, `{ broken ${OTHER_SECRET}`);
    const r = await cli(args(['--apply']));
    expect(r.code).toBe(1);
    expect(r.out + r.err).not.toContain(OTHER_SECRET);
    expect(calls()).toEqual([]);
    expect(backups()).toEqual([]);
  });

  it('says how to name the executable when claude is not on PATH', async () => {
    const r = await cli(['wire', 'code', '--config-dir', dir, '--agent', AGENT, '--apply'], { PATH: tmp, Path: tmp });
    expect(r.code).toBe(1);
    expect(r.err).toContain('--claude');
    expect(backups()).toEqual([]);
  });
});
