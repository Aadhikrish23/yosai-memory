import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import type { ClearanceProvider } from '../src/ops/access.js';
import { OpError } from '../src/ops/errors.js';
import { codePointLength } from '../src/security/clean-text.js';
import { createVaultStore } from '../src/storage/vault-store.js';
import { ensureVaultGit } from '../src/vault/git.js';
import {
  auditEntries,
  auditText,
  caught,
  created,
  errorShape,
  ID,
  open,
  opEntries,
  PRIVATE_BODY,
  SECRET_BODY,
  state,
  tmp,
  UNMANAGED_BODY,
  useServiceFixture,
  vault,
  write,
} from './helpers/service-fixture.js';

useServiceFixture();

const AGENT: ActorId = 'claude-code';
const cp = (...codes: number[]): string => String.fromCodePoint(...codes);

let savedEnv: Record<string, string | undefined>;
const ISOLATED_ENV_KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];

beforeEach(() => {
  savedEnv = Object.fromEntries(ISOLATED_ENV_KEYS.map((k) => [k, process.env[k]]));
  const emptyConfig = path.join(tmp, 'empty gitconfig');
  fs.writeFileSync(emptyConfig, '');
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_DIR;
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], {
    cwd: vault,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function nid(n: number): string {
  return `mem-${n.toString(16).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
}

interface NoteSpec {
  id: string;
  title: string;
  body: string;
  type?: string;
  status?: string;
  sensitivity?: string;
  tags?: string[];
  subject?: string;
  updated?: string;
  expires?: string;
}

/** A managed note; the title and tags are JSON-quoted (valid YAML), so any text survives. */
function note(o: NoteSpec): string {
  const type = o.type ?? 'knowledge';
  const lines = [
    '---',
    `id: ${o.id}`,
    `type: ${type}`,
    `title: ${JSON.stringify(o.title)}`,
    `status: ${o.status ?? 'draft'}`,
    `tier: ${['identity', 'preference', 'decision'].includes(type) ? 'canonical' : 'auto'}`,
    'created: 2026-12-01T10:00:00.000Z',
    `updated: ${o.updated ?? '2026-12-02T10:00:00.000Z'}`,
    'created_by: owner',
    'updated_by: owner',
    'source: test',
  ];
  if (o.sensitivity) lines.push(`sensitivity: ${o.sensitivity}`);
  if (o.tags) lines.push(`tags: ${JSON.stringify(o.tags)}`);
  if (o.subject) lines.push(`subject: ${JSON.stringify(o.subject)}`);
  if (o.expires) lines.push(`expires: ${JSON.stringify(o.expires)}`);
  lines.push('---', '', o.body, '');
  return lines.join('\n');
}

function titles(r: { items: Array<{ title: string }> }): string[] {
  return r.items.map((i) => i.title);
}

// ---------------------------------------------------------------------------------------------------------------
describe('history', () => {
  async function initGit(): Promise<void> {
    await ensureVaultGit(vault, { apply: true });
  }

  /** Creates a note as an agent, then changes it twice as the owner: three commits, all with trailers. */
  async function threeCommits(svc: Awaited<ReturnType<typeof open>>): Promise<{ path: string; id: string }> {
    const c = created(await svc.create({ actor: AGENT, title: 'History note', type: 'knowledge', body: 'first version of the text' }));
    let r = await svc.read({ actor: 'owner', ref: c.path });
    await svc.update({ actor: 'owner', ref: c.path, baseHash: r.note.hash, body: 'second version of the text' });
    r = await svc.read({ actor: 'owner', ref: c.path });
    await svc.update({ actor: 'owner', ref: c.path, baseHash: r.note.hash, body: 'third version of the text' });
    return { path: c.path, id: c.id };
  }

  it('returns commits and audit entries newest first for a note the actor can see, and honours the limit', async () => {
    await initGit();
    const svc = await open();
    const { path: rel, id } = await threeCommits(svc);

    const h = await svc.history({ actor: AGENT, ref: rel });
    expect(h.path).toBe(rel);
    expect(h.commits.map((c) => [c.agent, c.operation])).toEqual([
      ['owner', 'memory_update'],
      ['owner', 'memory_update'],
      [AGENT, 'memory_create'],
    ]);
    for (const c of h.commits) expect(c.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(new Set(h.commits.map((c) => c.sha)).size).toBe(3);

    expect(h.audit.length).toBeGreaterThanOrEqual(3);
    const stamps = h.audit.map((a) => a.ts);
    expect([...stamps].sort().reverse()).toEqual(stamps);
    expect(h.audit.some((a) => a.operation === 'memory_create' && a.agent === AGENT)).toBe(true);
    expect(h.audit.some((a) => a.hashAfter !== undefined)).toBe(true);
    for (const a of h.audit) {
      expect(Object.keys(a).every((k) => ['ts', 'agent', 'operation', 'result', 'noteId', 'hashBefore', 'hashAfter', 'detail'].includes(k))).toBe(true);
    }

    const byId = await svc.history({ actor: 'owner', ref: id });
    expect(byId.path).toBe(rel);
    expect(byId.commits.map((c) => c.sha)).toEqual(h.commits.map((c) => c.sha));

    const two = await svc.history({ actor: AGENT, ref: rel, limit: 2 });
    expect(two.commits).toHaveLength(2);
    expect(two.commits[0]).toEqual(h.commits[0]);
    expect(two.audit).toHaveLength(2);
    expect(two.audit[0]!.ts >= two.audit[1]!.ts).toBe(true);
  });

  it('has no leaks: no absolute path, no content, no diff in the result', async () => {
    await initGit();
    const svc = await open();
    const { path: rel } = await threeCommits(svc);
    const text = JSON.stringify(await svc.history({ actor: 'owner', ref: rel }));
    expect(text).not.toContain(tmp.replaceAll('\\', '\\\\'));
    expect(text).not.toContain(path.basename(tmp));
    expect(text).not.toContain('version of the text');
    expect(text).not.toContain('_gateway-state');
    expect(text).not.toContain('.git');
  });

  it('works without a git repository (no commits, audit entries still there)', async () => {
    const svc = await open();
    const { path: rel } = await threeCommits(svc);
    const h = await svc.history({ actor: 'owner', ref: rel });
    expect(h.commits).toEqual([]);
    expect(h.audit.length).toBeGreaterThan(0);
  });

  it('does not follow a rename: the history starts at the rename and never names the old file', async () => {
    await initGit();
    const svc = await open({ syncStaleMs: 0 });
    const c = created(
      await svc.create({ actor: AGENT, title: 'Before the move', type: 'knowledge', body: 'text of the note. '.repeat(40) }),
    );
    fs.mkdirSync(path.join(vault, '03-Knowledge', 'moved'));
    const newRel = '03-Knowledge/moved/After the move.md';
    git('mv', c.path, newRel);
    git('commit', '-m', 'move it', '-m', ['Agent: owner', 'Operation: move'].join(String.fromCharCode(10)));
    const h = await svc.history({ actor: 'owner', ref: newRel });
    expect(h.path).toBe(newRel);
    expect(h.commits.map((x) => x.subject)).toEqual(['move it']);
    expect(h.commits.map((x) => x.operation)).toEqual(['move']);
    expect(JSON.stringify(h)).not.toContain(path.basename(c.path));
  });

  it('hidden is missing: private, secret, unmanaged and absent notes give one identical NOT_FOUND, like read', async () => {
    await initGit();
    const svc = await open();
    const refs = [
      '03-Knowledge/private.md',
      '04-Memory/secret.md',
      'Welcome.md',
      '03-Knowledge/never-existed.md',
      ID.priv,
      ID.secret,
      'mem-99999999-9999-4999-8999-999999999999',
    ];
    for (const ref of refs) {
      const before = auditEntries().length;
      const viaRead = await caught(svc.read({ actor: AGENT, ref }));
      const readAudit = auditEntries().slice(before);
      const viaHistory = await caught(svc.history({ actor: AGENT, ref }));
      const historyAudit = auditEntries().slice(before + readAudit.length);

      expect(viaHistory).toBeInstanceOf(OpError);
      expect(viaHistory.code).toBe('NOT_FOUND');
      expect(viaHistory.message).toBe('note not found');
      expect(JSON.stringify(errorShape(viaHistory))).toBe(JSON.stringify(errorShape(viaRead)));

      expect(readAudit).toHaveLength(1);
      expect(historyAudit).toHaveLength(1);
      const strip = (e: Record<string, unknown>): string => JSON.stringify({ ...e, ts: undefined, operation: undefined });
      expect(strip(historyAudit[0]!)).toBe(strip(readAudit[0]!));
      expect(historyAudit[0]!.operation).toBe('memory_history');
      expect(historyAudit[0]!.path).toBeUndefined();
    }
    // The owner sees the private note; nobody sees the secret one.
    expect((await svc.history({ actor: 'owner', ref: '03-Knowledge/private.md' })).path).toBe('03-Knowledge/private.md');
    expect((await caught(svc.history({ actor: 'owner', ref: '04-Memory/secret.md' }))).code).toBe('NOT_FOUND');
  });

  it('rejects hostile input as INVALID_INPUT and runs no git', async () => {
    await initGit();
    const svc = await open();
    const cases: unknown[] = [
      { actor: AGENT, ref: '../x.md' },
      { actor: AGENT, ref: '..\\..\\x.md' },
      { actor: AGENT, ref: 'C:\\Windows\\x.md' },
      { actor: AGENT, ref: '/etc/passwd.md' },
      { actor: AGENT, ref: 'a\u0000b.md' },
      { actor: AGENT, ref: 'not-a-note.txt' },
      { actor: AGENT, ref: '' },
      { actor: AGENT, ref: '03-Knowledge/private.md', limit: 0 },
      { actor: AGENT, ref: '03-Knowledge/private.md', limit: 101 },
      { actor: AGENT, ref: '03-Knowledge/private.md', limit: 1.5 },
      { actor: AGENT, ref: '03-Knowledge/private.md', limit: '5' },
      { actor: AGENT, ref: '03-Knowledge/private.md', limit: Number.NaN },
      { actor: AGENT, ref: '03-Knowledge/private.md', limit: -1 },
      { actor: AGENT, ref: '03-Knowledge/private.md', extra: 1 },
      { actor: AGENT, ref: 'x'.repeat(301) },
    ];
    for (const input of cases) {
      const err = await caught(svc.history(input as never));
      expect(err.code, JSON.stringify(input).slice(0, 60)).toBe('INVALID_INPUT');
    }
    expect((await caught(svc.history({ actor: 'nobody', ref: 'a.md' } as never))).code).toBe('INVALID_INPUT');
  });

  describe('audit entries', () => {
    const NOTE = '03-Knowledge/Audit target.md';
    const OTHER = '03-Knowledge/Other note.md';
    const day = (d: string): string => path.join(state, 'audit', `${d}.jsonl`);
    function line(o: Record<string, unknown>): string {
      return JSON.stringify({ ts: '2026-11-30T10:00:00.000Z', agent: 'owner', operation: 'update', result: 'ok', ...o });
    }

    async function setup(): Promise<Awaited<ReturnType<typeof open>>> {
      write(NOTE, note({ id: nid(1), title: 'Audit target', body: 'body' }));
      write(OTHER, note({ id: nid(2), title: 'Other note', body: 'body' }));
      fs.mkdirSync(path.join(state, 'audit'), { recursive: true });
      return open();
    }

    it('keeps only entries of this path (case-insensitive), whitelisted, newest first, skipping garbage', async () => {
      const svc = await setup();
      const hash = 'a'.repeat(64);
      fs.writeFileSync(
        day('2026-11-29'),
        [
          line({ ts: '2026-11-29T01:00:00.000Z', path: NOTE, operation: 'old' }),
          line({ ts: '2026-11-29T02:00:00.000Z', path: OTHER, operation: 'other-note' }),
        ].join('\n') + '\n',
      );
      fs.writeFileSync(
        day('2026-11-30'),
        [
          line({ ts: '2026-11-30T01:00:00.000Z', path: NOTE.toUpperCase().replace('.MD', '.md'), operation: 'upper', hashBefore: hash, hashAfter: hash, noteId: nid(1) }),
          'this is not json',
          '{"ts": "2026-11-30T01:30:00.000Z", "agent": "owner", "operation": "torn',
          line({ ts: '2026-11-30T02:00:00.000Z', path: OTHER, operation: 'other-note' }),
          JSON.stringify({ ts: '2026-11-30T03:00:00.000Z', agent: 'owner', operation: 'foreign', result: 'ok', path: NOTE, surprise: 1 }),
          JSON.stringify({ ts: '2026-11-30T04:00:00.000Z', agent: 'mallory', operation: 'bad-agent', result: 'ok', path: NOTE }),
          `{"pad":"${'x'.repeat(70_000)}","path":"${NOTE}"}`,
          '',
          '   ',
          line({
            ts: '2026-11-30T05:00:00.000Z',
            path: NOTE,
            operation: 'exact',
            detail: 'not-found',
            backup: path.join(state, 'backups', 'secret.bak'),
            commit: 'b'.repeat(40),
            hashAfter: 'not-a-hash',
            noteId: 'mem-not-an-id',
          }),
          line({ ts: '2026-11-30T06:00:00.000Z', path: NOTE, operation: 'git', detail: `not committed: fatal: ${state} index.lock exists` }),
          line({ ts: '2026-11-30T07:00:00.000Z', path: NOTE, operation: 'counts', detail: 'results=3 index=1' }),
        ].join('\n') + '\n',
      );
      const h = await svc.history({ actor: 'owner', ref: NOTE });
      expect(h.audit.map((a) => a.operation)).toEqual(['counts', 'git', 'exact', 'upper', 'old']);
      const byOp = Object.fromEntries(h.audit.map((a) => [a.operation, a]));
      expect(byOp['counts']).toEqual({ ts: '2026-11-30T07:00:00.000Z', agent: 'owner', operation: 'counts', result: 'ok', detail: 'results=3 index=1' });
      expect(byOp['git']).toEqual({ ts: '2026-11-30T06:00:00.000Z', agent: 'owner', operation: 'git', result: 'ok' });
      expect(byOp['exact']).toEqual({ ts: '2026-11-30T05:00:00.000Z', agent: 'owner', operation: 'exact', result: 'ok', detail: 'not-found' });
      expect(byOp['upper']).toMatchObject({ hashBefore: hash, hashAfter: hash, noteId: nid(1) });
      const text = JSON.stringify(h.audit);
      expect(text).not.toContain('backup');
      expect(text).not.toContain('secret.bak');
      expect(text).not.toContain('"path"');
      expect(text).not.toContain('"commit"');
      expect(text).not.toContain('index.lock');
      expect(text).not.toContain(state.replaceAll('\\', '\\\\'));
    });

    it('does not read more than a bounded tail of the newest files', async () => {
      const svc = await setup();
      // 20 daily files: the oldest ones fall outside the newest 14.
      for (let d = 1; d <= 20; d++) {
        const date = `2026-10-${String(d).padStart(2, '0')}`;
        fs.writeFileSync(day(date), line({ ts: `${date}T10:00:00.000Z`, path: NOTE, operation: `day-${d}` }) + '\n');
      }
      // One 6 MB file: only the last MiB is looked at, so its first entry is out of reach.
      const filler = line({ path: OTHER, operation: 'filler', detail: 'x'.repeat(900) });
      const lines = [line({ ts: '2026-11-30T00:00:00.000Z', path: NOTE, operation: 'too-old-in-file' })];
      for (let i = 0; i < 7000; i++) lines.push(filler);
      lines.push(line({ ts: '2026-11-30T23:00:00.000Z', path: NOTE, operation: 'recent-in-file' }));
      fs.writeFileSync(day('2026-11-30'), lines.join('\n') + '\n');

      const t0 = Date.now();
      const h = await svc.history({ actor: 'owner', ref: NOTE, limit: 100 });
      expect(Date.now() - t0).toBeLessThan(5_000);
      const ops = h.audit.map((a) => a.operation);
      expect(ops[0]).toBe('recent-in-file');
      expect(ops).not.toContain('too-old-in-file');
      expect(ops).toContain('day-20');
      expect(ops).not.toContain('day-1');
      expect(ops).not.toContain('day-6'); // 21 candidates - 14 newest files kept
    });

    it('cleans and caps ts and operation', async () => {
      const svc = await setup();
      const zw = cp(0x200b);
      fs.writeFileSync(
        day('2026-11-30'),
        line({ ts: `2026-11-30T01:00:00.000Z${'9'.repeat(200)}`, path: NOTE, operation: `op${zw}${cp(7)}${'x'.repeat(200)}` }) + '\n',
      );
      const h = await svc.history({ actor: 'owner', ref: NOTE });
      expect(h.audit).toHaveLength(1);
      expect(codePointLength(h.audit[0]!.ts)).toBeLessThanOrEqual(64);
      expect(h.audit[0]!.operation).toBe(`op${'x'.repeat(62)}`);
    });

    it('returns [] when there is no audit folder at all', async () => {
      write(NOTE, note({ id: nid(1), title: 'Audit target', body: 'body' }));
      const svc = await open();
      fs.rmSync(path.join(state, 'audit'), { recursive: true, force: true });
      const h = await svc.history({ actor: 'owner', ref: NOTE });
      expect(h.commits).toEqual([]);
      expect(h.audit).toEqual([]);
    });
  });

  describe('a copy of a hidden file does not borrow its history and does not leak how similar it is', () => {
    const lines = (from: number, to: number): string[] =>
      Array.from({ length: to - from }, (_, i) => `line ${from + i}: the quick brown fox number ${from + i} jumps over the lazy dog`);
    const exact = lines(0, 90).join('\n');
    const similar = [...lines(0, 60), ...lines(1000, 1030)].join('\n');
    const oneWord = exact.replace('number 40 ', 'number forty ');
    const unrelated = lines(5000, 5090).join('\n');

    const kinds: Array<{ kind: string; rel: string; make: (body: string) => string }> = [
      { kind: 'private', rel: '03-Knowledge/Private Original.md', make: (body) => note({ id: nid(900), title: 'Private Original', body, sensitivity: 'private' }) },
      { kind: 'secret', rel: '04-Memory/Secret Original.md', make: (body) => note({ id: nid(901), type: 'memory', title: 'Secret Original', body, sensitivity: 'secret' }) },
      { kind: 'unmanaged', rel: 'Handwritten.md', make: (body) => `${body}\n` },
    ];

    for (const { kind, rel, make } of kinds) {
      it(`${kind} source: exact, 65 percent, one-word-changed and unrelated bodies show the same history length`, async () => {
        await ensureVaultGit(vault, { apply: true });
        for (let i = 0; i < 3; i++) {
          write(rel, make(`${exact}\nedit ${i}`));
          git('add', '--', rel);
          git('commit', '-m', `owner edit ${i}`, '-m', ['Agent: owner', 'Operation: edit'].join(String.fromCharCode(10)));
        }
        const hidden = git('log', '--format=%H', '--', rel).split('\n').filter(Boolean);
        expect(hidden.length).toBeGreaterThanOrEqual(3);

        const svc = await open({ syncStaleMs: 0 });
        const lengths: Record<string, number> = {};
        for (const [variant, body] of [['exact', exact], ['similar', similar], ['one word', oneWord], ['unrelated', unrelated]] as const) {
          const c = created(await svc.create({ actor: 'chatgpt', title: `Copy ${variant}`, type: 'knowledge', body }));
          const h = await svc.history({ actor: 'chatgpt', ref: c.path });
          lengths[variant] = h.commits.length;
          const shas = h.commits.map((x) => x.sha);
          for (const sha of hidden) expect(shas).not.toContain(sha);
          for (const x of h.commits) expect(x.subject).not.toContain(rel);
          expect(JSON.stringify(h)).not.toContain('owner edit');
        }
        // The gateway's own commit of the new note is the only one (or none when git is not used for creates).
        expect(new Set(Object.values(lengths)).size).toBe(1);
      });
    }
  });

  it('shows the history of a note whose name starts with a dash', async () => {
    await ensureVaultGit(vault, { apply: true });
    write('-x.md', note({ id: nid(910), title: 'Dash note', body: Array.from({ length: 40 }, (_, k) => `dash line ${k} with its own words ${k * 7919}`).join(String.fromCharCode(10)) }));
    git('add', '--', '-x.md');
    git('commit', '-m', 'dash note', '-m', ['Agent: owner', 'Operation: create'].join(String.fromCharCode(10)));
    const svc = await open();
    const h = await svc.history({ actor: AGENT, ref: '-x.md' });
    expect(h.path).toBe('-x.md');
    expect(h.commits.map((c) => c.subject)).toEqual(['dash note']);
  });

  it('audits itself with the path and counts only', async () => {
    await initGit();
    const svc = await open();
    const { path: rel } = await threeCommits(svc);
    await svc.history({ actor: AGENT, ref: rel });
    const [e] = opEntries('memory_history');
    expect(e).toMatchObject({ agent: AGENT, result: 'ok', path: rel });
    expect(String(e!.detail)).toMatch(/^commits=\d+ audit=\d+$/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('context', () => {
  const ids = {
    me: nid(10),
    mePublic: nid(11),
    meDraft: nid(12),
    prefNormal: nid(13),
    prefPrivate: nid(14),
    prefSecret: nid(15),
    project: nid(20),
    projectBySubject: nid(21),
    projectOther: nid(22),
    decision: nid(30),
    decisionDraft: nid(31),
    decisionArchived: nid(32),
    decisionUnrelated: nid(33),
    sqlite: nid(40),
    sqlitePrivate: nid(41),
    proposal: nid(42),
  };

  /** A small vault that exercises every group and every exclusion. */
  function seedContext(): void {
    write('01-Identity/me.md', note({ id: ids.me, type: 'identity', status: 'approved', title: 'Who I am (private)', body: 'I am the owner and I prefer short answers.', updated: '2026-12-03T10:00:00.000Z' }));
    write('01-Identity/me-public.md', note({ id: ids.mePublic, type: 'identity', status: 'approved', sensitivity: 'normal', title: 'Public profile', body: 'Public profile text for every agent.', updated: '2026-12-02T10:00:00.000Z' }));
    write('01-Identity/me-draft.md', note({ id: ids.meDraft, type: 'identity', status: 'draft', sensitivity: 'normal', title: 'Draft identity', body: 'Draft identity zebracorn text.' }));
    write('01-Identity/pref.md', note({ id: ids.prefNormal, type: 'preference', status: 'approved', sensitivity: 'normal', title: 'Editor preference', body: 'Use tabs, never spaces.', updated: '2026-12-04T10:00:00.000Z' }));
    write('01-Identity/pref-private.md', note({ id: ids.prefPrivate, type: 'preference', status: 'approved', sensitivity: 'private', title: 'Private preference', body: 'Private preference text.' }));
    write('01-Identity/pref-secret.md', note({ id: ids.prefSecret, type: 'preference', status: 'approved', sensitivity: 'secret', title: 'Secret preference', body: 'Secret preference lanternfish.' }));

    write('02-Projects/Yosai Gateway.md', note({ id: ids.project, type: 'project', status: 'draft', title: 'Yosai Gateway', tags: ['project:yosai-gateway'], body: 'The gateway project plan.', updated: '2026-12-05T10:00:00.000Z' }));
    write('02-Projects/Alpha.md', note({ id: ids.projectBySubject, type: 'project', title: 'Alpha', subject: 'Yosai Gateway', body: 'Alpha is about the same project.', updated: '2026-12-04T10:00:00.000Z' }));
    write('02-Projects/Other.md', note({ id: ids.projectOther, type: 'project', title: 'Unrelated project', body: 'Nothing to see.' }));

    write('07-Decisions/Use sqlite.md', note({ id: ids.decision, type: 'decision', status: 'approved', title: 'Use SQLite FTS', tags: ['yosai-gateway'], body: 'We decided to use SQLite FTS5 for search.', updated: '2026-12-03T10:00:00.000Z' }));
    write('07-Decisions/draft.md', note({ id: ids.decisionDraft, type: 'decision', status: 'draft', title: 'Draft decision sqlite', tags: ['yosai-gateway'], body: 'Draft decision about sqlite.' }));
    write('07-Decisions/archived.md', note({ id: ids.decisionArchived, type: 'decision', status: 'archived', title: 'Archived decision sqlite', tags: ['yosai-gateway'], body: 'Archived decision about sqlite.' }));
    write('07-Decisions/unrelated.md', note({ id: ids.decisionUnrelated, type: 'decision', status: 'approved', title: 'Lunch choice', body: 'Soup on Fridays.' }));

    write('03-Knowledge/Search tuning.md', note({ id: ids.sqlite, title: 'Search tuning', body: 'Notes about sqlite ranking and tuning.', updated: '2026-12-02T10:00:00.000Z' }));
    write('03-Knowledge/Private sqlite.md', note({ id: ids.sqlitePrivate, title: 'Private sqlite thoughts', sensitivity: 'private', body: 'Private sqlite thoughts.' }));
    write('06-Inbox/Proposal.md', note({ id: ids.proposal, type: 'proposal', status: 'proposed', title: 'Proposal about sqlite', body: 'Proposal to change sqlite settings.' }));
  }

  it('without arguments returns only approved identity and preference notes the actor may see', async () => {
    seedContext();
    const svc = await open();

    const owner = await svc.context({ actor: 'owner' });
    expect(titles(owner)).toEqual(['Who I am (private)', 'Public profile', 'Editor preference', 'Private preference']);
    expect(owner.items.map((i) => i.type)).toEqual(['identity', 'identity', 'preference', 'preference']);
    expect(owner.truncated).toBe(false);
    expect(owner.budget).toBe(6000);

    // The owner's private identity note appears for the owner only.
    for (const actor of [AGENT, 'chatgpt', 'gateway'] as ActorId[]) {
      const r = await svc.context({ actor });
      expect(titles(r), actor).toEqual(['Public profile', 'Editor preference']);
    }
  });

  it('never returns drafts of canonical types, secret notes or unmanaged notes, for anyone, however it is asked', async () => {
    seedContext();
    const svc = await open();
    const asks = [
      {},
      { project: 'Yosai Gateway' },
      { topic: 'zebracorn' },
      { topic: 'lanternfish' },
      { topic: 'marmalade' },
      { topic: 'Welcome' },
      { project: 'Draft identity', topic: 'Secret preference' },
    ];
    for (const actor of ['owner', AGENT, 'gateway'] as ActorId[]) {
      for (const ask of asks) {
        const r = await svc.context({ actor, ...ask, budget: 20000 });
        const text = JSON.stringify(r);
        expect(text, `${actor} ${JSON.stringify(ask)}`).not.toContain('Secret preference');
        expect(text).not.toContain('lanternfish');
        expect(text).not.toContain(SECRET_BODY);
        expect(text).not.toContain(UNMANAGED_BODY);
        expect(text).not.toContain('Draft identity');
        expect(text).not.toContain('Draft decision');
        expect(text).not.toContain('Archived decision');
        expect(text).not.toContain('Proposal about');
        expect(r.items.every((i) => i.id !== null && i.type !== null)).toBe(true);
        expect(r.items.some((i) => i.path === 'Welcome.md' || i.path === '04-Memory/secret.md')).toBe(false);
      }
    }
  });

  it('an agent without clearance gets none of the private ones, and a fully uncleared actor gets nothing', async () => {
    seedContext();
    const svc = await open();
    const agent = await svc.context({ actor: AGENT, project: 'Yosai Gateway', topic: 'zebracorn', budget: 20000 });
    const text = JSON.stringify(agent);
    for (const hidden of ['Who I am (private)', 'Private preference', 'Private sqlite', PRIVATE_BODY, 'Hidden private body']) {
      expect(text).not.toContain(hidden);
    }
    expect(agent.items.some((i) => i.path === '03-Knowledge/private.md')).toBe(false);
    const owner = await svc.context({ actor: 'owner', topic: 'zebracorn', budget: 20000 });
    expect(owner.items.some((i) => i.path === '03-Knowledge/private.md')).toBe(true);

    const none: ClearanceProvider = () => [];
    const svc2 = await open({ clearance: none });
    for (const actor of ['owner', AGENT] as ActorId[]) {
      const r = await svc2.context({ actor, project: 'Yosai Gateway', topic: 'sqlite' });
      expect(r).toEqual({ items: [], charsUsed: 0, budget: 6000, truncated: false });
    }
  });

  it('with a project returns the project notes, matching decisions and search hits in priority order', async () => {
    seedContext();
    const svc = await open();
    const r = await svc.context({ actor: AGENT, project: 'Yosai Gateway', topic: 'sqlite', budget: 20000 });
    expect(r.items.map((i) => i.path)).toEqual([
      // 1. approved identity and preference notes (agent: normal only)
      '01-Identity/me-public.md',
      '01-Identity/pref.md',
      // 2. project notes matching title, tags or subject, newest first
      '02-Projects/Yosai Gateway.md',
      '02-Projects/Alpha.md',
      // 3. approved decisions matching the project or topic
      '07-Decisions/Use sqlite.md',
      // 4. search hits for the topic (the decision above is not repeated)
      '03-Knowledge/Search tuning.md',
    ]);
    expect(r.truncated).toBe(false);
    const gateway = r.items.find((i) => i.path === '02-Projects/Yosai Gateway.md')!;
    expect(gateway).toMatchObject({ id: ids.project, type: 'project', title: 'Yosai Gateway', excerpt: 'The gateway project plan.' });
    expect(gateway.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.charsUsed).toBe(r.items.reduce((n, i) => n + codePointLength(i.title) + codePointLength(i.excerpt), 0));
    expect(r.charsUsed).toBeLessThanOrEqual(r.budget);

    const projectOnly = await svc.context({ actor: AGENT, project: 'yosai', budget: 20000 });
    expect(projectOnly.items.map((i) => i.path)).toEqual(expect.arrayContaining(['02-Projects/Yosai Gateway.md', '07-Decisions/Use sqlite.md']));
    expect(projectOnly.items.some((i) => i.path === '02-Projects/Other.md')).toBe(false);

    const topicOnly = await svc.context({ actor: AGENT, topic: 'ranking' });
    expect(topicOnly.items.map((i) => i.path)).toEqual(['01-Identity/me-public.md', '01-Identity/pref.md', '03-Knowledge/Search tuning.md']);

    // Tokens, never patterns: regex and FTS syntax are plain words that match nothing.
    for (const hostile of ['.*', '(', 'a|b', '"', 'NEAR(', '*', '-x', 'a:b', '^', '\\', '%', '_']) {
      const h = await svc.context({ actor: AGENT, project: hostile, topic: hostile });
      expect(h.items.every((i) => ['01-Identity/me-public.md', '01-Identity/pref.md'].includes(i.path)), hostile).toBe(true);
    }
  });

  it('is deterministic: three calls return the same bundle, also after a restart', async () => {
    seedContext();
    for (let i = 0; i < 8; i++) {
      write(`03-Knowledge/tie ${i}.md`, note({ id: nid(100 + i), title: `Tie ${i}`, body: 'sqlite tie breaker text' }));
    }
    const svc = await open();
    const input = { actor: AGENT, project: 'Yosai Gateway', topic: 'sqlite', budget: 20000 } as const;
    const first = await svc.context(input);
    expect(await svc.context(input)).toEqual(first);
    expect(await svc.context(input)).toEqual(first);
    const svc2 = await open();
    expect(await svc2.context(input)).toEqual(first);
    const ties = first.items.filter((i) => i.title.startsWith('Tie ')).map((i) => i.path);
    expect(ties).toEqual([...ties].sort());
  });

  it('sets truncated and stays within the budget; the last item is cut or dropped', async () => {
    const long = 'Everything about this note is described in plain words here. '.repeat(15);
    for (let i = 0; i < 6; i++) {
      write(`01-Identity/long ${i}.md`, note({ id: nid(200 + i), type: 'identity', status: 'approved', sensitivity: 'normal', title: `Long note ${i}`, body: long, updated: `2026-12-0${i + 1}T10:00:00.000Z` }));
    }
    const svc = await open();
    const all = await svc.context({ actor: AGENT, budget: 20000 });
    expect(all.items).toHaveLength(6);
    expect(all.truncated).toBe(false);

    for (const budget of [200, 450, 1000, 1700, 2500]) {
      const r = await svc.context({ actor: AGENT, budget });
      expect(r.budget).toBe(budget);
      expect(r.charsUsed).toBeLessThanOrEqual(budget);
      expect(r.charsUsed).toBe(r.items.reduce((n, i) => n + codePointLength(i.title) + codePointLength(i.excerpt), 0));
      expect(r.truncated, `budget ${budget}`).toBe(true);
      expect(r.items.length).toBeLessThan(6);
      expect(r.items.map((i) => i.path)).toEqual(all.items.slice(0, r.items.length).map((i) => i.path));
    }
    const small = await svc.context({ actor: AGENT, budget: 450 });
    const last = small.items.at(-1)!;
    expect(last.excerpt.endsWith('\u2026')).toBe(true);
    expect(last.excerpt.length).toBeLessThan(long.length);
    expect(codePointLength(last.excerpt)).toBeGreaterThanOrEqual(40);
    // Cut at a word boundary: what is left is a prefix of the body and the next character is a space or a full stop.
    const head = last.excerpt.slice(0, -1);
    expect(long.startsWith(head)).toBe(true);
    expect(long.charAt(head.length)).toMatch(/[\s.]/);
  });

  it('cuts excerpts at word boundaries without splitting surrogate pairs or combining marks', async () => {
    const smile = cp(0x1f600);
    const acute = cp(0x0301);
    const body = `${`caf${'e'}${acute} ${smile}${smile} `.repeat(400)}`;
    write('01-Identity/uni.md', note({ id: nid(300), type: 'identity', status: 'approved', sensitivity: 'normal', title: 'Unicode', body }));
    const svc = await open();
    for (const budget of [200, 333, 401, 777, 1999]) {
      const r = await svc.context({ actor: AGENT, budget });
      const ex = r.items[0]!.excerpt;
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(ex)).toBe(false);
      expect(ex.startsWith(acute)).toBe(false);
      const head = ex.replace(/\u2026$/, '').trim();
      expect(head.split(' ').every((w) => ['cafe' + acute, smile, smile + smile, ''].includes(w)), `budget ${budget}`).toBe(true);
    }
  });

  it('removes control characters and caps the title; adds nothing of its own', async () => {
    const rlo = cp(0x202e);
    write('01-Identity/ctl.md', note({ id: nid(301), type: 'identity', status: 'approved', sensitivity: 'normal', title: `T${cp(7)}${rlo}itle ${'x'.repeat(400)}`, body: `Line one${cp(7)}\r\nLine${rlo} two\r\n\r\n\r\n\r\nLine three` }));
    const svc = await open();
    const [item] = (await svc.context({ actor: AGENT })).items;
    expect(item!.title).toBe(`Title ${'x'.repeat(194)}`);
    expect(item!.excerpt).toBe('Line one\nLine two\n\nLine three');
  });

  it('checks every note fresh on disk: a note made private or secret since the last sync is left out, a changed body is current', async () => {
    seedContext();
    const svc = await open({ syncStaleMs: 600_000 });
    const first = await svc.context({ actor: AGENT });
    expect(titles(first)).toEqual(['Public profile', 'Editor preference']);

    write('01-Identity/me-public.md', note({ id: ids.mePublic, type: 'identity', status: 'approved', sensitivity: 'private', title: 'Public profile', body: 'Now private.' }));
    write('01-Identity/pref.md', note({ id: ids.prefNormal, type: 'preference', status: 'approved', sensitivity: 'normal', title: 'Editor preference', body: 'Use spaces, never tabs.' }));
    const second = await svc.context({ actor: AGENT });
    expect(titles(second)).toEqual(['Editor preference']);
    expect(second.items[0]!.excerpt).toBe('Use spaces, never tabs.');

    write('01-Identity/pref.md', note({ id: ids.prefNormal, type: 'preference', status: 'draft', sensitivity: 'normal', title: 'Editor preference', body: 'Use spaces, never tabs.' }));
    expect((await svc.context({ actor: AGENT })).items).toEqual([]);
    write('01-Identity/pref.md', note({ id: ids.prefNormal, type: 'preference', status: 'approved', sensitivity: 'secret', title: 'Editor preference', body: 'secret now' }));
    expect(JSON.stringify(await svc.context({ actor: 'owner' }))).not.toContain('secret now');
    fs.rmSync(path.join(vault, '01-Identity', 'pref.md'));
    expect((await svc.context({ actor: AGENT })).items).toEqual([]);
  });

  it('leaves out expired notes in every group, judged on the fresh note, with the service clock', async () => {
    write('01-Identity/pref-old.md', note({ id: nid(500), type: 'preference', status: 'approved', sensitivity: 'normal', title: 'Old preference', body: 'expired', expires: '2020-01-01T00:00:00.000Z' }));
    write('01-Identity/pref-new.md', note({ id: nid(501), type: 'preference', status: 'approved', sensitivity: 'normal', title: 'New preference', body: 'still valid', expires: '2099-01-01T00:00:00.000Z' }));
    write('02-Projects/Expiry Project.md', note({ id: nid(502), type: 'project', title: 'Expiry Project', body: 'project text', expires: '2020-01-01T00:00:00.000Z' }));
    write('07-Decisions/old.md', note({ id: nid(503), type: 'decision', status: 'approved', title: 'Expiry old decision', tags: ['expiry'], body: 'old', expires: '2020-01-01T00:00:00.000Z' }));
    write('07-Decisions/new.md', note({ id: nid(504), type: 'decision', status: 'approved', title: 'Expiry new decision', tags: ['expiry'], body: 'new', expires: '2099-01-01T00:00:00.000Z' }));
    write('03-Knowledge/hit-old.md', note({ id: nid(505), title: 'Expiry hit old', body: 'zanzibar', expires: '2020-01-01T00:00:00.000Z' }));
    write('03-Knowledge/hit-new.md', note({ id: nid(506), title: 'Expiry hit new', body: 'zanzibar', expires: '2099-01-01T00:00:00.000Z' }));
    write('03-Knowledge/hit-none.md', note({ id: nid(507), title: 'Expiry hit none', body: 'zanzibar' }));
    write('01-Identity/pref-bad.md', note({ id: nid(508), type: 'preference', status: 'approved', sensitivity: 'normal', title: 'Bad expiry', body: 'invalid date' }).replace(/expires: .*\n/, '').replace('---\n\ninvalid', 'expires: banana\n---\n\ninvalid'));

    const svc = await open();
    const r = await svc.context({ actor: AGENT, project: 'Expiry', topic: 'zanzibar', budget: 20000 });
    expect(titles(r).sort()).toEqual(['Expiry hit new', 'Expiry hit none', 'Expiry new decision', 'New preference'].sort());
    expect(JSON.stringify(r)).not.toContain('Bad expiry'); // an unreadable expires makes the note unmanaged: never offered

    const late = await open({ now: () => new Date('2100-06-01T00:00:00.000Z') });
    expect(titles(await late.context({ actor: AGENT, project: 'Expiry', topic: 'zanzibar', budget: 20000 })).sort()).toEqual(['Expiry hit none']);

    // Fresh check: a note that expired since the last sync is left out.
    const stale = await open({ syncStaleMs: 600_000 });
    expect(titles(await stale.context({ actor: AGENT })).sort()).toEqual(['New preference']);
    write('01-Identity/pref-new.md', note({ id: nid(501), type: 'preference', status: 'approved', sensitivity: 'normal', title: 'New preference', body: 'now expired', expires: '2021-01-01T00:00:00.000Z' }));
    expect((await stale.context({ actor: AGENT })).items).toEqual([]);
  });

  it('orders by the instant of `updated`, not by its text', async () => {
    write('01-Identity/a.md', note({ id: nid(600), type: 'identity', status: 'approved', sensitivity: 'normal', title: 'Offset A', body: 'a', updated: '2026-12-02T23:00:00-05:00' }));
    write('01-Identity/b.md', note({ id: nid(601), type: 'identity', status: 'approved', sensitivity: 'normal', title: 'Zulu B', body: 'b', updated: '2026-12-03T01:00:00Z' }));
    const svc = await open();
    expect(titles(await svc.context({ actor: AGENT }))).toEqual(['Offset A', 'Zulu B']);
  });

  it('rejects an invalid budget, project or topic as INVALID_INPUT', async () => {
    const svc = await open();
    for (const budget of [199, 0, -5, 20001, 100000, 1000.5, Number.NaN, Number.POSITIVE_INFINITY, '6000']) {
      expect((await caught(svc.context({ actor: AGENT, budget } as never))).code, String(budget)).toBe('INVALID_INPUT');
    }
    for (const budget of [200, 20000]) expect((await svc.context({ actor: AGENT, budget })).budget).toBe(budget);
    const bad: unknown[] = [
      { project: '' },
      { project: '   ' },
      { project: 'x'.repeat(201) },
      { topic: 'x'.repeat(201) },
      { topic: 'a\nb' },
      { project: 'a\u0000b' },
      { project: 5 },
      { topic: ['a'] },
      { extra: true },
      { query: 'x' },
    ];
    for (const extra of bad) {
      expect((await caught(svc.context({ actor: AGENT, ...(extra as object) } as never))).code, JSON.stringify(extra)).toBe('INVALID_INPUT');
    }
    expect((await svc.context({ actor: AGENT, project: 'x'.repeat(200), topic: 'y'.repeat(200) })).items).toEqual([]);
  });

  it('audits counts only: never the project or topic text', async () => {
    seedContext();
    const svc = await open();
    await svc.context({ actor: AGENT, project: 'Zanzibar Quartz', topic: 'Marzipan Ledger' });
    expect(auditText()).not.toMatch(/Zanzibar|Marzipan|Quartz|Ledger/i);
    const [e] = opEntries('memory_context');
    expect(e).toMatchObject({ agent: AGENT, result: 'ok' });
    expect(e!.path).toBeUndefined();
    expect(String(e!.detail)).toMatch(/^items=\d+ chars=\d+ truncated=[01]$/);
    await caught(svc.context({ actor: AGENT, project: 'Zanzibar'.repeat(40) } as never));
    expect(auditText()).not.toMatch(/Zanzibar/);
  });

  it('stays within bounded reads and time on a 500-note vault', async () => {
    for (let i = 0; i < 150; i++) {
      write(`01-Identity/pref ${i}.md`, note({ id: nid(1000 + i), type: 'preference', status: 'approved', sensitivity: 'normal', title: `Preference ${i}`, body: `Preference body ${i}.` }));
    }
    for (let i = 0; i < 350; i++) {
      write(`03-Knowledge/k ${i}.md`, note({ id: nid(2000 + i), title: `Knowledge ${i} sqlite`, body: `Knowledge body about sqlite number ${i}.` }));
    }
    let reads = 0;
    const real = createVaultStore({ vaultPath: vault, statePath: state });
    const counting = new Proxy(real, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        if (prop !== 'readNote') return v;
        return (...args: unknown[]): unknown => {
          reads++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const svc = await open({ store: counting });
    await svc.search({ actor: AGENT, query: 'sqlite' }); // builds the index; reading for the index does not use the store
    reads = 0;

    const t0 = Date.now();
    const r = await svc.context({ actor: AGENT, project: 'Knowledge', topic: 'sqlite', budget: 20000 });
    const ms = Date.now() - t0;
    expect(reads).toBeGreaterThan(0);
    expect(reads).toBeLessThanOrEqual(100);
    expect(ms).toBeLessThan(10_000);
    expect(r.items.length).toBeGreaterThan(10);
    expect(r.items.length).toBeLessThanOrEqual(100);
    expect(r.charsUsed).toBeLessThanOrEqual(20000);
    expect(r.truncated).toBe(true); // more notes than the 100 it looks at
  });
});
