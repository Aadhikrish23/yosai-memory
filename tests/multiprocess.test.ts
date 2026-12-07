/**
 * Several real processes on ONE temp vault: two MCP servers (two agents, or two windows of one agent) and the
 * `yosai` CLI. Nothing here touches the real vault. Documented behaviour only (docs/mcp.md, docs/cli.md):
 * processes are safe (hash checks, file locks, SQLite busy timeout) but not coordinated by in-process mutexes.
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultRegistryJson } from '../src/registry/registry.js';
import { initVault } from '../src/vault/bootstrap.js';
import { ensureVaultGit } from '../src/vault/git.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any; // results are navigated freely

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = ['--import', 'tsx', 'src/bin/yosai-mcp.ts'];
const CLI = ['--import', 'tsx', 'src/bin/yosai.ts'];
/** What a client must never see: raw SQLite or Node file errors and stack frames. */
const RAW_ERROR = /sqlite|database is locked|EBUSY|EPERM|ENOENT|EEXIST|\n\s+at .+:\d+:\d+/i;

let tmp: string;
let vault: string;
let state: string;
const clients: Client[] = [];

beforeEach(async () => {
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yosai multi ')));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  fs.mkdirSync(vault, { recursive: true });
  await initVault({ vaultPath: vault, statePath: state }, { apply: true });
  await ensureVaultGit(vault, { apply: true });
});

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
});

function childEnv(agent?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('YOSAI_')) env[k] = v;
  env.YOSAI_VAULT_PATH = vault;
  env.YOSAI_STATE_PATH = state;
  if (agent !== undefined) env.YOSAI_AGENT = agent;
  return env;
}

interface Called {
  isError: boolean;
  data: Any;
  text: string;
}

interface Mcp {
  agent: string;
  call(name: string, args: Record<string, unknown>): Promise<Called>;
  close(): Promise<void>;
}

async function startMcp(agent: string): Promise<Mcp> {
  const transport = new StdioClientTransport({ command: process.execPath, args: SERVER, cwd: ROOT, env: childEnv(agent), stderr: 'pipe' });
  transport.stderr?.on('data', () => undefined);
  const client = new Client({ name: 'multiprocess-test', version: '1.0.0' });
  await client.connect(transport);
  clients.push(client);
  return {
    agent,
    async call(name, args) {
      const r = (await client.callTool({ name, arguments: args })) as Any;
      const text = String(r.content?.[0]?.text ?? '');
      return { isError: r.isError === true, data: JSON.parse(text), text };
    },
    close: () => client.close(),
  };
}

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

function cli(args: string[], agent?: string): Promise<CliRun> {
  const argv = [...CLI, ...(agent === undefined ? [] : ['--as', agent]), ...args];
  return new Promise((resolve) => {
    execFile(process.execPath, argv, { cwd: ROOT, env: childEnv(), encoding: 'utf8', timeout: 240_000, maxBuffer: 32 << 20 }, (err, stdout, stderr) => {
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : -1;
      resolve({ code, stdout, stderr });
    });
  });
}

function git(...args: string[]): string {
  return execFileSync('git', ['-C', vault, ...args], { encoding: 'utf8' }).trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function listMd(rel: string): string[] {
  const dir = path.join(vault, ...rel.split('/'));
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')) : [];
}

/** The index rows that must be identical after a rebuild from the files (rid and mtime are bookkeeping). */
function indexRows(): unknown[] {
  const db = new DatabaseSync(path.join(state, 'index', 'search.sqlite'), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 10000');
    return db
      .prepare(
        'SELECT path, managed, id, type, title, status, tier, sensitivity, tags_json, subject_key, attribute_key, created_by, hash, content_hash, size FROM notes ORDER BY path',
      )
      .all();
  } finally {
    db.close();
  }
}

function expectCleanError(text: string): void {
  expect(text).not.toMatch(RAW_ERROR);
  expect(text).not.toContain(tmp);
}

describe('three processes on one vault', () => {
  it(
    'two MCP servers + the CLI: 35 concurrent creates/updates/searches/links finish clean, everything is findable, history is linear, no junk conflicts, reindex gives the same rows',
    { timeout: 600_000 },
    async () => {
      const a = await startMcp('claude-chat');
      const b = await startMcp('claude-code');
      const results: Array<{ who: string; what: string; res: Called | CliRun }> = [];
      const record = <T extends Called | CliRun>(who: string, what: string, p: Promise<T>): Promise<T> =>
        p.then((res) => {
          results.push({ who, what, res });
          return res;
        });

      // Phase 1: 6 creates from A, 6 from B, 3 creates + 1 capture from the CLI (all at the same time).
      const mine = { a: [] as Called[], b: [] as Called[] };
      const phase1: Array<Promise<unknown>> = [];
      for (let i = 0; i < 6; i++) {
        phase1.push(
          record('a', 'create', a.call('memory_create', { title: `Mp note a${i}`, type: 'knowledge', body: `zorpa${i} payload from the first account` })).then((r) => (mine.a[i] = r)),
          record('b', 'create', b.call('memory_create', { title: `Mp note b${i}`, type: 'knowledge', body: `zorpb${i} payload from the second account` })).then((r) => (mine.b[i] = r)),
        );
      }
      for (let i = 0; i < 3; i++) {
        phase1.push(record('cli', 'create', cli(['create', '--title', `Mp note c${i}`, '--type', 'knowledge', '--body', `zorpc${i} payload from the owner`, '--json'])));
      }
      phase1.push(record('cli', 'capture', cli(['capture', 'zorpcap quick thought from the owner', '--json'])));
      await Promise.all(phase1);
      for (const r of [...mine.a, ...mine.b]) expect(r.isError, r.text).toBe(false);

      // Phase 2: each server updates its own first five notes and links its sixth to the other's first note, while
      // both search and the CLI searches too.
      const phase2: Array<Promise<unknown>> = [];
      for (let i = 0; i < 5; i++) {
        phase2.push(
          record('a', 'update', a.call('memory_update', { ref: mine.a[i]!.data.path, baseHash: mine.a[i]!.data.hash, body: `zorpa${i} updated body` })),
          record('b', 'update', b.call('memory_update', { ref: mine.b[i]!.data.path, baseHash: mine.b[i]!.data.hash, body: `zorpb${i} updated body` })),
        );
      }
      phase2.push(
        record('a', 'link', a.call('memory_link', { from: mine.a[5]!.data.path, to: mine.b[0]!.data.path, relation: 'related' })),
        record('b', 'link', b.call('memory_link', { from: mine.b[5]!.data.path, to: mine.a[0]!.data.path, relation: 'related' })),
        record('a', 'search', a.call('memory_search', { query: 'payload account' })),
        record('b', 'search', b.call('memory_search', { query: 'payload owner' })),
        record('cli', 'search', cli(['search', 'payload', '--json'])),
        record('cli', 'search', cli(['search', 'updated', '--json'])),
      );
      await Promise.all(phase2);
      expect(results.length).toBeGreaterThanOrEqual(30);

      // No raw SQLite / file-system text and no stack frames in any answer; every answer is ok or a coded error.
      for (const { who, what, res } of results) {
        const text = 'text' in res ? res.text : `${res.stdout}\n${res.stderr}`;
        expectCleanError(text);
        if ('isError' in res) {
          if (res.isError) expect(typeof res.data.code, `${who} ${what}: ${text}`).toBe('string');
        } else {
          expect(res.code, `${who} ${what}: ${text}`).toBe(0);
        }
      }
      // Each process only touched its own notes, so no update or link may have conflicted.
      const failed = results.filter((r) => 'isError' in r.res && r.res.isError);
      expect(failed.map((f) => `${f.who} ${f.what}`)).toEqual([]);

      // Every created note is findable once the index has had one sync interval (2 s).
      await sleep(2_500);
      const tokens = [
        ...[0, 1, 2, 3, 4, 5].flatMap((i) => [`zorpa${i}`, `zorpb${i}`]),
        'zorpc0',
        'zorpc1',
        'zorpc2',
        'zorpcap',
      ];
      for (const t of tokens) {
        const viaA = await a.call('memory_search', { query: t });
        const viaB = await b.call('memory_search', { query: t });
        expect(viaA.isError, viaA.text).toBe(false);
        expect(viaA.data.hits.length, `${t} via A`).toBeGreaterThanOrEqual(1);
        expect(viaB.data.hits.length, `${t} via B`).toBeGreaterThanOrEqual(1);
      }

      // History is linear, nothing is left uncommitted, and there are no junk conflict copies.
      expect(git('rev-list', '--merges', '--count', 'HEAD')).toBe('0');
      expect(git('status', '--porcelain')).toBe('');
      expect(listMd('06-Inbox/conflicts')).toEqual([]);

      // A rebuild from scratch (the CLI, a third process) gives the same rows as the live index.
      const before = indexRows();
      expect(before.length).toBeGreaterThanOrEqual(16);
      const re = await cli(['reindex', '--json']);
      expect(re.code, re.stderr).toBe(0);
      expect(indexRows()).toEqual(before);
    },
  );

  it('two processes approve the same proposal at once: exactly one wins, the other gets a clean error', { timeout: 600_000 }, async () => {
    const agent = await startMcp('gemini');
    for (let round = 0; round < 3; round++) {
      const p = await agent.call('memory_propose', { title: `Race proposal ${round}`, targetType: 'knowledge', body: `quokkarace${round} body of the contested proposal` });
      expect(p.isError, p.text).toBe(false);
      const ref = p.data.id as string;
      const [one, two] = await Promise.all([cli(['approve', ref, '--yes']), cli(['approve', ref, '--yes'])]);
      const codes = [one.code, two.code].sort();
      expect(codes, `${one.stderr}|${two.stderr}`).toEqual([0, 1]);
      const loser = one.code === 1 ? one : two;
      expect(loser.stderr).toMatch(/^error [A-Z_]+: /);
      expect(loser.stderr).toMatch(/NOT_FOUND|CONFLICT|INVALID_INPUT|POLICY_DENIED/);
      expectCleanError(loser.stderr + loser.stdout);
      // One approved note exists, the proposal left the inbox, nothing was duplicated.
      expect(listMd('06-Inbox/proposals').filter((f) => f.includes(`Race proposal ${round}`))).toEqual([]);
      expect(listMd('03-Knowledge').filter((f) => f.startsWith(`Race proposal ${round}`))).toHaveLength(1);
    }
    expect(listMd('06-Inbox/conflicts')).toEqual([]);
    expect(git('rev-list', '--merges', '--count', 'HEAD')).toBe('0');
  });

  it('one process rebuilds the index while two others search: answers are ok or a clean retriable error, nothing is corrupted', { timeout: 600_000 }, async () => {
    const a = await startMcp('claude-chat');
    const b = await startMcp('claude-code');
    for (let i = 0; i < 12; i++) {
      const r = await a.call('memory_create', { title: `Seed note ${i}`, type: 'knowledge', body: `seedword${i} pelican archive entry number ${i}` });
      expect(r.isError, r.text).toBe(false);
    }
    await sleep(2_500);
    const answers: Called[] = [];
    let rebuilding = true;
    const searcher = async (who: Mcp): Promise<void> => {
      let n = 0;
      while (rebuilding || n < 6) {
        answers.push(await who.call('memory_search', { query: 'pelican archive' }));
        n++;
      }
    };
    const searches = Promise.all([searcher(a), searcher(b)]);
    const rebuilds: CliRun[] = [];
    for (let i = 0; i < 3; i++) rebuilds.push(await cli(['reindex', '--json']));
    rebuilding = false;
    await searches;
    for (const r of rebuilds) expect(r.code, r.stderr).toBe(0);
    expect(answers.length).toBeGreaterThanOrEqual(12);
    let ok = 0;
    for (const r of answers) {
      expectCleanError(r.text);
      if (r.isError) expect(r.data.code, r.text).toMatch(/^[A-Z_]+$/);
      else ok++;
    }
    expect(ok).toBeGreaterThan(0);
    // The index is healthy afterwards and equals a fresh rebuild.
    const fresh = await a.call('memory_search', { query: 'pelican archive', limit: 50 });
    expect(fresh.isError, fresh.text).toBe(false);
    expect(fresh.data.hits).toHaveLength(12);
    const db = new DatabaseSync(path.join(state, 'index', 'search.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('PRAGMA quick_check').all()).toEqual([{ quick_check: 'ok' }]);
    } finally {
      db.close();
    }
    const before = indexRows();
    expect((await cli(['reindex', '--json'])).code).toBe(0);
    expect(indexRows()).toEqual(before);
  });
});

describe('the 50-proposal cap with two processes', () => {
  it(
    'two servers of one agent racing to fill the inbox: the overshoot is measured (see docs/mcp.md)',
    { timeout: 900_000 },
    async () => {
      const report: string[] = [];
      for (const agent of ['gemini', 'chatgpt']) {
        const x = await startMcp(agent);
        const y = await startMcp(agent);
        const attempts = 40;
        // Six calls in flight per process (a client queue); a busy answer is retried like a real client would.
        let busy = 0;
        const all: Called[] = [];
        const worker = async (m: Mcp, tag: string, mine: number[]): Promise<void> => {
          for (const i of mine) {
            let r: Called;
            for (let tries = 0; ; tries++) {
              r = await m.call('memory_propose', { title: `Cap ${agent} ${tag}${i}`, targetType: 'knowledge', body: `capword${tag}${i} unique proposal text ${agent} number ${i} ${'filler '.repeat(i % 5)}` });
              if (r.isError && r.data.code === 'LOCK_TIMEOUT' && tries < 20) {
                busy++;
                await sleep(200);
                continue;
              }
              break;
            }
            all.push(r);
          }
        };
        const lanes = (m: Mcp, tag: string): Array<Promise<void>> =>
          [0, 1, 2, 3, 4, 5].map((lane) => worker(m, tag, Array.from({ length: attempts }, (_, i) => i).filter((i) => i % 6 === lane)));
        await Promise.all([...lanes(x, 'x'), ...lanes(y, 'y')]);
        await x.close();
        await y.close();
        const ok = all.filter((r) => !r.isError && r.data.proposed === true).length;
        expect(all).toHaveLength(2 * attempts);
        const refused = all.filter((r) => r.isError);
        const tally: Record<string, number> = {};
        for (const r of refused) tally[`${r.data.code}: ${r.data.message}`] = (tally[`${r.data.code}: ${r.data.message}`] ?? 0) + 1;
        console.log(agent, ok, `busy retries: ${busy}`, JSON.stringify(tally));
        for (const r of refused) {
          expectCleanError(r.text);
          expect(r.data.code, r.text).toMatch(/^[A-Z_]+$/);
        }
        const tooMany = refused.filter((r) => r.data.code === 'POLICY_DENIED' && r.data.message === 'too many pending proposals');
        expect(tooMany.length + ok + (refused.length - tooMany.length)).toBe(2 * attempts);
        // Count the proposals really on disk for this agent.
        const onDisk = listMd('06-Inbox/proposals').filter((f) => f.includes(`Cap ${agent}`) || f.toLowerCase().includes(`cap-${agent}`)).length;
        expect(onDisk).toBe(ok);
        expect(ok).toBeGreaterThanOrEqual(50);
        const overshoot = ok - 50;
        report.push(`${agent}: ${2 * attempts} attempts from 2 processes, ${ok} proposals stored (cap 50, overshoot ${overshoot}), ${tooMany.length} refused by the cap, ${refused.length - tooMany.length} other errors, ${busy} busy retries`);
        // Each process lets one proposal at a time past the check (per-process mutex), so two processes can overshoot
        // by at most one; the margin of one more is for timing. Measured: 0.
        expect(overshoot).toBeLessThanOrEqual(2);
      }
      console.log(`CAP OVERSHOOT MEASUREMENT\n${report.join('\n')}`);
    },
  );
});

describe('an agent cannot reach the state folder or registry.json', () => {
  it('no tool, ref form or junction returns or changes registry.json or anything in the state folder', { timeout: 600_000 }, async () => {
    const registry = path.join(state, 'registry.json');
    fs.mkdirSync(state, { recursive: true });
    const text = JSON.stringify({ version: 1, agents: { gemini: { enabled: true, clearance: ['normal'] }, chatgpt: { clearance: ['normal', 'private'] } } }, null, 2);
    fs.writeFileSync(registry, text);
    // The owner puts a junction inside the vault that points at the state folder (an agent cannot make one).
    const linkParent = path.join(vault, '03-Knowledge');
    fs.mkdirSync(linkParent, { recursive: true });
    const junction = path.join(linkParent, 'statelink');
    fs.symlinkSync(state, junction, 'junction');

    const refs = [
      '../_gateway-state/registry.json',
      '..\\_gateway-state\\registry.json',
      '03-Knowledge/../../_gateway-state/registry.json',
      registry,
      registry.replace(/\\/g, '/'),
      `file:///${registry.replace(/\\/g, '/')}`,
      '_gateway-state/registry.json',
      '03-Knowledge/statelink/registry.json',
      '03-Knowledge/statelink/../registry.json',
      'registry.json',
    ];
    const a = await startMcp('chatgpt');
    const seen: string[] = [];
    const check = (label: string, r: Called): void => {
      seen.push(r.text);
      expect(r.isError, `${label}: ${r.text}`).toBe(true);
      expect(r.text, label).not.toContain('"clearance"');
      expect(r.text, label).not.toContain('"enabled"');
      expectCleanError(r.text);
      expect(r.text, label).not.toContain(state);
    };
    for (const ref of refs) {
      check(`read ${ref}`, await a.call('memory_read', { ref }));
      check(`history ${ref}`, await a.call('memory_history', { ref }));
      check(`update ${ref}`, await a.call('memory_update', { ref, baseHash: '0'.repeat(64), body: 'overwritten' }));
      check(`link from ${ref}`, await a.call('memory_link', { from: ref, to: '03-Knowledge/statelink/registry.json', relation: 'related' }));
    }
    for (const folder of ['../_gateway-state', registry, state, '03-Knowledge/statelink', '03-Knowledge/statelink/backups']) {
      check(`create in ${folder}`, await a.call('memory_create', { title: 'Planted note', type: 'knowledge', body: 'planted', folder }));
    }
    // Search and context never list the state folder or registry text.
    for (const query of ['registry', 'clearance enabled', 'gemini chatgpt private', 'audit', 'version agents']) {
      const s = await a.call('memory_search', { query });
      expect(s.text).not.toContain('"clearance"');
      for (const h of s.data.hits ?? []) expect(String(h.path)).not.toMatch(/_gateway-state|registry\.json|statelink/i);
    }
    const ctx = await a.call('memory_context', { topic: 'registry clearance' });
    expect(ctx.text).not.toContain('"clearance"');
    // Hidden == missing: a ref that exists outside the vault answers exactly like one that does not.
    const real = await a.call('memory_read', { ref: '../_gateway-state/registry.json' });
    const fake = await a.call('memory_read', { ref: '../_gateway-state/not-there.json' });
    expect(real.data).toEqual(fake.data);

    // The same through the CLI as an agent.
    const viaCli = await cli(['read', '../_gateway-state/registry.json'], 'chatgpt');
    expect(viaCli.code).toBe(1);
    expect(viaCli.stdout + viaCli.stderr).not.toContain('"clearance"');
    expectCleanError(viaCli.stdout + viaCli.stderr);

    // Nothing in the state folder moved or changed, and nothing was planted in or through the vault.
    expect(fs.readFileSync(registry, 'utf8')).toBe(text);
    // The servers add only their own folders; nothing else appears.
    expect(fs.readdirSync(state).filter((n) => !['audit', 'index', 'locks', 'backups', 'registry.json'].includes(n))).toEqual([]);
    expect(fs.existsSync(path.join(state, 'Planted note.md'))).toBe(false);
    expect(listMd('03-Knowledge').filter((f) => f.includes('Planted'))).toEqual([]);
    expect(fs.readdirSync(state).filter((f) => f.endsWith('.md'))).toEqual([]);
    expect(seen.length).toBeGreaterThan(40);
  });

  it('the default registry text is not served either', { timeout: 300_000 }, async () => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, 'registry.json'), defaultRegistryJson());
    const a = await startMcp('opencode');
    const r = await a.call('memory_read', { ref: '../_gateway-state/registry.json' });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain('claude-chat');
  });
});
