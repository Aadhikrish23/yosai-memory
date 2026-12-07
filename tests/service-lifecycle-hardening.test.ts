import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ApproveResult } from '../src/ops/lifecycle-ops.js';
import type { ProposeResult } from '../src/ops/propose-ops.js';
import { createVaultStore } from '../src/storage/vault-store.js';
import { caught, exists, ID, managed, open, opEntries, snapshot, state, useServiceFixture, vault, write } from './helpers/service-fixture.js';

useServiceFixture();

type Svc = Awaited<ReturnType<typeof open>>;
type Proposed = Extract<ProposeResult, { proposed: true }>;
type Approved = Extract<ApproveResult, { approved: true }>;
const store = (): ReturnType<typeof createVaultStore> => createVaultStore({ vaultPath: vault, statePath: state });

async function propose(s: Svc, o: Record<string, unknown>): Promise<Proposed> {
  const r = await s.propose({ actor: 'chatgpt', targetType: 'knowledge', ...o } as Parameters<Svc['propose']>[0]);
  expect(r.proposed).toBe(true);
  return r as Proposed;
}
function approved(r: ApproveResult): Approved {
  expect(r.approved).toBe(true);
  return r as Approved;
}
const SUFFIXED = (folder: string, name: string): RegExp => new RegExp(`^${folder}/${name} \\([0-9a-f]{6}\\)\\.md$`);

describe('approve and reject name files without a (2) oracle for agent proposals', () => {
  it('a hidden note of the same name gives the agent no (2): the target has a random suffix, an owner proposal keeps counting', async () => {
    const s = await open({ syncStaleMs: 0 });
    write('03-Knowledge/Salary.md', managed({ id: ID.priv, title: 'Salary', body: 'hidden salary figures', sensitivity: 'private' }));
    const a = await propose(s, { title: 'Salary', body: 'agent salary guess alpha' });
    const b = await propose(s, { title: 'Wages', body: 'agent wages guess bravo' });
    const ra = approved(await s.approve({ actor: 'owner', ref: a.id, baseHash: a.hash }));
    const rb = approved(await s.approve({ actor: 'owner', ref: b.id, baseHash: b.hash }));
    expect(ra.path).toMatch(SUFFIXED('03-Knowledge', 'Salary'));
    expect(ra.path).not.toContain('(2)');
    expect(rb.path).toMatch(SUFFIXED('03-Knowledge', 'Wages'));
    const o = await propose(s, { actor: 'owner', title: 'Salary', body: 'owner salary note charlie' });
    expect(approved(await s.approve({ actor: 'owner', ref: o.id, baseHash: o.hash })).path).toBe('03-Knowledge/Salary (2).md');
  });

  it('the reject and superseded archive names of an agent proposal carry the suffix too', async () => {
    const s = await open({ syncStaleMs: 0 });
    write('09-Archive/Rejected/Nope.md', 'older');
    const a = await propose(s, { title: 'Nope', body: 'rejected body delta' });
    const rej = await s.reject({ actor: 'owner', ref: a.id, baseHash: a.hash, reason: 'no thanks' });
    expect(rej.path).toMatch(SUFFIXED('09-Archive/Rejected', 'Nope'));
    const old = (await s.create({ actor: 'owner', title: 'Old', type: 'knowledge', body: 'old thing echo' })) as { id: string };
    const p = await propose(s, { title: 'New', body: 'new thing foxtrot', supersedes: old.id });
    approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
    const archived = fs.readdirSync(path.join(vault, '09-Archive', 'Superseded'));
    expect(archived).toHaveLength(1);
    expect(archived[0]).toMatch(/^Old \([0-9a-f]{6}\)\.md$/);
  });
});

describe('approve: identity notes are never below private; pending shows what the owner approves', () => {
  it('an identity proposal made normal is promoted private; other targets keep normal; pending shows sensitivity, expires, confidence', async () => {
    const s = await open({ syncStaleMs: 0 });
    const i = await propose(s, { title: 'Who I am', targetType: 'identity', body: 'identity body golf', sensitivity: 'normal' });
    const k = await propose(s, { title: 'A fact', body: 'knowledge body hotel', sensitivity: 'normal' });
    const e = await s.update({ actor: 'chatgpt', ref: k.id, baseHash: k.hash, set: { expires: '2031-01-01T00:00:00.000Z', confidence: 0.4 } });
    const list = (await s.pending({ actor: 'owner' })).proposals;
    expect(list.find((x) => x.id === i.id)).toMatchObject({ sensitivity: 'normal', expires: null, confidence: null, supersedes: null });
    expect(list.find((x) => x.id === k.id)).toMatchObject({ sensitivity: 'normal', expires: '2031-01-01T00:00:00.000Z', confidence: 0.4 });
    const ri = approved(await s.approve({ actor: 'owner', ref: i.id, baseHash: i.hash }));
    const rk = approved(await s.approve({ actor: 'owner', ref: k.id, baseHash: e.hashAfter }));
    expect((await store().readNote(ri.path)).meta).toMatchObject({ type: 'identity', sensitivity: 'private' });
    expect((await store().readNote(rk.path)).meta).toMatchObject({ type: 'knowledge', sensitivity: 'normal' });
    expect((await s.context({ actor: 'gemini', topic: 'golf' })).items.map((x) => x.id)).not.toContain(i.id);
    expect((await s.read({ actor: 'gemini', ref: ri.path }).catch(() => null))).toBeNull();
  });

  it('agent-set expires and confidence are removed from the promoted note', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Expiring', targetType: 'preference', body: 'preference body india' });
    const e = await s.update({ actor: 'chatgpt', ref: p.id, baseHash: p.hash, set: { expires: '2020-01-01T00:00:00.000Z', confidence: 0.1 } });
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: e.hashAfter }));
    const meta = (await store().readNote(r.path)).meta as Record<string, unknown>;
    expect(meta).not.toHaveProperty('expires');
    expect(meta).not.toHaveProperty('confidence');
    expect(meta).not.toHaveProperty('proposes_supersedes_hash');
    expect(r.warnings).toEqual([]);
    expect((await s.context({ actor: 'owner', topic: 'india' })).items.map((x) => x.id)).toContain(p.id);
  });
});

describe('supersede is identifiable and confirmed', () => {
  async function setup(): Promise<{ s: Svc; old: { id: string; path: string }; p: Proposed }> {
    const s = await open({ syncStaleMs: 0 });
    const old = (await s.create({ actor: 'owner', title: 'Old fact', type: 'knowledge', body: 'old fact says tortoise' })) as { id: string; path: string };
    const p = await propose(s, { title: 'New fact', body: 'new fact says hedgehog', supersedes: old.id });
    return { s, old, p };
  }

  it('pending identifies the target; approve without acknowledge changes nothing and names the target; with it the target is archived', async () => {
    const { s, old, p } = await setup();
    expect((await s.pending({ actor: 'owner' })).proposals[0]!.supersedes).toEqual({ id: old.id, path: old.path, title: 'Old fact', type: 'knowledge', status: 'draft' });
    expect(fs.readFileSync(path.join(vault, ...p.path.split('/')), 'utf8')).toMatch(/^proposes_supersedes_hash: [0-9a-f]{64}$/m);
    const before = snapshot();
    const r = await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash });
    expect(r).toMatchObject({ approved: false, reason: 'findings', supersedes: { id: old.id, path: old.path, title: 'Old fact', type: 'knowledge', status: 'draft' } });
    expect(snapshot()).toEqual(before);
    const ok = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
    expect(ok.supersededId).toBe(old.id);
    expect(ok.warnings).toEqual([]);
    expect(exists(old.path)).toBe(false);
  });

  it('propose refuses targets of other types (daily, agent, inbox, proposal) with the generic error', async () => {
    const s = await open();
    for (const [i, type] of ['daily', 'agent', 'inbox', 'proposal'].entries()) {
      const id = `mem-66666666-6666-4666-8666-66666666666${i}`;
      write(`03-Knowledge/t-${type}.md`, managed({ id, title: `T ${type}`, body: `body ${type}`, type }));
      const err = await caught(s.propose({ actor: 'chatgpt', title: `P ${type}`, targetType: 'knowledge', body: `proposal ${type} body`, supersedes: id }));
      expect(err.message, type).toBe('cannot supersede that note');
    }
  });

  it('a target that is not a supersedable type at approval is skipped with a warning and stays where it is', async () => {
    const { s, old, p } = await setup();
    // the owner turns the old note into a daily note; the recorded hash no longer matches either, so also check the type rule on its own
    const abs = path.join(vault, ...old.path.split('/'));
    const text = fs.readFileSync(abs, 'utf8').replace('type: knowledge', 'type: daily');
    fs.writeFileSync(abs, text);
    const hash = (await store().readNote(old.path)).hash;
    const pAbs = path.join(vault, ...p.path.split('/'));
    fs.writeFileSync(pAbs, fs.readFileSync(pAbs, 'utf8').replace(/^proposes_supersedes_hash: .*$/m, `proposes_supersedes_hash: ${hash}`));
    const ph = (await store().readNote(p.path)).hash;
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: ph }));
    expect(r.supersededId).toBeUndefined();
    expect(r.warnings).toEqual(['supersede-skipped']);
    expect(exists(old.path)).toBe(true);
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ detail: 'supersede-skipped' });
  });

  it('a target edited since the proposal is not superseded: warning supersede-changed, the approval stands', async () => {
    const { s, old, p } = await setup();
    const abs = path.join(vault, ...old.path.split('/'));
    fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8') + '\nedited later in Obsidian\n');
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
    expect(r.supersededId).toBeUndefined();
    expect(r.warnings).toEqual(['supersede-changed']);
    expect(exists(old.path)).toBe(true);
    expect((await store().readNote(old.path)).meta).toMatchObject({ status: 'draft' });
    expect((await store().readNote(r.path)).meta).not.toHaveProperty('supersedes');
    expect(opEntries('memory_approve').at(-1)).toMatchObject({ detail: 'supersede-changed' });
  });

  it('a proposal without a recorded hash cannot be confirmed: treated as changed', async () => {
    const { s, old, p } = await setup();
    const pAbs = path.join(vault, ...p.path.split('/'));
    fs.writeFileSync(pAbs, fs.readFileSync(pAbs, 'utf8').replace(/^proposes_supersedes_hash: .*\n/m, ''));
    const ph = (await store().readNote(p.path)).hash;
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: ph }));
    expect(r.warnings).toEqual(['supersede-changed']);
    expect(exists(old.path)).toBe(true);
  });

  it('when archiving fails the old note is left superseded in place and the owner is warned', async () => {
    const { s, old, p } = await setup();
    write('09-Archive/Superseded', 'a file where the folder should be');
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
    expect(r.supersededId).toBeUndefined();
    expect(r.warnings).toEqual(['supersede-failed']);
    expect((await store().readNote(old.path)).meta).toMatchObject({ status: 'superseded', superseded_by: p.id });
  });
});

describe('reject: the reason needs a letter or a digit and no leading YAML mark', () => {
  it('---, ... end style and punctuation-only reasons are INVALID_INPUT and change nothing; a normal reason works', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Reasons', body: 'reasons body juliet' });
    const before = snapshot();
    for (const reason of ['---', '...', '-', '***', ':', '!?', '... end', '--- start', '---x']) {
      expect((await caught(s.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason }))).code, reason).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
    for (const reason of ['a ... end', 'x --- start', '- dash first']) {
      const q = await propose(s, { title: `R ${reason.length}`, body: `reasons body ${reason.length} kilo` });
      const r = await s.reject({ actor: 'owner', ref: q.id, baseHash: q.hash, reason });
      expect((await store().readNote(r.path)).meta).toMatchObject({ status: 'rejected', rejected_reason: reason });
    }
  });
});

describe('reject: a rejected note is at least private (the reason is for the owner)', () => {
  it('an agent can neither search nor read a rejected proposal; the owner can; the slot is free again', async () => {
    const s = await open({ syncStaleMs: 0 });
    const p = await propose(s, { title: 'Turned down', body: 'rejected narwhal body' });
    const r = await s.reject({ actor: 'owner', ref: p.id, baseHash: p.hash, reason: 'secretive reason xylophone' });
    expect((await store().readNote(r.path)).meta).toMatchObject({ status: 'rejected', sensitivity: 'private' });
    for (const actor of ['chatgpt', 'gemini', 'claude-code'] as const) {
      expect((await s.search({ actor, query: 'narwhal', filters: { statuses: ['rejected'] } })).hits, actor).toEqual([]);
      expect((await s.search({ actor, query: 'xylophone', filters: { statuses: ['rejected'] } })).hits, actor).toEqual([]);
      const byId = await caught(s.read({ actor, ref: p.id }));
      const byPath = await caught(s.read({ actor, ref: r.path }));
      expect(byId.code).toBe('NOT_FOUND');
      expect(byPath.code).toBe('NOT_FOUND');
      expect(JSON.stringify([byId, byPath])).not.toContain('xylophone');
    }
    const owner = await s.read({ actor: 'owner', ref: p.id });
    expect(owner.note.meta).toMatchObject({ status: 'rejected', rejected_reason: 'secretive reason xylophone' });
    expect((await s.search({ actor: 'owner', query: 'narwhal', filters: { statuses: ['rejected'] } })).hits.map((h) => h.id)).toEqual([p.id]);
    // not pending any more, and the slot is free
    expect((await s.pending({ actor: 'owner' })).proposals).toEqual([]);
    expect((await s.pending({ actor: 'chatgpt' })).proposals).toEqual([]);
  });

  it('a private proposal stays private when rejected, and a rejection frees a slot of the cap', async () => {
    const s = await open({ syncStaleMs: 0 });
    const priv = await propose(s, { title: 'Private one', targetType: 'identity', body: 'private identity badger' });
    const r = await s.reject({ actor: 'owner', ref: priv.id, baseHash: priv.hash, reason: 'no' + 'pe' });
    expect((await store().readNote(r.path)).meta).toMatchObject({ status: 'rejected', sensitivity: 'private' });
    for (let i = 0; i < 50; i++) {
      write(
        `06-Inbox/proposals/Cap ${i}.md`,
        managed({ id: `mem-cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`, title: `Cap ${i}`, type: 'proposal', body: `cap body ${i} unique${i}` })
          .replace('status: draft', 'status: proposed')
          .replace('created_by: owner', 'created_by: chatgpt')
          .replace('source: test', 'source: test\ntarget_type: knowledge'),
      );
    }
    expect((await caught(s.propose({ actor: 'chatgpt', title: 'Over', targetType: 'knowledge', body: 'over the cap zebra' }))).code).toBe('POLICY_DENIED');
    const first = (await s.pending({ actor: 'owner', limit: 1 })).proposals[0]!;
    await s.reject({ actor: 'owner', ref: first.id!, baseHash: first.hash, reason: 'make room' });
    expect((await s.propose({ actor: 'chatgpt', title: 'Now fits', targetType: 'knowledge', body: 'now it fits zebra' })).proposed).toBe(true);
  });
});

describe('pending: willSupersede says whether approve would really supersede now', () => {
  async function setup(): Promise<{ s: Svc; old: { id: string; path: string }; p: Proposed }> {
    const s = await open({ syncStaleMs: 0 });
    const old = (await s.create({ actor: 'owner', title: 'Old fact', type: 'knowledge', body: 'old fact about tortoises' })) as { id: string; path: string };
    const p = await propose(s, { title: 'New fact', body: 'new fact about hedgehogs', supersedes: old.id });
    return { s, old, p };
  }
  const row = async (s: Svc, actor: 'owner' | 'chatgpt', id: string): Promise<{ willSupersede: boolean; supersedes: unknown }> => {
    const r = (await s.pending({ actor })).proposals.find((x) => x.id === id)!;
    return r as unknown as { willSupersede: boolean; supersedes: unknown };
  };

  it('true while the target is live and unchanged; false when it changed, vanished, became hidden or is archived; false with no target', async () => {
    const { s, old, p } = await setup();
    expect((await row(s, 'owner', p.id)).willSupersede).toBe(true);
    expect((await row(s, 'chatgpt', p.id)).willSupersede).toBe(true);
    const plain = await propose(s, { title: 'Plain', body: 'plain proposal about ferrets' });
    expect((await row(s, 'owner', plain.id)).willSupersede).toBe(false);

    const abs = path.join(vault, ...old.path.split('/'));
    const orig = fs.readFileSync(abs, 'utf8');
    fs.appendFileSync(abs, '\nchanged in obsidian\n');
    const changed = await row(s, 'owner', p.id);
    expect(changed.willSupersede).toBe(false);
    expect(changed.supersedes).not.toBeNull(); // still shown, but approve would warn supersede-changed
    fs.writeFileSync(abs, orig);
    expect((await row(s, 'owner', p.id)).willSupersede).toBe(true);

    fs.writeFileSync(abs, orig.replace('status: draft', 'status: archived'));
    expect((await row(s, 'owner', p.id)).willSupersede).toBe(false);
    fs.writeFileSync(abs, orig.replace('tier: auto', 'tier: auto\nsensitivity: private'));
    expect((await row(s, 'chatgpt', p.id)).willSupersede).toBe(false); // the agent cannot see the target
    expect((await row(s, 'chatgpt', p.id)).supersedes).toBeNull();
    fs.rmSync(abs);
    expect((await row(s, 'owner', p.id)).willSupersede).toBe(false);
  });

  it('agrees with approve: true means the old note gets superseded, false means a warning', async () => {
    const { s, old, p } = await setup();
    expect((await row(s, 'owner', p.id)).willSupersede).toBe(true);
    const r = approved(await s.approve({ actor: 'owner', ref: p.id, baseHash: p.hash, acknowledge: true }));
    expect(r.supersededId).toBe(old.id);
    const q = await propose(s, { title: 'Newer fact', body: 'newer fact about badgers', supersedes: old.id }).catch(() => null);
    expect(q).toBeNull(); // the old note is superseded now: proposing against it is refused
  });
});
