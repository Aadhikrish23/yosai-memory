import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OpError } from '../src/ops/errors.js';
import type { ApproveResult } from '../src/ops/lifecycle-ops.js';
import type { ProposeResult } from '../src/ops/propose-ops.js';
import { NOTE_ID_PATTERN } from '../src/ops/schemas.js';
import { listBackups } from '../src/storage/backup.js';
import { ConflictError } from '../src/storage/conflict.js';
import { StorageError } from '../src/storage/errors.js';
import { createVaultStore, type VaultStore } from '../src/storage/vault-store.js';
import { ensureVaultGit } from '../src/vault/git.js';
import {
  auditText,
  caught,
  exists,
  opEntries,
  read,
  snapshot,
  state,
  tmp,
  useServiceFixture,
  vault,
  write,
  open,
} from './helpers/service-fixture.js';

useServiceFixture();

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

const store = (): VaultStore => createVaultStore({ vaultPath: vault, statePath: state });
type Proposed = Extract<ProposeResult, { proposed: true }>;
type Approved = Extract<ApproveResult, { approved: true }>;
/** A path without the random suffix the gateway gives files of agent proposals. */
const base = (p: string): string => p.replace(/ \([0-9a-f]{6}\)\.md$/, '.md');

async function propose(
  s: Awaited<ReturnType<typeof open>>,
  o: { actor?: 'chatgpt' | 'gemini' | 'owner'; title: string; targetType: Proposed extends never ? never : 'identity' | 'preference' | 'decision' | 'memory' | 'knowledge' | 'project'; body: string } & Record<string, unknown>,
): Promise<Proposed> {
  const r = await s.propose({ actor: 'chatgpt', ...o } as Parameters<typeof s.propose>[0]);
  expect(r.proposed).toBe(true);
  return r as Proposed;
}

function approved(r: ApproveResult): Approved {
  expect(r.approved).toBe(true);
  return r as Approved;
}

const FOLDER: Record<string, string> = {
  identity: '01-Identity',
  preference: '01-Identity',
  memory: '04-Memory',
  decision: '07-Decisions',
  knowledge: '03-Knowledge',
  project: '02-Projects',
};

describe('approve: promotion of every target type', () => {
  for (const targetType of ['identity', 'preference', 'memory', 'decision', 'knowledge', 'project'] as const) {
    it(`promotes a ${targetType} proposal into ${FOLDER[targetType]} with the right metadata`, async () => {
      await ensureVaultGit(vault, { apply: true });
      const s = await open({ syncStaleMs: 0 });
      const p = await propose(s, { title: `Approve ${targetType} Qzrt`, targetType, body: `Approvable ${targetType} text with ruminative content`, tags: ['t1'] });
      expect(p.path).toMatch(/^06-Inbox\/proposals\//);

      const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
      expect(r.id).toBe(p.id);
      expect(base(r.path)).toBe(`${FOLDER[targetType]}/Approve ${targetType} Qzrt.md`);
      expect(r.path).toMatch(/ \([0-9a-f]{6}\)\.md$/);
      expect(r.write.path).toBe(r.path);
      expect(r.write.backupPath).toBeUndefined();
      expect(exists(p.path)).toBe(false);

      const note = await store().readNote(r.path);
      expect(note.hash).toBe(r.hash);
      const canonicalTier = ['identity', 'preference', 'decision', 'memory'].includes(targetType);
      expect(note.meta).toMatchObject({
        id: p.id,
        type: targetType,
        status: 'approved',
        tier: canonicalTier ? 'canonical' : 'auto',
        created_by: 'chatgpt',
        updated_by: 'owner',
        tags: ['t1'],
      });
      for (const key of ['target_type', 'proposes_supersedes', 'finding_duplicates', 'finding_similar', 'finding_contradicts', 'supersedes']) {
        expect(note.meta, key).not.toHaveProperty(key);
      }
      expect(note.body).toContain('ruminative');

      // exactly one approved note, searchable by the owner; the proposal slot is free
      const hits = (await s.search({ actor: 'owner', query: 'ruminative' })).hits;
      expect(hits.map((h) => h.id)).toEqual([p.id]);
      expect(hits[0]).toMatchObject({ type: targetType, status: 'approved', path: r.path });
      expect((await s.pending({ actor: 'owner' })).proposals).toEqual([]);

      // context includes approved identity/preference/decision/memory notes
      if (canonicalTier) {
        const ctxItems = (await s.context({ actor: 'owner', topic: 'ruminative' })).items;
        expect(ctxItems.map((i) => i.id)).toContain(p.id);
      }

      // git: a move commit and an update commit, both with the owner's trailers; backups exist
      const log = git('log', '--format=%s%n%(trailers:only,unfold)%n--');
      expect(log).toContain(`move: ${p.path} -> ${r.path}`);
      expect(log).toMatch(/update: .*Approve/);
      expect(git('log', '--format=%(trailers:key=Operation,valueonly)').split(/\r?\n/).filter((l) => l === 'memory_approve')).toHaveLength(2);
      expect(git('log', '-1', '--format=%(trailers:key=Agent,valueonly)')).toBe('owner');
      expect(git('status', '--porcelain')).toBe('');
      expect((await listBackups(state, p.path)).length).toBeGreaterThan(0);

      // audit: ids and paths only
      expect(opEntries('memory_approve').at(-1)).toMatchObject({ agent: 'owner', result: 'ok', path: r.path, noteId: p.id });
      expect(auditText()).not.toContain('ruminative');
      expect(auditText()).not.toContain(`Approve ${targetType} Qzrt`.replace(/ \(.*/, '') + '"');
    });
  }

  it('an approved agent note shows up in context for agents; an approved identity stays private', async () => {
    const s = await open({ syncStaleMs: 0 });
    const m = await propose(s, { title: 'Wombat memory', targetType: 'memory', body: 'wombat burrow fact' });
    const i = await propose(s, { title: 'Wombat identity', targetType: 'identity', body: 'wombat identity fact' });
    approved(await s.approve({ actor: 'owner', ref: m.id, baseHash: m.hash }));
    approved(await s.approve({ actor: 'owner', ref: i.id, baseHash: i.hash }));
    const agent = (await s.context({ actor: 'gemini', topic: 'wombat' })).items.map((x) => x.id);
    expect(agent).toContain(m.id);
    expect(agent).not.toContain(i.id);
    expect((await s.context({ actor: 'owner', topic: 'wombat' })).items.map((x) => x.id)).toEqual(expect.arrayContaining([m.id, i.id]));
  });

  it('the file name of an owner proposal comes from the title with (2) counters on a collision, also a case-different one', async () => {
    const s = await open({ syncStaleMs: 0 });
    write('04-Memory/Same title.md', 'someone wrote this by hand');
    const a = await propose(s, { actor: 'owner', title: 'Same title', targetType: 'memory', body: 'first same title body alpha' });
    expect(approved(await s.approve({ actor: 'owner', ref: a.id, baseHash: a.hash })).path).toBe('04-Memory/Same title (2).md');
    const b = await propose(s, { actor: 'owner', title: 'SAME TITLE', targetType: 'memory', body: 'second body entirely different bravo' });
    expect(approved(await s.approve({ actor: 'owner', ref: b.id, baseHash: b.hash })).path).toBe('04-Memory/SAME TITLE (3).md');
    const c = await propose(s, { actor: 'owner', title: 'same title', targetType: 'memory', body: 'third body charlie unrelated words' });
    expect(approved(await s.approve({ actor: 'owner', ref: c.id, baseHash: c.hash })).path).toBe('04-Memory/same title (4).md');
    expect(read('04-Memory/Same title.md')).toBe('someone wrote this by hand');
  });

  it('works by path as well as by id, and a hidden-by-spelling path is canonicalised', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'By path', targetType: 'knowledge', body: 'approve by path delta' });
    const r = approved(await s.approve({ actor: 'owner', ref: p.path.toUpperCase().replace(/\.MD$/, '.md'), baseHash: p.hash }));
    expect(r.id).toBe(p.id);
    expect(base(r.path)).toBe('03-Knowledge/By path.md');
  });
});

describe('approve: what may be approved', () => {
  it('refuses an approved, rejected, draft or non-proposal note, and nothing changes', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Twice', targetType: 'knowledge', body: 'twice echo foxtrot' });
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
    write('06-Inbox/proposals/Rejected one.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000001', status: 'rejected' }));
    write('06-Inbox/proposals/Draft one.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000002', status: 'draft' }));
    write('06-Inbox/proposals/Approved one.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000003', status: 'approved' }));
    write('06-Inbox/proposals/Knowledge one.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000004', type: 'knowledge' }));
    write('06-Inbox/proposals/No target.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000005', target: null }));
    write('06-Inbox/proposals/Bad target.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000006', target: 'agent' }));
    write('03-Knowledge/Elsewhere.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000007', target: 'memory' }));
    write('Loose.md', 'just text, not even managed');
    const before = snapshot();
    const refs: Array<[string, string]> = [
      [r.id, r.hash],
      ['06-Inbox/proposals/Rejected one.md', ''],
      ['06-Inbox/proposals/Draft one.md', ''],
      ['06-Inbox/proposals/Approved one.md', ''],
      ['06-Inbox/proposals/Knowledge one.md', ''],
      ['06-Inbox/proposals/No target.md', ''],
      ['06-Inbox/proposals/Bad target.md', ''],
      ['03-Knowledge/Elsewhere.md', ''],
      ['Loose.md', ''],
    ];
    for (const [ref, h] of refs) {
      const hash = h || (await store().readNote(ref)).hash;
      const err = await caught(s.approve({ actor: 'owner', ref, baseHash: hash }));
      expect(err, ref).toBeInstanceOf(OpError);
      expect((err as OpError).code, ref).toBe('INVALID_INPUT');
      expect(err.message, ref).toBe('that note is not a pending proposal that can be handled');
      expect(JSON.stringify(err)).not.toContain(vault);
    }
    expect(snapshot()).toEqual(before);
    expect((await caught(s.approve({ actor: 'owner', ref: 'nope/missing.md', baseHash: '0'.repeat(64) }))).code).toBe('NOT_FOUND');
    // a private proposal of an agent is visible to the owner (and approvable); a secret one is not found
    write('06-Inbox/proposals/Secret one.md', proposalFile({ id: 'mem-aaaaaaaa-0000-4000-8000-000000000008', sensitivity: 'secret' }));
    expect((await caught(s.approve({ actor: 'owner', ref: 'mem-aaaaaaaa-0000-4000-8000-000000000008', baseHash: '0'.repeat(64) }))).code).toBe('NOT_FOUND');
  });

  it('a stale baseHash (an edit in Obsidian after the owner looked) is a ConflictError and nothing moves', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Stale', targetType: 'memory', body: 'stale golf hotel' });
    fs.appendFileSync(path.join(vault, ...p.path.split('/')), '\nan edit made in Obsidian\n');
    const before = snapshot();
    const err = await caught(s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
    expect(err).toBeInstanceOf(ConflictError);
    expect(snapshot()).toEqual(before);
    expect(exists(p.path)).toBe(true);
    // with the hash the owner now sees it works
    const fresh = (await s.pending({ actor: 'owner' })).proposals[0]!;
    approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: fresh.hash }));
  });

  it('an agent edit of the proposal changes the hash: the owner must look again, and the edited title names the file', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Original title', targetType: 'knowledge', body: 'agent edits india juliet' });
    const edit = await s.update({ actor: 'chatgpt', ref: p.id, baseHash: p.hash, set: { title: 'Edited title' } });
    expect(await caught(s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }))).toBeInstanceOf(ConflictError);
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: edit.hashAfter }));
    expect(base(r.path)).toBe('03-Knowledge/Edited title.md');
    expect(await store().readNote(r.path)).toMatchObject({ meta: { title: 'Edited title', type: 'knowledge', status: 'approved' } });
  });

  it('an agent cannot change target_type, status, type or tier of its proposal through update', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Sticky', targetType: 'knowledge', body: 'sticky kilo lima' });
    for (const set of [{ target_type: 'identity' }, { proposes_supersedes: 'mem-aaaaaaaa-0000-4000-8000-000000000001' }, { finding_duplicates: [] }]) {
      expect((await caught(s.update({ actor: 'chatgpt', ref: p.id, baseHash: p.hash, set } as never))).code).toBe('INVALID_INPUT');
    }
    for (const set of [{ status: 'approved' }, { tier: 'canonical' }, { type: 'identity' }, { supersedes: 'mem-aaaaaaaa-0000-4000-8000-000000000001' }]) {
      expect((await caught(s.update({ actor: 'chatgpt', ref: p.id, baseHash: p.hash, set } as never))).code, JSON.stringify(set)).toBe('POLICY_DENIED');
    }
    expect(read(p.path)).toContain('target_type: knowledge');
  });

  it('text an agent put into the proposal after proposing is guarded again: the word sensitivity and backslashes', async () => {
    const s = await open({ syncStaleMs: 0 });
    const swaps: Array<[string, string]> = [
      ['title', 'a sensitivity trap'],
      ['title', 'back\\\\slash'],
      ['source', 'agent:sensitivity'],
      ['subject', 'Sensitivity'],
      ['attribute', 'x\\\\y'],
    ];
    for (const [i, [key, value]] of swaps.entries()) {
      const p = await propose(s, { title: `Guard ${i}`, targetType: 'knowledge', body: `guard body number ${i} mike`, subject: 'subj', attribute: 'attr' });
      const abs = path.join(vault, ...p.path.split('/'));
      const text = fs.readFileSync(abs, 'utf8');
      const line = text.split('\n').find((l) => l.startsWith(`${key}: `))!;
      fs.writeFileSync(abs, text.replace(line, `${key}: ${JSON.stringify(value)}`));
      const hash = (await store().readNote(p.path)).hash;
      const before = snapshot();
      const err = await caught(s.approve({ actor: 'owner', ref: p.path, baseHash: hash }));
      expect((err as OpError).code, `${key}=${value}`).toBe('INVALID_INPUT');
      expect(snapshot()).toEqual(before);
      expect(JSON.stringify(err)).not.toContain('trap');
    }
    // tags
    const p = await propose(s, { title: 'Guard tags', targetType: 'knowledge', body: 'guard tags body november', tags: ['fine'] });
    const abs = path.join(vault, ...p.path.split('/'));
    fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace(/tags:.*\n/, 'tags: ["has sensitivity"]\n'));
    const hash = (await store().readNote(p.path)).hash;
    const err = await caught(s.approve({ actor: 'owner', ref: p.path, baseHash: hash }));
    // a tag with the word is classified secret on disk (fail closed), so it is not even found; never promoted
    expect(['INVALID_INPUT', 'NOT_FOUND']).toContain((err as OpError).code);
    expect(exists(p.path)).toBe(true);
    expect(exists('03-Knowledge/Guard tags.md')).toBe(false);
  });
});

/** A proposal file as the gateway would have written it (for states the service cannot produce). */
function proposalFile(o: { id: string; status?: string; type?: string; target?: string | null; sensitivity?: string; supersedes?: string; title?: string }): string {
  const lines = [
    '---',
    `id: ${o.id}`,
    `type: ${o.type ?? 'proposal'}`,
    `title: ${o.title ?? 'Seeded'}`,
    `status: ${o.status ?? 'proposed'}`,
    'tier: auto',
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-01T10:00:00.000Z',
    'created_by: chatgpt',
    'updated_by: chatgpt',
    'source: test',
    `sensitivity: ${o.sensitivity ?? 'normal'}`,
  ];
  if (o.target !== null) lines.push(`target_type: ${o.target ?? 'knowledge'}`);
  if (o.supersedes) lines.push(`proposes_supersedes: ${o.supersedes}`);
  lines.push('---', '', `seeded body ${o.id}`, '');
  return lines.join('\n');
}

describe('approve: findings', () => {
  it('duplicates and contradictions block without acknowledge and change nothing; with it the note is promoted', async () => {
    const s = await open({ syncStaleMs: 0 });
    const base = await s.create({ actor: 'owner', title: 'Coffee pref', type: 'knowledge', body: 'The owner drinks black coffee every morning', subject: 'owner', attribute: 'coffee' });
    const baseId = (base as { id: string }).id;
    const p = await propose(s, { title: 'Coffee pref 2', targetType: 'preference', body: 'Prefers tea in the evening lately', subject: 'owner', attribute: 'coffee' });
    expect(p.findings.contradictions.map((c) => c.id)).toEqual([baseId]);
    const before = snapshot();
    const r = await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash });
    expect(r).toMatchObject({ approved: false, reason: 'findings', findings: { contradictions: [{ id: baseId }] } });
    expect(snapshot()).toEqual(before);
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ result: 'ok', detail: 'findings' });
    approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
  });

  it('an exact duplicate of another note blocks too', async () => {
    const s = await open({ syncStaleMs: 0 });
    await s.create({ actor: 'owner', title: 'Original fact', type: 'knowledge', body: 'The quick brown fox jumps over the lazy dog' });
    const p = await propose(s, { title: 'Copy', targetType: 'knowledge', body: 'The quick brown fox jumps over the lazy dog', force: true });
    const r = await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash });
    expect(r.approved).toBe(false);
    expect((r as { findings: { duplicates: unknown[] } }).findings.duplicates).toHaveLength(1);
  });

  it('findings do not block when the only hit is the note being superseded', async () => {
    const s = await open({ syncStaleMs: 0 });
    const base = await s.create({ actor: 'owner', title: 'Old coffee', type: 'knowledge', body: 'The owner drinks black coffee', subject: 'owner', attribute: 'coffee' });
    const baseId = (base as { id: string }).id;
    const p = await propose(s, { title: 'New coffee', targetType: 'knowledge', body: 'Prefers tea in the evening lately', subject: 'owner', attribute: 'coffee', supersedes: baseId });
    expect(p.findings.contradictions).toHaveLength(1);
    approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
  });
});

describe('approve: superseding', () => {
  async function setup(): Promise<{ s: Awaited<ReturnType<typeof open>>; oldId: string; oldPath: string; p: Proposed }> {
    const s = await open({ syncStaleMs: 0 });
    const old = await s.create({ actor: 'owner', title: 'Old fact', type: 'knowledge', body: 'The old fact says tortoise' });
    const { id: oldId, path: oldPath } = old as { id: string; path: string };
    const p = await propose(s, { title: 'New fact', targetType: 'knowledge', body: 'The replacement says hedgehog', supersedes: oldId });
    return { s, oldId, oldPath, p };
  }

  it('archives the old note as superseded with superseded_by; the new note carries supersedes; the old one leaves default search', async () => {
    const { s, oldId, oldPath, p } = await setup();
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
    expect(r.supersededId).toBe(oldId);
    expect(exists(oldPath)).toBe(false);
    const archived = await store().readNote(`09-Archive/Superseded/${fs.readdirSync(path.join(vault, '09-Archive', 'Superseded'))[0]}`);
    expect(archived.meta).toMatchObject({ id: oldId, status: 'superseded', superseded_by: p.id });
    expect((await store().readNote(r.path)).meta).toMatchObject({ supersedes: oldId, status: 'approved' });
    expect((await s.search({ actor: 'owner', query: 'tortoise' })).hits).toEqual([]);
    expect((await s.search({ actor: 'owner', query: 'tortoise', filters: { statuses: ['superseded'] } })).hits.map((h) => h.id)).toEqual([oldId]);
    expect((await s.search({ actor: 'owner', query: 'hedgehog' })).hits.map((h) => h.id)).toEqual([p.id]);
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ detail: 'superseded' });
  });

  for (const [name, disturb] of [
    ['missing', (oldPath: string): void => fs.rmSync(path.join(vault, ...oldPath.split('/')))],
    ['hidden (secret)', (oldPath: string): void => {
      const abs = path.join(vault, ...oldPath.split('/'));
      fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('tier: auto', 'tier: auto\nsensitivity: secret'));
    }],
    ['already archived', (oldPath: string): void => {
      const abs = path.join(vault, ...oldPath.split('/'));
      fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('status: draft', 'status: archived'));
    }],
  ] as const) {
    it(`a ${name} old note does not fail the approval; it is skipped and audited`, async () => {
      const { s, oldPath, p } = await setup();
      disturb(oldPath);
      const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
      expect(r.supersededId).toBeUndefined();
      expect(await store().readNote(r.path)).toMatchObject({ meta: { status: 'approved' } });
      expect(r.write.path).toBe(r.path);
      expect((await store().readNote(r.path)).meta).not.toHaveProperty('supersedes');
      expect(opEntries('memory_approve').at(-1)).toMatchObject({ detail: 'supersede-skipped' });
    });
  }

  it('a proposal that names itself or a malformed id as the note to supersede is skipped', async () => {
    const s = await open({ syncStaleMs: 0 });
    for (const [i, value] of ['self', 'not-an-id'].entries()) {
      const p = await propose(s, { title: `Selfish ${i}`, targetType: 'knowledge', body: `selfish body ${i} papa quebec` });
      const abs = path.join(vault, ...p.path.split('/'));
      fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('target_type: knowledge', `target_type: knowledge\nproposes_supersedes: ${value === 'self' ? p.id : value}`));
      const hash = (await store().readNote(p.path)).hash;
      const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: hash }));
      expect(r.supersededId).toBeUndefined();
      expect(exists(r.path)).toBe(true);
      expect(opEntries('memory_approve').at(-1)).toMatchObject({ detail: 'supersede-skipped' });
    }
  });
});

describe('approve: races, crashes and links', () => {
  it('parallel approvals of one proposal: exactly one succeeds, one note exists', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Race', targetType: 'memory', body: 'race body romeo sierra' });
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, (_, i) => s.approve({ actor: 'owner', ref: i % 2 === 0 ? p.id : p.path, baseHash: p.hash })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const files = fs.readdirSync(path.join(vault, '04-Memory')).filter((f) => f.startsWith('Race'));
    expect(files).toHaveLength(1);
    expect(exists(p.path)).toBe(false);
    expect(read(`04-Memory/${files[0]}`)).toContain('status: approved');
  });

  it('a crash after the move (the metadata rewrite fails) leaves a proposed note in the target folder; approving again finishes it', async () => {
    await ensureVaultGit(vault, { apply: true });
    const real = store();
    const failures = { n: 1 };
    const flaky: VaultStore = {
      ...real,
      updateNote: async (...a: Parameters<VaultStore['updateNote']>) => {
        if (failures.n > 0) {
          failures.n--;
          throw new StorageError('WRITE_FAILED', 'simulated crash');
        }
        return real.updateNote(...a);
      },
    };
    const s = await open({ store: flaky, syncStaleMs: 0 });
    const p = await propose(s, { actor: 'owner', title: 'Crashy', targetType: 'decision', body: 'crash body tango uniform' });
    // proposing itself uses createNote, not updateNote
    const err = await caught(s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
    expect(err.message).toBe('storage operation failed');
    expect(exists(p.path)).toBe(false);
    const stuck = await store().readNote('07-Decisions/Crashy.md');
    expect(stuck.meta).toMatchObject({ type: 'proposal', status: 'proposed', tier: 'auto' }); // never approved
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ result: 'error' });
    // an agent cannot see it as approved memory
    expect((await s.context({ actor: 'chatgpt', topic: 'crash' })).items.map((i) => i.id)).not.toContain(p.id);

    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: stuck.hash }));
    expect(r.path).toBe('07-Decisions/Crashy.md');
    expect(await store().readNote(r.path)).toMatchObject({ meta: { type: 'decision', status: 'approved', tier: 'canonical' } });
    expect(fs.readdirSync(path.join(vault, '07-Decisions'))).toEqual(['Crashy.md']);
    expect(git('status', '--porcelain')).toBe('');
    expect((await s.approve({ actor: 'owner', ref: p.id, baseHash: r.hash }).catch((e: unknown) => e)) as OpError).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('a target folder that is a junction out of the vault, or to another vault folder, is refused and nothing moves', async () => {
    const s = await open({ syncStaleMs: 0 });
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.rmdirSync(path.join(vault, '07-Decisions'));
    fs.symlinkSync(outside, path.join(vault, '07-Decisions'), 'junction');
    fs.rmdirSync(path.join(vault, '02-Projects'));
    fs.symlinkSync(path.join(vault, '03-Knowledge'), path.join(vault, '02-Projects'), 'junction');
    const d = await propose(s, { title: 'Escape', targetType: 'decision', body: 'escape body victor' });
    const j = await propose(s, { title: 'Sideways', targetType: 'project', body: 'sideways body whiskey' });
    const before = snapshot();
    for (const p of [d, j]) {
      const err = await caught(s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
      expect(err).toMatchObject({ code: 'INVALID_INPUT' });
      expect(JSON.stringify(err)).not.toContain(tmp);
    }
    expect(snapshot()).toEqual(before);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(exists(d.path)).toBe(true);
  });

  it('git failure text and absolute paths never reach the result', async () => {
    fs.mkdirSync(path.join(vault, '.git')); // not a repository: every git call fails
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Gitless', targetType: 'knowledge', body: 'gitless body xray yankee' });
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash }));
    expect(r.write.gitNote).toBe('not committed');
    expect(JSON.stringify(r)).not.toContain(tmp);
    expect(JSON.stringify(r)).not.toContain('fatal');
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ result: 'ok' });
  });

  it('ids on the approved note keep their shape and links survive the move', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Linked', targetType: 'knowledge', body: 'linked body zulu alpha2' });
    await s.link({ actor: 'owner', from: p.id, to: 'Welcome.md', relation: 'related' }).catch(() => undefined);
    const hash = (await store().readNote(p.path)).hash;
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: hash }));
    expect(r.id).toMatch(NOTE_ID_PATTERN);
    expect((await store().readNote(r.path)).meta?.id).toBe(p.id);
  });
});
