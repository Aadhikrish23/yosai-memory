import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_IDS, type ActorId } from '../src/agents.js';
import { OpError } from '../src/ops/errors.js';
import type { ProposeResult } from '../src/ops/propose-ops.js';
import { ConflictError } from '../src/storage/conflict.js';
import { createVaultStore } from '../src/storage/vault-store.js';
import {
  auditEntries,
  auditText,
  caught,
  errorShape,
  exists,
  ID,
  open,
  opEntries,
  read,
  snapshot,
  state,
  useServiceFixture,
  vault,
  write,
} from './helpers/service-fixture.js';

useServiceFixture();

type Proposed = Extract<ProposeResult, { proposed: true }>;
const store = (): ReturnType<typeof createVaultStore> => createVaultStore({ vaultPath: vault, statePath: state });
type Svc = Awaited<ReturnType<typeof open>>;
/** A path without the random suffix the gateway gives files of agent proposals. */
const base = (p: string): string => p.replace(/ \([0-9a-f]{6}\)\.md$/, '.md');

async function propose(s: Svc, title: string, body: string, o: Record<string, unknown> = {}): Promise<Proposed> {
  const r = await s.propose({ actor: 'chatgpt', title, targetType: 'knowledge', body, ...o } as Parameters<Svc['propose']>[0]);
  expect(r.proposed).toBe(true);
  return r as Proposed;
}

/** The audit fields that must be identical for two refusals (everything but the time). */
function lastAudit(op: string): Record<string, unknown> {
  const e = { ...opEntries(op).at(-1)! };
  delete e.ts;
  return e;
}

function seed(n: number, o: { by?: string; sensitivity?: string; updated?: string; status?: string; target?: string } = {}): string {
  const by = o.by ?? 'gemini';
  const rel = `06-Inbox/proposals/Seed ${by} ${n}.md`;
  write(
    rel,
    [
      '---',
      `id: mem-bbbbbbbb-0000-4000-8000-${String(n + (by === 'gemini' ? 0 : 5000)).padStart(12, '0')}`,
      'type: proposal',
      `title: Seed ${by} ${n}`,
      `status: ${o.status ?? 'proposed'}`,
      'tier: auto',
      'created: 2026-12-01T10:00:00.000Z',
      `updated: ${o.updated ?? '2026-12-01T10:00:00.000Z'}`,
      `created_by: ${by}`,
      `updated_by: ${by}`,
      'source: test',
      `sensitivity: ${o.sensitivity ?? 'normal'}`,
      `target_type: ${o.target ?? 'memory'}`,
      '---',
      '',
      `seeded pending body ${n} uniq${n}`,
      '',
    ].join('\n'),
  );
  return rel;
}

describe('approve and reject are owner-only: no oracle, no change', () => {
  const NON_OWNERS: ActorId[] = [...AGENT_IDS, 'gateway'];

  for (const op of ['approve', 'reject'] as const) {
    it(`${op}: every agent and the gateway get the identical POLICY_DENIED and audit line for any ref, and the vault is untouched`, async () => {
      const s = await open({ syncStaleMs: 0 });
      const p = await propose(s, 'Gate target', 'gate target body one');
      write('04-Memory/hidden-priv.md', fs.readFileSync(path.join(vault, '03-Knowledge', 'private.md'), 'utf8'));
      const refs: unknown[] = [p.id, p.path, ID.priv, ID.secret, '03-Knowledge/private.md', 'Welcome.md', 'does/not/exist.md', 'garbage', '', '../../etc/passwd', 'a'.repeat(1000), 42, undefined];
      const before = snapshot();
      const extra = op === 'reject' ? { reason: 'no thanks' } : { acknowledge: true };
      for (const actor of NON_OWNERS) {
        let first: Record<string, unknown> | undefined;
        let firstAudit: Record<string, unknown> | undefined;
        for (const ref of refs) {
          const input = { actor, ref, baseHash: p.hash, ...extra } as never;
          const err = await caught(s[op](input));
          expect(err).toBeInstanceOf(OpError);
          expect(err, `${actor} ${String(ref).slice(0, 20)}`).toMatchObject({ code: 'POLICY_DENIED', message: 'only the owner can approve or reject' });
          const shape = errorShape(err);
          const line = lastAudit(`memory_${op}`);
          first ??= shape;
          firstAudit ??= line;
          expect(shape).toEqual(first);
          expect(line).toEqual(firstAudit);
        }
        expect(firstAudit).toMatchObject({ agent: actor, result: 'denied', detail: 'owner-only' });
        expect(firstAudit).not.toHaveProperty('path');
        expect(firstAudit).not.toHaveProperty('noteId');
        // wrong shapes as well: missing or bogus other fields
        for (const input of [{ actor }, { actor, ref: p.id }, { actor, ref: p.id, baseHash: 'x', junk: 1 }]) {
          expect((await caught(s[op](input as never))).code).toBe('POLICY_DENIED');
        }
      }
      // every actor's error is the same one
      expect(snapshot()).toEqual(before);
      expect(read(p.path)).toContain('status: proposed');
      // an unknown actor is just an invalid input (nobody to audit as)
      expect((await caught(s[op]({ actor: 'mallory', ref: p.id, baseHash: p.hash, reason: 'x' } as never))).code).toBe('INVALID_INPUT');
    }, 60_000);
  }

  it('an agent that passes owner as a lookalike or inherits it from a prototype is not the owner', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, 'Lookalike', 'lookalike body two');
    const inherited = Object.create({ actor: 'owner' }) as Record<string, unknown>;
    Object.assign(inherited, { ref: p.id, baseHash: p.hash });
    for (const input of [{ actor: 'Owner', ref: p.id, baseHash: p.hash }, { actor: 'owner ', ref: p.id, baseHash: p.hash }, inherited]) {
      expect((await caught(s.approve(input as never))).code).toBe('INVALID_INPUT');
    }
    expect(exists(p.path)).toBe(true);
  });
});

describe('reject', () => {
  it('marks the proposal rejected with the reason and moves it to 09-Archive/Rejected; it disappears from search and context', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, 'Turn me down', 'rejectable body about pelicans', { targetType: 'preference' });
    const r = await s.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason: 'Not a lasting preference, only a mood' });
    expect(base(r.path)).toBe('09-Archive/Rejected/Turn me down.md');
    expect(r.path).toMatch(/ \([0-9a-f]{6}\)\.md$/);
    expect(r.noteId).toBe(p.id);
    expect(r.backupPath).toBeUndefined();
    expect(exists(p.path)).toBe(false);
    const note = await store().readNote(r.path);
    expect(note.hash).toBe(r.hashAfter);
    expect(note.meta).toMatchObject({
      id: p.id,
      type: 'proposal',
      status: 'rejected',
      rejected_reason: 'Not a lasting preference, only a mood',
      rejected_by: 'owner',
      updated_by: 'owner',
      target_type: 'preference',
    });
    expect((await s.search({ actor: 'owner', query: 'pelicans' })).hits).toEqual([]);
    expect((await s.search({ actor: 'owner', query: 'pelicans', filters: { statuses: ['rejected'] } })).hits.map((h) => h.id)).toEqual([p.id]);
    expect((await s.context({ actor: 'owner', topic: 'pelicans' })).items).toEqual([]);
    expect((await s.pending({ actor: 'owner' })).proposals).toEqual([]);
    expect(opEntries('memory_reject').at(-1)).toMatchObject({ agent: 'owner', result: 'ok', path: r.path, noteId: p.id });
    expect(auditText()).not.toContain('pelicans');
    expect(auditText()).not.toContain('only a mood');
  });

  it('counts (2) on a name collision (owner proposal) and refuses a stale hash, a non-proposal and a bad reason, changing nothing', async () => {
    const s = await open({ syncStaleMs: 0 });
    write('09-Archive/Rejected/Same.md', 'older');
    const a = await propose(s, 'Same', 'same body one tango', { actor: 'owner' });
    expect((await s.reject({ actor: 'owner', ref: a.id, baseHash: a.hash, reason: 'r' })).path).toBe('09-Archive/Rejected/Same (2).md');

    const p = await propose(s, 'Other', 'other body two uniform');
    const before = snapshot();
    for (const reason of ['bad sensitivity word', 'back\\slash', 'two\nlines', '', '   ', 'x'.repeat(501), 'line sep']) {
      expect((await caught(s.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason }))).code, JSON.stringify(reason)).toBe('INVALID_INPUT');
    }
    expect(await caught(s.reject({ actor: 'owner', ref: p.id, baseHash: '0'.repeat(64), reason: 'ok' }))).toBeInstanceOf(ConflictError);
    expect((await caught(s.reject({ actor: 'owner', ref: ID.priv, baseHash: (await store().readNote('03-Knowledge/private.md')).hash, reason: 'ok' }))).code).toBe('INVALID_INPUT');
    expect((await caught(s.reject({ actor: 'owner', ref: 'missing.md', baseHash: p.hash, reason: 'ok' }))).code).toBe('NOT_FOUND');
    expect(snapshot()).toEqual(before);
    const ok = await s.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason: 'x'.repeat(500) });
    expect(base(ok.path)).toBe('09-Archive/Rejected/Other.md');
    // a second reject (or an approve) of a rejected note is refused
    expect((await caught(s.reject({ actor: 'owner', ref: p.id, baseHash: ok.hashAfter, reason: 'again' }))).code).toBe('INVALID_INPUT');
    expect((await caught(s.approve({ actor: 'owner', ref: p.id, baseHash: ok.hashAfter }))).code).toBe('INVALID_INPUT');
  });

  it('a proposal made private by its author on disk is still rejectable by the owner (an identity proposal)', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, 'Private wish', 'private wish body', { targetType: 'identity' });
    expect((await s.search({ actor: 'chatgpt', query: 'wish' })).hits).toEqual([]);
    const r = await s.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason: 'no' });
    expect(base(r.path)).toBe('09-Archive/Rejected/Private wish.md');
  });
});

describe('pending', () => {
  it('lists visible pending proposals newest first with hash and target type; approving or rejecting removes them', async () => {
    let t = Date.parse('2026-12-06T10:00:00.000Z');
    const s = await open({ syncStaleMs: 0, now: () => new Date((t += 60_000)) });
    const a = await propose(s, 'First', 'first body victor', { targetType: 'memory' });
    const b = await s.propose({ actor: 'gemini', title: 'Second', targetType: 'decision', body: 'second body whiskey' });
    const c = await propose(s, 'Third', 'third body xray', { targetType: 'project' });
    const list = (await s.pending({ actor: 'owner' })).proposals;
    expect(list.map((x) => x.title)).toEqual(['Third', 'Second', 'First']);
    expect(list[0]).toMatchObject({ id: c.id, path: c.path, targetType: 'project', createdBy: 'chatgpt', hash: c.hash, supersedes: null });
    expect(list[1]).toMatchObject({ id: (b as Proposed).id, targetType: 'decision', createdBy: 'gemini' });
    expect(list[2]!.updated).toMatch(/^2026-12-06T10:0\d:00/);
    expect((await s.pending({ actor: 'chatgpt' })).proposals.map((x) => x.title)).toEqual(['Third', 'Second', 'First']);
    expect(JSON.stringify(list)).not.toContain(vault);
    await s.reject({ actor: 'owner', ref: a.id, baseHash: a.hash, reason: 'no' });
    expect((await s.pending({ actor: 'owner', limit: 1 })).proposals.map((x) => x.title)).toEqual(['Third']);
    expect(opEntries('memory_pending').at(-1)).toMatchObject({ result: 'ok', detail: 'count=1' });
    expect(opEntries('memory_pending').at(-1)).not.toHaveProperty('path');
  });

  it('only proposals in status proposed count; the default is 20, the maximum 50, anything else is INVALID_INPUT', async () => {
    const s = await open({ syncStaleMs: 0 });
    for (let i = 1; i <= 30; i++) seed(i, { updated: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z` });
    seed(31, { status: 'rejected' });
    seed(32, { status: 'approved' });
    write('03-Knowledge/draft-proposal.md', fs.readFileSync(path.join(vault, '06-Inbox/proposals/Seed gemini 31.md'), 'utf8').replace('mem-bbbbbbbb-0000-4000-8000-000000000031', 'mem-bbbbbbbb-0000-4000-8000-000000000099').replace('status: rejected', 'status: draft'));
    const def = (await s.pending({ actor: 'owner' })).proposals;
    expect(def).toHaveLength(20);
    expect(def[0]!.title).toBe('Seed gemini 30');
    expect(def.map((x) => x.title)).toEqual(Array.from({ length: 20 }, (_, i) => `Seed gemini ${30 - i}`));
    expect((await s.pending({ actor: 'owner', limit: 50 })).proposals).toHaveLength(30);
    expect((await s.pending({ actor: 'owner', limit: 7 })).proposals).toHaveLength(7);
    for (const limit of [0, 51, -1, 1.5, '5', null]) {
      expect((await caught(s.pending({ actor: 'owner', limit } as never))).code, String(limit)).toBe('INVALID_INPUT');
    }
    expect((await caught(s.pending({ actor: 'owner', extra: 1 } as never))).code).toBe('INVALID_INPUT');
  });

  it('private proposals are shown to the owner only; hidden notes change nothing an agent sees (byte-equal with and without them)', async () => {
    const s = await open({ syncStaleMs: 0 });
    for (let i = 1; i <= 3; i++) seed(i);
    const owner0 = await s.pending({ actor: 'owner' });
    const agent0 = await s.pending({ actor: 'claude-code' });
    for (let i = 100; i < 130; i++) seed(i, { sensitivity: i % 3 === 0 ? 'secret' : 'private', updated: '2026-12-05T10:00:00.000Z' });
    write('06-Inbox/proposals/unmanaged.md', 'owner handwritten, proposal-ish');
    const agent1 = await s.pending({ actor: 'claude-code' });
    expect(JSON.stringify(agent1)).toBe(JSON.stringify(agent0));
    expect(agent1.proposals).toHaveLength(3);
    const owner1 = (await s.pending({ actor: 'owner', limit: 50 })).proposals;
    expect(owner1.length).toBe(3 + 20); // 20 private (not the 10 secret ones); the owner list sees them
    expect(owner0.proposals).toHaveLength(3);
    expect(JSON.stringify(agent1)).not.toMatch(/Seed gemini 1\d\d/);
  }, 60_000);

  it('a row whose file changed on disk since indexing (made private, or no longer a proposal) is dropped', async () => {
    const s = await open({ syncStaleMs: 60_000 });
    const rel = seed(1);
    seed(2);
    await s.search({ actor: 'owner', query: 'seeded' }); // syncs once
    expect((await s.pending({ actor: 'chatgpt' })).proposals).toHaveLength(2);
    fs.writeFileSync(path.join(vault, rel), read(rel).replace('sensitivity: normal', 'sensitivity: private'));
    const list = (await s.pending({ actor: 'chatgpt' })).proposals;
    expect(list.map((x) => x.title)).toEqual(['Seed gemini 2']);
  });

  it('audit lines carry no titles, bodies or paths', async () => {
    const s = await open({ syncStaleMs: 0 });
    await propose(s, 'Zanzibar title', 'zanzibar body text');
    await s.pending({ actor: 'owner' });
    const lines = auditEntries().filter((e) => e.operation === 'memory_pending');
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toMatch(/zanzibar|proposals/i);
  });
});
