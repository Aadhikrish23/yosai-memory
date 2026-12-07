import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli/main.js';
import { oneLine, safe } from '../src/cli/format.js';
import { defaultRegistryJson } from '../src/registry/registry.js';
import { initVault } from '../src/vault/bootstrap.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

let tmp: string;
let vault: string;
let state: string;
let env: NodeJS.ProcessEnv;

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai cli ')));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  fs.mkdirSync(vault, { recursive: true });
  await initVault({ vaultPath: vault, statePath: state }, { apply: true });
  env = { YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state };
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface Run {
  code: number;
  out: string;
  err: string;
}

async function cli(argv: string[], opts: { stdin?: string; isTTY?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<Run> {
  let out = '';
  let err = '';
  const code = await runCli(argv, {
    stdin: Readable.from(opts.stdin === undefined ? [] : [opts.stdin]),
    stdout: { write: (s: string) => ((out += s), true) },
    stderr: { write: (s: string) => ((err += s), true) },
    env: opts.env ?? env,
    isTTY: opts.isTTY ?? false,
  });
  return { code, out, err };
}

async function json(argv: string[], opts: Parameters<typeof cli>[1] = {}): Promise<Any> {
  const r = await cli([...argv, '--json'], opts);
  expect(r.code, `${argv.join(' ')}: ${r.err}${r.out}`).toBe(0);
  return JSON.parse(r.out);
}

/** Every file in the vault with its bytes: for "nothing changed" checks. */
function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out[path.relative(vault, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'base64');
    }
  };
  walk(vault);
  return out;
}

const NOSTACK = /\n\s+at\s|node:internal|\.ts:\d+/;

/** Owner creates a knowledge note; returns its id and path. */
async function ownerNote(title: string, body: string, extra: string[] = []): Promise<{ id: string; path: string }> {
  return json(['create', '--title', title, '--type', 'knowledge', '--body', body, ...extra]);
}

/** An agent proposes; returns the proposal path. */
async function propose(agent: string, title: string, body: string, extra: string[] = []): Promise<{ id: string; path: string; hash: string }> {
  return json(['--as', agent, 'propose', '--title', title, '--target-type', 'knowledge', '--body', body, ...extra]);
}

describe('help and usage', () => {
  it('--help and <command> --help exit 0 with text on stdout', async () => {
    const a = await cli(['--help']);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/Commands:/);
    expect(a.out).toMatch(/approve/);
    const b = await cli(['capture', '--help']);
    expect(b.code).toBe(0);
    expect(b.out).toMatch(/capture <text>/);
    expect(a.err + b.err).toBe('');
  });

  it('help is recognised before the command or as `help <cmd>`, never inside free text', async () => {
    const a = await cli(['-h']);
    expect(a.code).toBe(0);
    expect(a.out).toMatch(/Commands:/);
    const b = await cli(['help', 'capture']);
    expect(b.code).toBe(0);
    expect(b.out).toMatch(/capture <text>/);
    expect((await cli(['help'])).out).toMatch(/Commands:/);
    expect((await cli(['help', 'bogus'])).code).toBe(2);
    const before = snapshot();
    const c = await cli(['capture', 'hello', '-h']);
    expect(c.code).toBe(2);
    expect(c.out).toBe('');
    expect(c.err).toMatch(/^error USAGE: /);
    expect(snapshot()).toEqual(before);
    // text with a dash that is not a flag is still text
    expect((await cli(['capture', 'minus', '-5', 'degrees'])).code).toBe(0);
  });

  it('usage errors exit 2 without a stack, even with no vault configured', async () => {
    const cases = [
      [],
      ['bogus'],
      ['--bogus', 'search', 'x'],
      ['search'],
      ['search', 'x', '--bogus'],
      ['search', 'x', '--limit', 'abc'],
      ['search', 'x', '--limit'],
      ['search', 'x', '--limit', '1', '--limit', '2'],
      ['read', 'a', 'b'],
      ['--as'],
      ['create', '--title', 'T'],
      ['approve', 'x', '--yes=1'],
      ['capture', '--project'],
      ['capture', 'hello', '-h'],
      ['read', 'x', '-h'],
    ];
    for (const argv of cases) {
      const r = await cli(argv, { env: {} });
      expect(r.code, argv.join(' ')).toBe(2);
      expect(r.err).toMatch(/^error USAGE: /);
      expect(r.err + r.out).not.toMatch(NOSTACK);
    }
  });

  it('a missing vault configuration is a one-line failure, exit 1', async () => {
    const r = await cli(['status'], { env: {} });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^error CONFIG: /);
    expect(r.err.trim().split('\n')).toHaveLength(1);
  });
});

describe('flag parsing', () => {
  it('accepts --flag value, --flag=value and -- before text that looks like a flag', async () => {
    const a = await json(['capture', 'first alpha note', '--project=alpha']);
    expect(a.created).toBe(true);
    const b = await json(['capture', '--project', 'beta', 'second beta note']);
    expect(b.created).toBe(true);
    const c = await cli(['capture', '--', '--not-a-flag gamma note']);
    expect(c.code, c.err).toBe(0);
    const found = await json(['search', 'gamma']);
    expect(found.hits).toHaveLength(1);
    expect(found.hits[0].title).toMatch(/--not-a-flag/);
    const lim = await json(['search', '--limit=1', 'note']);
    expect(lim.hits).toHaveLength(1);
  });

  it('joins several words into one query or text', async () => {
    await json(['capture', 'one', 'two', 'three']);
    const r = await json(['search', 'two', 'three']);
    expect(r.hits).toHaveLength(1);
  });
});

describe('owner basics', () => {
  it('capture -> search -> read', async () => {
    const c = await cli(['capture', 'Remember the espresso machine descaling schedule']);
    expect(c.code).toBe(0);
    expect(c.out).toMatch(/^Created: 06-Inbox\//);
    const s = await cli(['search', 'espresso']);
    expect(s.code).toBe(0);
    expect(s.out).toMatch(/espresso/i);
    const p = /(06-Inbox\/[^\n]*?\.md)/.exec(s.out)![1]!;
    const r = await cli(['read', p]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/descaling schedule/);
    expect(r.out).toMatch(/hash: [0-9a-f]{64}/);
    const raw = await cli(['read', p, '--raw']);
    expect(raw.out.startsWith('---')).toBe(true);
    expect(raw.out).toMatch(/descaling schedule/);
  });

  it('create with --body-file - reads the body from stdin; a missing body file fails without a path', async () => {
    const r = await json(['create', '--title', 'From stdin', '--type', 'knowledge', '--body-file', '-'], { stdin: 'body from standard input quokka' });
    expect(r.created).toBe(true);
    expect((await json(['search', 'quokka'])).hits).toHaveLength(1);
    const bad = await cli(['create', '--title', 'X', '--type', 'knowledge', '--body-file', path.join(tmp, 'nope.md')]);
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/^error INVALID_INPUT: cannot read the body file/);
    expect(bad.err).not.toContain(tmp);
  });

  it('log, history, context, reindex and status work', async () => {
    const l = await cli(['log', 'went for a walk']);
    expect(l.code).toBe(0);
    expect(l.out).toMatch(/08-Daily\/\d{4}-\d{2}-\d{2}\.md/);
    const n = await ownerNote('History subject', 'some body text');
    const h = await cli(['history', n.id]);
    expect(h.code).toBe(0);
    expect(h.out).toMatch(/History of /);
    expect((await cli(['context', '--topic', 'subject'])).code).toBe(0);
    const re = await cli(['reindex']);
    expect(re.code).toBe(0);
    expect(re.out).toMatch(/^Reindexed: scanned \d+/);
  });

  it('status works on a fresh vault and --json carries no absolute path', async () => {
    const s = await cli(['status']);
    expect(s.code).toBe(0);
    expect(s.out).toContain(`Vault:    ${vault}`);
    expect(s.out).toMatch(/Pending proposals: 0/);
    expect(s.out).toMatch(/Index:    ok/);
    const j = await json(['status']);
    expect(j).toMatchObject({ actor: 'owner', index: 'ok', pendingProposals: 0 });
    expect(JSON.stringify(j)).not.toContain(tmp);
  });

  it('unknown command exits 2', async () => {
    expect((await cli(['frobnicate'])).code).toBe(2);
  });
});

describe('acting as an agent', () => {
  it('claude-code captures, chatgpt finds it, a private note stays hidden', async () => {
    const c = await cli(['--as', 'claude-code', 'capture', 'The grapefruit protocol is shared knowledge']);
    expect(c.code).toBe(0);
    const s = await cli(['--as', 'chatgpt', 'search', 'grapefruit']);
    expect(s.code).toBe(0);
    expect(s.out).toMatch(/grapefruit/);

    await ownerNote('Secret recipe', 'the persimmon formula is private', ['--sensitivity', 'private']);
    expect((await json(['search', 'persimmon'])).hits).toHaveLength(1);
    expect((await json(['--as', 'chatgpt', 'search', 'persimmon'])).hits).toHaveLength(0);
  });

  it('registry clearance applies to --as: private granted to one agent only', async () => {
    const n = await ownerNote('Hidden note', 'the rutabaga detail', ['--sensitivity', 'private']);
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'registry.json'), JSON.stringify({ version: 1, agents: { chatgpt: { clearance: ['normal', 'private'] } } }));
    expect((await json(['--as', 'chatgpt', 'search', 'rutabaga'])).hits).toHaveLength(1);
    expect((await json(['--as', 'gemini', 'search', 'rutabaga'])).hits).toHaveLength(0);
    expect((await cli(['--as', 'gemini', 'read', n.id])).code).toBe(1);
  });

  it('--as owner, gateway, nobody, a wrong-case and a disabled agent fail identically', async () => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'registry.json'), JSON.stringify({ version: 1, agents: { gemini: { enabled: false } } }));
    const before = snapshot();
    const results: Run[] = [];
    for (const who of ['owner', 'gateway', 'nobody', 'CHATGPT', '', 'gemini']) {
      results.push(await cli(['--as', who, 'capture', 'should not be written']));
    }
    for (const r of results) {
      expect(r.code).toBe(1);
      expect(r.out).toBe('');
      expect(r.err).toBe('error POLICY_DENIED: agent not available\n');
    }
    expect(snapshot()).toEqual(before);
  });

  it('a broken registry refuses --as with a one-line message (exit 1) and never falls back', async () => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'registry.json'), '{ not json');
    const r = await cli(['--as', 'chatgpt', 'search', 'x']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^error REGISTRY: registry\.json is not usable/);
    expect(r.err.trim().split('\n')).toHaveLength(1);
    expect(r.err).not.toContain(tmp);
    // the owner is not subject to the registry
    expect((await cli(['search', 'x'])).code).toBe(0);
  });
});

describe('actor from the environment', () => {
  it('YOSAI_AGENT in the process environment makes the CLI act as that agent; it cannot approve or reject', async () => {
    const prop = await propose('chatgpt', 'Env agent proposal', 'The okapi has striped legs');
    const before = snapshot();
    const agentEnv = { ...env, YOSAI_AGENT: 'claude-code' };
    const seen = new Set<string>();
    for (const argv of [['approve', prop.path, '--yes'], ['approve', prop.path, '--yes', '--hash', prop.hash.slice(0, 12)], ['reject', prop.path, '--reason', 'x']]) {
      const r = await cli(argv, { env: agentEnv, isTTY: true, stdin: 'y\n' });
      expect(r.code, argv.join(' ')).toBe(1);
      expect(r.out).toBe('');
      expect(r.err).toMatch(/^error POLICY_DENIED: /);
      seen.add(r.err);
    }
    expect(seen.size).toBe(1);
    expect((await cli(['reindex'], { env: agentEnv })).err).toMatch(/^error POLICY_DENIED: /);
    expect(snapshot()).toEqual(before);
    // it acts as that agent for everything else
    const st = await cli(['status'], { env: agentEnv });
    expect(st.out).toMatch(/Actor:    claude-code/);
  });

  it('an unknown or reserved YOSAI_AGENT value is refused like --as; an explicit --as wins; the config file agent is ignored', async () => {
    for (const bad of ['owner', 'gateway', 'nobody']) {
      const r = await cli(['search', 'x'], { env: { ...env, YOSAI_AGENT: bad } });
      expect(r.code, bad).toBe(1);
      expect(r.err).toBe('error POLICY_DENIED: agent not available\n');
    }
    const w = await cli(['--as', 'chatgpt', 'status'], { env: { ...env, YOSAI_AGENT: 'claude-code' } });
    expect(w.out).toMatch(/Actor:    chatgpt/);
    const cfgFile = path.join(tmp, 'agent config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ vaultPath: vault, statePath: state, agent: 'gemini' }));
    const f = await cli(['--config', cfgFile, 'status'], { env: {} });
    expect(f.code, f.err).toBe(0);
    expect(f.out).toMatch(/Actor:    owner/);
  });
});

describe('approval flow', () => {
  async function setup(): Promise<{ old: { id: string; path: string }; prop: { id: string; path: string; hash: string } }> {
    const old = await ownerNote('Old coffee preference', 'I drink filter coffee in the morning');
    const prop = await propose('claude-code', 'New coffee preference', 'I now prefer espresso in the morning', ['--supersedes', old.path]);
    return { old, prop };
  }

  it('pending as owner lists the proposal with its hash and supersede target', async () => {
    const { old, prop } = await setup();
    const p = await json(['pending']);
    expect(p.proposals).toHaveLength(1);
    expect(p.proposals[0]).toMatchObject({ id: prop.id, createdBy: 'claude-code', willSupersede: true, hash: prop.hash });
    expect(p.proposals[0].supersedes.id).toBe(old.id);
    const text = await cli(['pending']);
    expect(text.out).toContain(prop.hash.slice(0, 12));
    expect(text.out).toMatch(/supersedes mem-/);
  });

  it('shows findings and the supersede target BEFORE asking; y confirms', async () => {
    const { old, prop } = await setup();
    const r = await cli(['approve', prop.path], { stdin: 'y\n', isTTY: true });
    expect(r.code, r.err).toBe(0);
    const iTarget = r.out.indexOf('Supersedes');
    const iAsk = r.out.indexOf('Approve anyway? [y/N]');
    expect(iTarget).toBeGreaterThanOrEqual(0);
    expect(iAsk).toBeGreaterThan(iTarget);
    for (const part of [old.id, old.path, 'Old coffee preference', 'knowledge', 'draft']) {
      expect(r.out.slice(0, iAsk)).toContain(part);
    }
    expect(r.out).toMatch(/Approved: 03-Knowledge\//);
    expect(r.out).toContain(`Superseded: ${old.id}`);
    expect(r.out).not.toMatch(/\u001b\[/);
    const oldNow = await json(['read', old.id]);
    expect(oldNow.meta.status).toBe('superseded');
    expect((await json(['pending'])).proposals).toHaveLength(0);
  });

  it('N (or anything but y) declines: exit 1 and nothing changes', async () => {
    const { prop } = await setup();
    for (const answer of ['n\n', '\n', 'maybe\n', '']) {
      const before = snapshot();
      const r = await cli(['approve', prop.path], { stdin: answer, isTTY: true });
      expect(r.code, answer).toBe(1);
      expect(r.out).toMatch(/Approve anyway\? \[y\/N\]/);
      expect(r.out).toMatch(/Not approved/);
      expect(snapshot()).toEqual(before);
    }
  });

  it('without a terminal and without --yes it exits 3 after printing the details, changing nothing', async () => {
    const { prop } = await setup();
    const before = snapshot();
    const r = await cli(['approve', prop.path], { stdin: 'y\n', isTTY: false });
    expect(r.code).toBe(3);
    expect(r.out).toContain('Old coffee preference');
    expect(r.out).not.toMatch(/Approve anyway/);
    expect(r.err).toMatch(/confirmation needed/);
    expect(snapshot()).toEqual(before);
    const j = await cli(['approve', prop.path, '--json'], { isTTY: true });
    expect(j.code).toBe(3);
    expect(JSON.parse(j.out)).toMatchObject({ approved: false, reason: 'findings' });
    expect(snapshot()).toEqual(before);
  });

  it('--yes prints the supersede target then approves', async () => {
    const { old, prop } = await setup();
    const r = await cli(['approve', prop.path, '--yes']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('Supersedes');
    expect(r.out).toContain(old.id);
    expect(r.out).toContain('Old coffee preference');
    expect(r.out.indexOf('Supersedes')).toBeLessThan(r.out.indexOf('Approved:'));
    expect((await json(['read', old.id])).meta.status).toBe('superseded');
  });

  it('--yes --json prints one document with the acknowledged details', async () => {
    const { old, prop } = await setup();
    const j = await json(['approve', prop.path, '--yes']);
    expect(j.approved).toBe(true);
    expect(j.acknowledged.supersedes.id).toBe(old.id);
  });

  it('approve always shows what it approves; with no findings a TTY still asks and non-TTY needs --yes', async () => {
    const prop = await propose('chatgpt', 'Plain fact', 'The zebra finch sings at dawn');
    const before = snapshot();
    // no terminal, no --yes: details printed, exit 3, nothing changed
    const a = await cli(['approve', prop.path]);
    expect(a.code).toBe(3);
    expect(a.err).toMatch(/confirmation needed/);
    for (const part of ['Plain fact', 'knowledge', 'chatgpt', 'normal', prop.hash.slice(0, 12), 'The zebra finch sings at dawn', 'Findings: none']) {
      expect(a.out, part).toContain(part);
    }
    expect(a.out).not.toContain(prop.hash.slice(0, 13));
    expect(snapshot()).toEqual(before);
    // a terminal: asks even with nothing to warn about; n declines
    const n = await cli(['approve', prop.path], { stdin: 'n\n', isTTY: true });
    expect(n.code).toBe(1);
    expect(n.out).toMatch(/Findings: none[\s\S]*Approve anyway\? \[y\/N\]/);
    expect(snapshot()).toEqual(before);
    const j = await cli(['approve', prop.path, '--json'], { isTTY: true, stdin: 'y\n' });
    expect(j.code).toBe(3);
    expect(JSON.parse(j.out)).toMatchObject({ approved: false });
    expect(snapshot()).toEqual(before);
    // y approves
    const y = await cli(['approve', prop.path], { stdin: 'y\n', isTTY: true });
    expect(y.code, y.err).toBe(0);
    expect(y.out).toMatch(/Approve anyway\? \[y\/N\][\s\S]*Approved: 03-Knowledge\//);
  });

  it('--yes approves a proposal without findings after printing the details', async () => {
    const prop = await propose('chatgpt', 'Plain fact two', 'The zebra finch sings at dusk too');
    const r = await cli(['approve', prop.path, '--yes']);
    expect(r.code, r.err).toBe(0);
    expect(r.out.indexOf('Plain fact two')).toBeLessThan(r.out.indexOf('Approved:'));
    expect(r.out).toContain('zebra finch sings at dusk');
  });

  it('--hash pins the version the owner saw: a match approves, a mismatch or an edit is a CONFLICT (exit 1, nothing changed)', async () => {
    const prop = await propose('chatgpt', 'Pinned', 'The kakapo is a flightless parrot');
    const before = snapshot();
    for (const bad of ['deadbeef', '0'.repeat(12)]) {
      const r = await cli(['approve', prop.path, '--yes', '--hash', bad]);
      expect(r.code, bad).toBe(1);
      expect(r.err).toMatch(/^error CONFLICT: /);
      expect(r.out).toBe('');
      expect(snapshot()).toEqual(before);
    }
    for (const bad of ['abc', 'zzzzzzzz', 'ABCDEF1', 'a'.repeat(65), '']) {
      const r = await cli(['approve', prop.path, '--yes', '--hash', bad]);
      expect(r.code, bad).toBe(2);
      expect(snapshot()).toEqual(before);
    }
    // an agent edits the proposal after the owner saw `pending`: the pinned approve refuses, the unpinned one shows the new text
    const abs = path.join(vault, ...prop.path.split('/'));
    fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('flightless', 'flightless and nocturnal'));
    const after = snapshot();
    const pinned = await cli(['approve', prop.path, '--yes', '--hash', prop.hash.slice(0, 8)]);
    expect(pinned.code).toBe(1);
    expect(pinned.err).toMatch(/^error CONFLICT: /);
    expect(snapshot()).toEqual(after);
    const unpinned = await cli(['approve', prop.path, '--yes']);
    expect(unpinned.code, unpinned.err).toBe(0);
    expect(unpinned.out).toContain('flightless and nocturnal');
    expect(unpinned.out.indexOf('nocturnal')).toBeLessThan(unpinned.out.indexOf('Approved:'));
  });

  it('--hash accepts upper case and the full hash', async () => {
    const prop = await propose('chatgpt', 'Pinned ok', 'The takahe is a rail');
    const r = await cli(['approve', prop.path, '--yes', '--hash', prop.hash.toUpperCase()]);
    expect(r.code, r.err).toBe(0);
  });

  it('the body excerpt is capped at 1500 characters and sanitised', async () => {
    const esc = String.fromCharCode(27);
    const body = `start ${esc}[2J ${'x'.repeat(3000)} END-MARKER`;
    const prop = await propose('chatgpt', 'Long body', body);
    const r = await cli(['approve', prop.path]);
    expect(r.code).toBe(3);
    expect(r.out).not.toContain(esc);
    expect(r.out).toContain('start ?[2J');
    expect(r.out).not.toContain('END-MARKER');
    expect(r.out).toMatch(/more characters/);
    expect(r.out.length).toBeLessThan(3000);
  });

  it('the owner answers y, but a duplicate appeared during the prompt: new details, exit 3, nothing approved', async () => {
    const prop = await propose('chatgpt', 'Fresh fact', 'The narwhal tusk is a tooth');
    const before = snapshot();
    expect((await cli(['approve', prop.path], { stdin: 'n\n', isTTY: true })).out).toContain('Findings: none');
    expect(snapshot()).toEqual(before);

    let out = '';
    let err = '';
    const stdin = new Readable({
      read() {
        void (async () => {
          const dup = await cli(['create', '--title', 'Sneaky copy', '--type', 'knowledge', '--body', 'The narwhal tusk is a tooth', '--force']);
          expect(dup.code, dup.err).toBe(0);
          this.push('y\n');
          this.push(null);
        })();
      },
    });
    const code = await runCli(['approve', prop.path], { stdin, stdout: { write: (x: string) => ((out += x), true) }, stderr: { write: (x: string) => ((err += x), true) }, env, isTTY: true });
    expect(code).toBe(3);
    expect(out.slice(0, out.indexOf('Approve anyway?'))).toContain('Findings: none');
    expect(out.slice(out.indexOf('Approve anyway?'))).toMatch(/duplicate: [^\n]*Sneaky copy|duplicate: /);
    expect(out).not.toMatch(/Approved:/);
    expect(err).toMatch(/changed|nothing was changed/);
    const now = snapshot();
    expect(now[prop.path]).toBe(before[prop.path]);
    expect((await json(['pending'])).proposals).toHaveLength(1);
  });

  it('duplicates found by the service are listed before the question', async () => {
    await ownerNote('Original fact', 'The giant squid has the largest eyes of any animal');
    const prop = await propose('chatgpt', 'Squid eyes fact', 'The giant squid has the largest eyes of any animal', ['--force']);
    const r = await cli(['approve', prop.path], { stdin: 'n\n', isTTY: true });
    expect(r.out).toMatch(/Findings:\n\s+duplicate: /);
    expect(r.out.indexOf('duplicate')).toBeLessThan(r.out.indexOf('Approve anyway'));
  });

  it('reject --reason archives the proposal', async () => {
    const prop = await propose('claude-code', 'Bad idea', 'The moon is made of cheese');
    const r = await cli(['reject', prop.path, '--reason', 'not accurate']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/09-Archive\/Rejected\//);
    expect((await json(['pending'])).proposals).toHaveLength(0);
    expect(Object.keys(snapshot()).some((p) => p.startsWith('09-Archive/Rejected/'))).toBe(true);
    expect((await cli(['reject', prop.path, '--reason', 'again'])).code).toBe(1);
    expect((await cli(['reject', prop.path])).code).toBe(2);
  });

  it('an agent cannot approve, reject or reindex: one uniform POLICY_DENIED, vault unchanged', async () => {
    const { prop } = await setup();
    const before = snapshot();
    const seen = new Set<string>();
    for (const argv of [
      ['--as', 'claude-code', 'approve', prop.path],
      ['--as', 'claude-code', 'approve', prop.path, '--yes'],
      ['--as', 'claude-code', 'approve', 'no/such/note.md', '--yes'],
      ['--as', 'chatgpt', 'reject', prop.path, '--reason', 'nope'],
      ['--as', 'chatgpt', 'reject', 'mem-00000000-0000-4000-8000-000000000000', '--reason', 'nope'],
    ]) {
      const r = await cli(argv, { isTTY: true, stdin: 'y\n' });
      expect(r.code, argv.join(' ')).toBe(1);
      expect(r.out).toBe('');
      expect(r.err).toMatch(/^error POLICY_DENIED: /);
      seen.add(r.err);
    }
    expect(seen.size).toBe(1);
    const re = await cli(['--as', 'claude-code', 'reindex']);
    expect(re.code).toBe(1);
    expect(re.err).toMatch(/^error POLICY_DENIED: /);
    expect(snapshot()).toEqual(before);
  });

});

describe('--json output', () => {
  it('parses, carries no absolute path, and errors are wire errors', async () => {
    const c = await json(['capture', 'json shaped capture about marmots']);
    const s = await json(['search', 'marmots']);
    const rd = await json(['read', s.hits[0].path]);
    const hist = await json(['history', s.hits[0].path]);
    const ctx = await json(['context']);
    const pend = await json(['pending']);
    const ag = await json(['agents']);
    for (const doc of [c, s, rd, hist, ctx, pend, ag]) {
      const text = JSON.stringify(doc);
      expect(text).not.toContain(tmp);
      expect(text).not.toContain(tmp.replaceAll('\\', '\\\\'));
      expect(text).not.toMatch(/[A-Za-z]:[\\/]/);
      expect(text).not.toMatch(/backupPath/);
    }
    expect(rd.raw).toBeUndefined();
    const bad = await cli(['read', 'no/such/note.md', '--json']);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.out)).toMatchObject({ code: 'NOT_FOUND' });
    expect(bad.err).toBe('');
    expect(bad.out).not.toContain(tmp);
  });

  it('errors never print stacks or paths in text mode either', async () => {
    for (const argv of [['read', 'no/such/note.md'], ['read', '../outside.md'], ['read', 'C:\\Windows\\win.ini'], ['approve', 'nope.md'], ['history', 'mem-00000000-0000-4000-8000-000000000000']]) {
      const r = await cli(argv);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/^error [A-Z_]+: /);
      expect(r.err + r.out).not.toMatch(NOSTACK);
      expect(r.err).not.toContain(tmp);
    }
  });
});

describe('agents', () => {
  it('prints the registry; --init writes the default registry once and never overwrites', async () => {
    const list = await cli(['agents']);
    expect(list.code).toBe(0);
    expect(list.out.trim().split('\n')).toHaveLength(5);
    expect(list.out).toMatch(/chatgpt\s+enabled\s+clearance: normal/);

    const file = path.join(state, 'registry.json');
    expect(fs.existsSync(file)).toBe(false);
    const init = await cli(['agents', '--init']);
    expect(init.code, init.err).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(defaultRegistryJson());

    fs.writeFileSync(file, JSON.stringify({ version: 1, agents: { gemini: { enabled: false } } }));
    const again = await cli(['agents', '--init']);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/^error REGISTRY: registry\.json already exists/);
    expect(again.err).not.toContain(tmp);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).agents.gemini.enabled).toBe(false);
    expect((await cli(['agents'])).out).toMatch(/gemini\s+disabled/);
  });

  it('an agent cannot --init', async () => {
    const r = await cli(['--as', 'chatgpt', 'agents', '--init']);
    expect(r.code).toBe(1);
    expect(fs.existsSync(path.join(state, 'registry.json'))).toBe(false);
  });

  it('a broken registry is `error REGISTRY` (one line, exit 1), not INTERNAL', async () => {
    fs.mkdirSync(path.join(state, 'registry.json'), { recursive: true });
    const r = await cli(['agents']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^error REGISTRY: /);
    expect(r.err.trim().split('\n')).toHaveLength(1);
    expect(r.err).not.toContain(tmp);
    const j = await cli(['agents', '--json']);
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out)).toMatchObject({ code: 'REGISTRY' });
    fs.rmSync(path.join(state, 'registry.json'), { recursive: true });
    fs.writeFileSync(path.join(state, 'registry.json'), '{ not json');
    const t = await cli(['agents']);
    expect(t.err).toMatch(/^error REGISTRY: /);
  });

  it('refuses to replace a registry.json that is a folder', async () => {
    fs.mkdirSync(path.join(state, 'registry.json'), { recursive: true });
    const r = await cli(['agents', '--init']);
    expect(r.code).toBe(1);
  });
});

describe('hostile and awkward input', () => {
  it('a 1 MB argument fails cleanly (exit 1), no crash', async () => {
    const big = 'x'.repeat(1_000_000);
    const a = await cli(['capture', big]);
    expect(a.code).toBe(1);
    expect(a.err).toMatch(/^error INVALID_INPUT: /);
    expect(a.err.length).toBeLessThan(2000);
    const b = await cli(['search', big]);
    expect(b.code).toBe(1);
    expect(b.err).toMatch(/^error INVALID_INPUT: /);
    const c = await cli(['read', big]);
    expect(c.code).toBe(1);
    expect(c.err.length).toBeLessThan(2000);
  });

  it('refs with spaces, parentheses and non-ASCII letters work', async () => {
    const c = await json(['capture', 'Zażółć gęślą jaźń: notatka o łabędziach']);
    expect(c.created).toBe(true);
    expect(c.path).toMatch(/[ ()]/);
    const r = await cli(['read', c.path]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('łabędziach');
    const byId = await cli(['read', c.id]);
    expect(byId.code).toBe(0);
    const n = await json(['create', '--title', 'Notiz über Äpfel', '--type', 'knowledge', '--body', 'Äpfel sind gesund']);
    expect((await cli(['read', n.path])).out).toContain('Äpfel sind gesund');
  });

  it('invisible, zero-width, bidi and tag characters are neutralised, emoji selectors are kept', async () => {
    const cp = (...c: number[]): string => String.fromCodePoint(...c);
    const hidden = [0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x061c, 0xad, 0x2060, 0x2061, 0x2064, 0xfeff, 0x180e, 0x34f, 0xe0041, 0xe0000, 0xe007f, 0xfff9, 0xfffb, 0x80, 0x9b, 0x9f, 0x7f, 0xfe00, 0xfe0d, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069, 0x1b, 0x0d, 0x08];
    for (const c of hidden) expect(safe(`a${cp(c)}b`), `U+${c.toString(16)}`).toBe('a?b');
    for (const c of [0xfe0e, 0xfe0f, 0x09, 0x0a, 0x20, 0xa0, 0xe9, 0x4e2d, 0x1f600]) expect(safe(`a${cp(c)}b`), `U+${c.toString(16)}`).toBe(`a${cp(c)}b`);
    expect(oneLine(`t${cp(0x200f)}itle
x`)).toBe('t?itle x');
    // end to end: title, body, search snippet and pending on a terminal
    const sneaky = `Tit${cp(0x200b)}le${cp(0x200f)} ${cp(0xe0041)}tag`;
    const body = `quiet${cp(0x2060)}word ${cp(0x061c)}hidden${cp(0xad)}marks wombat`;
    await json(['create', '--title', sneaky, '--type', 'knowledge', '--body', body]);
    const bad = new RegExp(`[${cp(0x200b)}-${cp(0x200f)}${cp(0x061c)}${cp(0xad)}${cp(0x2060)}${cp(0xe0041)}]`, 'u');
    for (const argv of [['search', 'wombat'], ['pending']]) {
      const r = await cli(argv);
      expect(bad.test(r.out), argv.join(' ')).toBe(false);
    }
    const hit = (await json(['search', 'wombat'])).hits[0].path as string;
    const raw = await cli(['read', hit, '--raw'], { isTTY: true });
    expect(bad.test(raw.out)).toBe(false);
    expect(bad.test((await cli(['read', hit])).out)).toBe(false);
  });

  it('control characters from notes never reach the terminal', async () => {
    const esc = String.fromCharCode(27);
    expect(safe(`a${esc}[31mred${esc}[0m\nline\tx${String.fromCharCode(0x202e)}`)).toBe('a?[31mred?[0m\nline\tx?');
    const c = await json(['create', '--title', 'Escapes', '--type', 'knowledge', '--body', `body with ${esc}[2J clear`]);
    const r = await cli(['read', c.path], { isTTY: true });
    expect(r.out).not.toContain(esc);
    expect(r.out).toContain('?[2J clear');
  });
});

describe('spawned end to end', () => {
  const root = process.cwd();
  let e2eEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    const cfgFile = path.join(tmp, 'e2e config.json');
    fs.writeFileSync(cfgFile, JSON.stringify({ vaultPath: vault, statePath: state }));
    const clean: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(clean)) if (k.startsWith('YOSAI_')) delete clean[k];
    e2eEnv = { ...clean, YOSAI_CONFIG: cfgFile, YOSAI_VAULT_PATH: vault, YOSAI_STATE_PATH: state };
  });

  function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/bin/yosai.ts', ...args], {
      cwd: root,
      env: e2eEnv,
      input: '',
      encoding: 'utf8',
      timeout: 90_000,
    });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it('capture then search finds the note', { timeout: 120_000 }, () => {
    const c = run(['capture', 'spawned capture about axolotls']);
    expect(c.status, c.stderr).toBe(0);
    expect(c.stdout).toMatch(/^Created: 06-Inbox\//);
    const s = run(['search', 'axolotls', '--json']);
    expect(s.status, s.stderr).toBe(0);
    expect(JSON.parse(s.stdout).hits).toHaveLength(1);
  });

  it('an agent proposes and pending lists it', { timeout: 120_000 }, () => {
    const p = run(['--as', 'gemini', 'propose', '--title', 'Spawned proposal', '--target-type', 'knowledge', '--body', 'Spawned body about tardigrades']);
    expect(p.status, p.stderr).toBe(0);
    const list = run(['pending']);
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain('Spawned proposal');
    expect(list.stdout).toContain('by gemini');
  });

  it('approve --yes works; without --yes and without a terminal it exits 3', { timeout: 120_000 }, () => {
    const old = run(['create', '--title', 'Spawned old note', '--type', 'knowledge', '--body', 'old body about newts', '--json']);
    expect(old.status, old.stderr).toBe(0);
    const oldPath = JSON.parse(old.stdout).path as string;
    const p = run(['--as', 'chatgpt', 'propose', '--title', 'Spawned newer note', '--target-type', 'knowledge', '--body', 'newer body about newts', '--supersedes', oldPath, '--json']);
    expect(p.status, p.stderr).toBe(0);
    const propPath = JSON.parse(p.stdout).path as string;
    const refused = run(['approve', propPath]);
    expect(refused.status).toBe(3);
    expect(refused.stdout).toContain('Spawned old note');
    expect(refused.stderr).toMatch(/confirmation needed/);
    expect(refused.stderr).not.toMatch(NOSTACK);
    const ok = run(['approve', propPath, '--yes']);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toMatch(/Approved: 03-Knowledge\//);
    expect(ok.stdout).toContain('Supersedes');
  });
});
