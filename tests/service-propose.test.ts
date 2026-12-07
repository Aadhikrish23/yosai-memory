import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { checkPropose } from '../src/ops/access.js';
import { OpError } from '../src/ops/errors.js';
import type { ProposeResult } from '../src/ops/propose-ops.js';
import { NOTE_ID_PATTERN, PROPOSE_TARGET_TYPES } from '../src/ops/schemas.js';
import { createFtsProvider } from '../src/search/fts.js';
import type { SearchProvider } from '../src/search/types.js';
import { createVaultStore } from '../src/storage/vault-store.js';
import {
  agentPath,
  auditText,
  caught,
  exists,
  ID,
  managed,
  open,
  opEntries,
  PRIVATE_BODY,
  providers,
  read,
  snapshot,
  state,
  tmp,
  useServiceFixture,
  vault,
  write,
} from './helpers/service-fixture.js';

useServiceFixture();

function proposed(r: ProposeResult): Extract<ProposeResult, { proposed: true }> {
  expect(r.proposed).toBe(true);
  return r as Extract<ProposeResult, { proposed: true }>;
}

const store = (): ReturnType<typeof createVaultStore> => createVaultStore({ vaultPath: vault, statePath: state });

/** A proposal file as if the gateway had written it (for cap tests: writing 50 through the service is slow). */
function seedProposal(n: string, o: { by?: string; status?: string; sensitivity?: string } = {}): void {
  const by = o.by ?? 'chatgpt';
  const offset = by === 'gemini' ? 5000 : by === 'owner' ? 6000 : 0;
  const hex = String(Number.parseInt(n, 10) + offset).padStart(12, '0');
  const lines = [
    '---',
    `id: mem-aaaaaaaa-0000-4000-8000-${hex}`,
    'type: proposal',
    `title: Seeded ${by} ${n}`,
    `status: ${o.status ?? 'proposed'}`,
    'tier: auto',
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-01T10:00:00.000Z',
    `created_by: ${by}`,
    `updated_by: ${by}`,
    'source: test',
    `sensitivity: ${o.sensitivity ?? 'normal'}`,
    'target_type: knowledge',
    '---',
    '',
    `seeded body number ${n} unique${n}word`,
    '',
  ];
  write(`06-Inbox/proposals/Seeded ${by} ${n}.md`, lines.join('\n'));
}

/** The audit fields that must be identical for two refusals (everything but the time). */
function lastAudit(op: string): Record<string, unknown> {
  const e = { ...opEntries(op).at(-1)! };
  for (const k of Object.keys(e)) if (/^(ts|time|timestamp|at)$/i.test(k)) delete e[k];
  return e;
}

describe('MemoryService propose: happy path', () => {
  for (const targetType of PROPOSE_TARGET_TYPES) {
    it(`proposes a ${targetType} note into 06-Inbox/proposals with findings and no body in the audit`, async () => {
      const s = await open({ syncStaleMs: 60_000 });
      await s.search({ actor: 'chatgpt', query: 'anything' });
      const title = `Wish ${targetType} Qzxv`;
      const r = proposed(await s.propose({ actor: 'chatgpt', title, targetType, body: `Body for ${targetType} frumious text`, tags: ['t1'] }));
      expect(r.id).toMatch(NOTE_ID_PATTERN);
      expect(r.path).toMatch(agentPath('06-Inbox/proposals', title));
      expect(r.findings).toEqual({ duplicates: [], similar: [], contradictions: [] });
      expect(r.write.path).toBe(r.path);
      expect(r.write.backupPath).toBeUndefined();

      const note = await store().readNote(r.path);
      expect(note.hash).toBe(r.hash);
      expect(note.meta).toMatchObject({
        id: r.id,
        type: 'proposal',
        status: 'proposed',
        tier: 'auto',
        sensitivity: targetType === 'identity' ? 'private' : 'normal',
        created_by: 'chatgpt',
        source: 'agent:chatgpt',
        tags: ['t1'],
        target_type: targetType,
        finding_duplicates: [],
        finding_similar: [],
        finding_contradicts: [],
      });
      expect(note.meta).not.toHaveProperty('proposes_supersedes');

      const hits = (await s.search({ actor: 'chatgpt', query: 'frumious' })).hits;
      // An identity proposal is private: the agent cannot see its own proposal (hidden == missing).
      expect(hits.map((h) => h.id)).toEqual(targetType === 'identity' ? [] : [r.id]);
      expect((await s.search({ actor: 'owner', query: 'frumious' })).hits.map((h) => h.id)).toEqual([r.id]);

      expect(opEntries('memory_propose').at(-1)).toMatchObject({ agent: 'chatgpt', result: 'ok', path: r.path, noteId: r.id });
      expect(auditText()).not.toContain('frumious');
    });
  }

  it('an explicit sensitivity and source are kept', async () => {
    const s = await open();
    const r = proposed(
      await s.propose({ actor: 'gemini', title: 'Marker title', targetType: 'memory', body: 'marker body Mnop', sensitivity: 'private', source: 'chat:42' }),
    );
    const note = await store().readNote(r.path);
    expect(note.meta).toMatchObject({ sensitivity: 'private', source: 'chat:42', created_by: 'gemini' });
    expect(auditText()).not.toContain('Mnop');
  });

  it('writes subject and attribute and flags a visible same-subject note as a contradiction (ids only in the front matter)', async () => {
    const s = await open();
    const base = await s.create({ actor: 'chatgpt', title: 'Coffee pref', type: 'knowledge', body: 'The owner drinks black coffee every morning', subject: 'owner', attribute: 'coffee' });
    expect(base.created).toBe(true);
    const baseId = (base as { id: string }).id;
    const r = proposed(
      await s.propose({ actor: 'chatgpt', title: 'Coffee pref 2', targetType: 'preference', body: 'Prefers tea in the evening lately', subject: 'Owner', attribute: 'Coffee' }),
    );
    expect(r.findings.contradictions.map((c) => c.id)).toEqual([baseId]);
    const note = await store().readNote(r.path);
    expect(note.meta).toMatchObject({ subject: 'Owner', attribute: 'Coffee', finding_contradicts: [baseId] });
  });
});

describe('MemoryService propose: an agent cannot obtain an approved, canonical or non-proposal note', () => {
  const extra: Array<[string, Record<string, unknown>]> = [
    ['status', { status: 'approved' }],
    ['Status', { Status: 'approved' }],
    ['tier', { tier: 'canonical' }],
    ['type', { type: 'identity' }],
    ['id', { id: ID.priv }],
    ['created_by', { created_by: 'owner' }],
    ['target_type (snake case lookalike)', { target_type: 'identity' }],
    ['TargetType (case lookalike)', { TargetType: 'identity' }],
    ['proposes_supersedes', { proposes_supersedes: ID.priv }],
    ['finding_duplicates', { finding_duplicates: [] }],
    ['set', { set: { status: 'approved' } }],
    ['folder', { folder: '01-Identity' }],
    ['path', { path: '01-Identity/x.md' }],
    ['__proto__', JSON.parse('{"__proto__": {"status": "approved"}}') as Record<string, unknown>],
  ];
  for (const [name, more] of extra) {
    it(`extra key ${name} is INVALID_INPUT and nothing is written`, async () => {
      const s = await open();
      const before = snapshot();
      const err = await caught(s.propose({ actor: 'chatgpt', title: 'T', targetType: 'knowledge', body: 'b', ...more } as never));
      expect(err.code).toBe('INVALID_INPUT');
      expect(snapshot()).toEqual(before);
    });
  }

  it('bad targetType, sensitivity secret, a `sensitivity` word and backslashes are refused', async () => {
    const s = await open();
    const before = snapshot();
    const bad: Array<Record<string, unknown>> = [
      { targetType: 'proposal' },
      { targetType: 'inbox' },
      { targetType: 'agent' },
      { targetType: 'Identity' },
      { targetType: 'identity ' },
      { targetType: 'canonical' },
      { sensitivity: 'secret' },
      { title: 'my sensitivity note' },
      { title: 'back\\slash' },
      { subject: 'Sensitivity' },
      { attribute: 'a\\b' },
      { source: 'x sensitivity y' },
      { tags: ['sensitivity'] },
      { tags: ['a\\b'] },
      { supersedes: '' },
    ];
    for (const more of bad) {
      const err = await caught(s.propose({ actor: 'chatgpt', title: 'T', targetType: 'knowledge', body: 'b', ...more } as never));
      expect(err.code, JSON.stringify(more)).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
  });

  it('create still refuses type proposal and canonical types; update cannot promote or retype a proposal', async () => {
    const s = await open();
    for (const type of ['proposal', 'identity', 'preference', 'decision', 'memory']) {
      const err = await caught(s.create({ actor: 'chatgpt', title: 'X', type, body: 'x' } as never));
      expect(err.code).toBe('INVALID_INPUT');
    }
    const r = proposed(await s.propose({ actor: 'chatgpt', title: 'Promo', targetType: 'knowledge', body: 'promo body text one' }));
    const hash = (await s.read({ actor: 'chatgpt', ref: r.id })).note.hash;
    for (const set of [{ status: 'approved' }, { tier: 'canonical' }, { type: 'knowledge' }, { type: 'proposal' }, { supersedes: ID.priv }]) {
      const err = await caught(s.update({ actor: 'chatgpt', ref: r.id, baseHash: hash, set } as never));
      expect(err.code, JSON.stringify(set)).toBe('POLICY_DENIED');
    }
    for (const set of [{ target_type: 'identity' }, { proposes_supersedes: ID.priv }, { finding_similar: [] }]) {
      const err = await caught(s.update({ actor: 'chatgpt', ref: r.id, baseHash: hash, set } as never));
      expect(err.code, JSON.stringify(set)).toBe('INVALID_INPUT');
    }
    expect((await store().readNote(r.path)).hash).toBe(hash);
  });

  it('a create of type inbox into the proposals folder is a plain inbox draft, never a proposal', async () => {
    const s = await open();
    const c = await s.create({ actor: 'chatgpt', title: 'Sneaky', type: 'inbox', body: 'sneaky body', folder: '06-Inbox/proposals' });
    expect(c.created).toBe(true);
    const note = await store().readNote((c as { path: string }).path);
    expect(note.meta).toMatchObject({ type: 'inbox', status: 'draft', tier: 'auto' });
  });
});

describe('MemoryService propose: supersedes', () => {
  const APPROVED = 'mem-44444444-4444-4444-8444-444444444444';

  it('a visible approved, draft or proposed note is recorded as proposes_supersedes', async () => {
    const s = await open();
    write('03-Knowledge/approved.md', managed({ id: APPROVED, title: 'Appr', body: 'approved text aa' }).replace('status: draft', 'status: approved'));
    const d = await s.create({ actor: 'chatgpt', title: 'Draftie', type: 'knowledge', body: 'draft text bb' });
    const draftId = (d as { id: string }).id;
    const r1 = proposed(await s.propose({ actor: 'chatgpt', title: 'P1', targetType: 'knowledge', body: 'first proposal cc', supersedes: APPROVED }));
    const r2 = proposed(await s.propose({ actor: 'chatgpt', title: 'P2', targetType: 'knowledge', body: 'second proposal dd', supersedes: draftId }));
    const r4 = proposed(await s.propose({ actor: 'chatgpt', title: 'P4', targetType: 'knowledge', body: 'fourth proposal ff', supersedes: '03-Knowledge/approved.md' }));
    expect((await store().readNote(r1.path)).meta).toMatchObject({ proposes_supersedes: APPROVED, proposes_supersedes_hash: (await store().readNote('03-Knowledge/approved.md')).hash });
    expect((await store().readNote(r2.path)).meta).toMatchObject({ proposes_supersedes: draftId });
    expect((await store().readNote(r4.path)).meta).toMatchObject({ proposes_supersedes: APPROVED });
  });

  it('private, secret, unmanaged, missing, archived, rejected, superseded and malformed targets all give the same error and audit line', async () => {
    const s = await open();
    const live = (id: string, status: string): string =>
      managed({ id, title: `T ${status}`, body: `body ${status}` }).replace('status: draft', `status: ${status}`);
    write('03-Knowledge/arch.md', live('mem-55555555-5555-4555-8555-555555555551', 'archived'));
    write('03-Knowledge/rej.md', live('mem-55555555-5555-4555-8555-555555555552', 'rejected'));
    write('03-Knowledge/sup.md', live('mem-55555555-5555-4555-8555-555555555553', 'superseded'));
    const refs = [
      ID.priv,
      ID.secret,
      'Welcome.md',
      '03-Knowledge/private.md',
      '04-Memory/secret.md',
      'mem-99999999-9999-4999-8999-999999999999',
      '03-Knowledge/missing.md',
      'mem-55555555-5555-4555-8555-555555555551',
      'mem-55555555-5555-4555-8555-555555555552',
      'mem-55555555-5555-4555-8555-555555555553',
      '03-Knowledge/arch.md',
      '../outside.md',
      'C:\\Windows\\win.ini',
      'not an id',
    ];
    const before = snapshot();
    const seen = new Set<string>();
    for (const ref of refs) {
      const err = await caught(s.propose({ actor: 'chatgpt', title: 'Sup', targetType: 'knowledge', body: 'supersede attempt', supersedes: ref }));
      expect(err.code, ref).toBe('INVALID_INPUT');
      seen.add(JSON.stringify({ code: err.code, message: err.message, hint: err.hint, audit: lastAudit('memory_propose') }));
    }
    expect(seen.size).toBe(1);
    expect(snapshot()).toEqual(before);
    expect(lastAudit('memory_propose')).toMatchObject({ result: 'denied', detail: 'cannot-supersede' });
    expect(lastAudit('memory_propose')).not.toHaveProperty('path');
    expect(lastAudit('memory_propose')).not.toHaveProperty('noteId');
  });

  it('the owner may supersede a private note but not an unmanaged one', async () => {
    const s = await open();
    const r = proposed(await s.propose({ actor: 'owner', title: 'Own', targetType: 'knowledge', body: 'owner proposal body zz', supersedes: ID.priv }));
    expect((await store().readNote(r.path)).meta).toMatchObject({ proposes_supersedes: ID.priv });
    const err = await caught(s.propose({ actor: 'owner', title: 'Own2', targetType: 'knowledge', body: 'owner proposal body yy', supersedes: 'Welcome.md' }));
    expect(err.message).toBe('cannot supersede that note');
  });
});

describe('MemoryService propose: duplicates and findings', () => {
  it('an exact duplicate of a visible note is proposed:false; force creates it and records the duplicate id', async () => {
    const s = await open();
    const c = await s.create({ actor: 'chatgpt', title: 'Orig', type: 'knowledge', body: 'The quick brown fox jumps over the lazy dog today' });
    const origId = (c as { id: string }).id;
    const before = snapshot();
    const r = await s.propose({ actor: 'gemini', title: 'Copy', targetType: 'knowledge', body: 'the quick   brown fox jumps over the lazy dog today' });
    expect(r.proposed).toBe(false);
    expect((r as { duplicateOf: { id: string } }).duplicateOf.id).toBe(origId);
    expect(r.findings.duplicates.map((d) => d.id)).toEqual([origId]);
    expect(snapshot()).toEqual(before);
    expect(lastAudit('memory_propose')).toMatchObject({ result: 'ok', detail: 'duplicate' });

    const forced = proposed(await s.propose({ actor: 'gemini', title: 'Copy', targetType: 'knowledge', body: 'the quick brown fox jumps over the lazy dog today', force: true }));
    expect((await store().readNote(forced.path)).meta).toMatchObject({ finding_duplicates: [origId] });
  });

  it('a hidden twin (private, secret, unmanaged) changes nothing an agent sees; the owner sees the private one', async () => {
    const s = await open({ syncStaleMs: 0 });
    const r = proposed(await s.propose({ actor: 'chatgpt', title: 'Twin', targetType: 'memory', body: PRIVATE_BODY }));
    expect(r.findings).toEqual({ duplicates: [], similar: [], contradictions: [] });
    expect((await store().readNote(r.path)).meta).toMatchObject({ finding_duplicates: [], finding_similar: [], finding_contradicts: [] });
    expect(JSON.stringify(r)).not.toContain('private.md');
    expect(JSON.stringify(r)).not.toContain(ID.priv);

    const text = 'owner-only private words alpha beta gamma delta';
    write('03-Knowledge/another-private.md', managed({ id: 'mem-66666666-6666-4666-8666-666666666666', title: 'AP', body: text, sensitivity: 'private' }));
    const o = await s.propose({ actor: 'owner', title: 'Owner twin', targetType: 'memory', body: text });
    expect(o.proposed).toBe(false);
    expect(o.findings.duplicates.map((d) => d.id)).toEqual(['mem-66666666-6666-4666-8666-666666666666']);
    const a = proposed(await s.propose({ actor: 'chatgpt', title: 'Agent twin', targetType: 'memory', body: text }));
    expect(a.findings.duplicates).toEqual([]);
  });

  it('findings for an agent are the same with and without 30 hidden notes (private, secret, unmanaged)', async () => {
    const s = await open({ syncStaleMs: 0 });
    const body = 'shared words about the garden watering schedule every third morning';
    const vis = await s.create({ actor: 'chatgpt', title: 'Vis', type: 'knowledge', body: 'shared words about the garden watering schedule every second morning', subject: 'garden', attribute: 'watering' });
    expect(vis.created).toBe(true);
    const ask = async (title: string): Promise<ProposeResult> =>
      s.propose({ actor: 'gemini', title, targetType: 'knowledge', body, subject: 'garden', attribute: 'watering', force: true });
    const before = (await ask('Q1')).findings;
    expect(before.similar.length + before.contradictions.length).toBeGreaterThan(0);
    for (let i = 0; i < 30; i++) {
      write(
        `03-Knowledge/hid-${i}.md`,
        managed({ id: `mem-77777777-7777-4777-8777-${String(i).padStart(12, '0')}`, title: `H${i}`, body, sensitivity: i % 2 ? 'private' : 'secret' }).replace('---\n\n', '---\nsubject: garden\nattribute: watering\n---\n\n'),
      );
    }
    write('03-Knowledge/unmanaged-hid.md', `${body}\n`);
    const after = (await ask('Q2')).findings;
    // Q1 itself is now a visible exact duplicate; the hidden notes add nothing to similar or contradictions.
    expect(after.duplicates.map((d) => d.path)).toEqual([...before.duplicates.map((d) => d.path), expect.stringMatching(/^06-Inbox\/proposals\/Q1/)]);
    expect(after.similar).toEqual(before.similar);
    expect(after.contradictions).toEqual(before.contradictions);
    expect(JSON.stringify(after)).not.toMatch(/hid-|unmanaged-hid|private\.md|mem-7777/);
  });
});

describe('MemoryService propose: pending cap', () => {
  it('only the agent own pending proposals count, private ones too; the 51st is POLICY_DENIED and a rejection frees a slot', async () => {
    const s = await open({ syncStaleMs: 0 });
    for (let i = 1; i <= 48; i++) seedProposal(String(i));
    // not counted: another agent's (also private), the owner's, a rejected one, a secret one
    for (let i = 1; i <= 10; i++) seedProposal(String(i), { by: 'gemini' });
    seedProposal('11', { by: 'gemini', sensitivity: 'private' });
    seedProposal('1', { by: 'owner' });
    seedProposal('901', { status: 'rejected' });
    seedProposal('902', { sensitivity: 'secret' });
    proposed(await s.propose({ actor: 'chatgpt', title: 'N49', targetType: 'knowledge', body: 'cap proposal forty nine' }));
    proposed(await s.propose({ actor: 'chatgpt', title: 'N50', targetType: 'knowledge', body: 'cap proposal fifty' }));
    const before = snapshot();
    const err = await caught(s.propose({ actor: 'chatgpt', title: 'N51', targetType: 'knowledge', body: 'cap proposal fifty one' }));
    expect(err.code).toBe('POLICY_DENIED');
    expect(err.message).toBe('too many pending proposals');
    expect(lastAudit('memory_propose')).toMatchObject({ result: 'denied', detail: 'too-many-pending' });
    expect(snapshot()).toEqual(before);
    // another agent and the owner are not affected
    proposed(await s.propose({ actor: 'gemini', title: 'G', targetType: 'knowledge', body: 'gemini is fine' }));
    proposed(await s.propose({ actor: 'owner', title: 'O', targetType: 'knowledge', body: 'owner is fine' }));
    // a rejection (the note leaves status proposed) frees a slot
    const f = '06-Inbox/proposals/Seeded chatgpt 1.md';
    fs.writeFileSync(path.join(vault, ...f.split('/')), read(f).replace('status: proposed', 'status: rejected'));
    proposed(await s.propose({ actor: 'chatgpt', title: 'N52', targetType: 'knowledge', body: 'cap proposal fifty two' }));
  }, 60_000);

  it('own private proposals (invisible to the agent) use slots; other agents private or secret ones do not', async () => {
    const s = await open({ syncStaleMs: 0 });
    for (let i = 1; i <= 44; i++) seedProposal(String(i));
    for (let i = 900; i < 906; i++) seedProposal(String(i), { sensitivity: 'private' }); // own, invisible to the agent
    for (let i = 800; i < 820; i++) seedProposal(String(i), { by: 'gemini', sensitivity: i % 2 ? 'private' : 'secret' });
    for (let i = 950; i < 955; i++) seedProposal(String(i), { sensitivity: 'secret' }); // own secret: never counted
    expect((await s.search({ actor: 'chatgpt', query: 'seeded' })).hits.length).toBeLessThanOrEqual(50);
    // 44 visible + 6 private own = 50: the cap is reached
    const err = await caught(s.propose({ actor: 'chatgpt', title: 'Over', targetType: 'knowledge', body: 'over the cap' }));
    expect(err.code).toBe('POLICY_DENIED');
    expect(err.message).toBe('too many pending proposals');
    // another agent is unaffected by the first agent's private notes, and the first agent's count is unaffected by theirs
    proposed(await s.propose({ actor: 'claude-code', title: 'Free', targetType: 'knowledge', body: 'a free agent proposal' }));
  }, 60_000);

  it('parallel proposals at the cap: exactly the free slots succeed', async () => {
    const s = await open({ syncStaleMs: 0 });
    for (let i = 1; i <= 47; i++) seedProposal(String(i));
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => s.propose({ actor: 'chatgpt', title: 'Race', targetType: 'knowledge', body: `parallel body ${i} ${i}${i}${i} alpha${i}` })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    const denied = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(denied).toHaveLength(3);
    for (const d of denied) expect((d.reason as OpError).message).toBe('too many pending proposals');
  }, 60_000);

  it('parallel proposals with the same title all land with distinct paths', async () => {
    const s = await open();
    const rs = await Promise.all(
      Array.from({ length: 5 }, (_, i) => s.propose({ actor: 'chatgpt', title: 'Same title', targetType: 'knowledge', body: `distinct body number ${i} zeta${i}` })),
    );
    const paths = rs.map((r) => proposed(r).path);
    expect(new Set(paths).size).toBe(5);
    for (const p of paths) expect(p).toMatch(agentPath('06-Inbox/proposals', 'Same title'));
  }, 60_000);
});

describe('MemoryService propose: owner, policy and index', () => {
  it('owner and gateway proposals get clean names with (2) counters, are never capped, and are not private by default', async () => {
    const s = await open();
    const a = proposed(await s.propose({ actor: 'owner', title: 'Clean Name', targetType: 'decision', body: 'owner decision body one' }));
    const b = proposed(await s.propose({ actor: 'owner', title: 'Clean Name', targetType: 'decision', body: 'owner decision body two' }));
    expect(a.path).toBe('06-Inbox/proposals/Clean Name.md');
    expect(b.path).toBe('06-Inbox/proposals/Clean Name (2).md');
    expect((await store().readNote(a.path)).meta).toMatchObject({ type: 'proposal', status: 'proposed', tier: 'auto', created_by: 'owner', source: 'agent:owner', sensitivity: 'normal' });
    const g = proposed(await s.propose({ actor: 'gateway', title: 'Gw', targetType: 'knowledge', body: 'gateway text' }));
    expect(g.path).toBe('06-Inbox/proposals/Gw.md');
  });

  it('a policy that freezes 06-Inbox refuses agents (denied, nothing written) but not the owner', async () => {
    write('00-System/policy.yaml', 'version: 1\nfolders:\n  06-Inbox: read-only\n');
    const s = await open({ policyCheckMs: 0 });
    const before = snapshot();
    const err = await caught(s.propose({ actor: 'chatgpt', title: 'Frozen', targetType: 'knowledge', body: 'frozen body' }));
    expect(err.code).toBe('POLICY_DENIED');
    expect(lastAudit('memory_propose')).toMatchObject({ result: 'denied', detail: 'policy-denied' });
    expect(snapshot()).toEqual(before);
    proposed(await s.propose({ actor: 'owner', title: 'Frozen ok', targetType: 'knowledge', body: 'owner frozen body' }));
  });

  it('a policy of approval on 06-Inbox does not block proposing', async () => {
    write('00-System/policy.yaml', 'version: 1\nfolders:\n  06-Inbox: approval\n');
    const s = await open({ policyCheckMs: 0 });
    proposed(await s.propose({ actor: 'chatgpt', title: 'Gated ok', targetType: 'knowledge', body: 'gated body' }));
  });

  it('a junction that redirects 06-Inbox/proposals is refused and writes nothing outside', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(path.join(vault, '06-Inbox'), { recursive: true });
    fs.symlinkSync(outside, path.join(vault, '06-Inbox', 'proposals'), process.platform === 'win32' ? 'junction' : 'dir');
    const s = await open();
    const err = await caught(s.propose({ actor: 'chatgpt', title: 'Escape', targetType: 'knowledge', body: 'escape body' }));
    expect(['INVALID_INPUT', 'POLICY_DENIED']).toContain(err.code);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(err.message).not.toContain(outside);
  });

  it('an index failure does not fail the write: audited as index-stale', async () => {
    const real = await createFtsProvider(path.join(tmp, 'side index', 'search.sqlite'));
    providers.push(real);
    const flaky: SearchProvider = {
      ...real,
      search: (q) => real.search(q),
      list: (f) => real.list(f),
      findById: (id, o) => real.findById(id, o),
      findByPath: (p) => real.findByPath(p),
      findByContentHash: (h, o) => real.findByContentHash(h, o),
      upsert: async (n, b) => {
        if (n.path.includes('Fragile')) throw new Error('disk full');
        return real.upsert(n, b);
      },
      remove: (p) => real.remove(p),
      manifest: () => real.manifest(),
      clear: () => real.clear(),
      close: () => real.close(),
    };
    const s = await open({ provider: flaky, syncStaleMs: 60_000 });
    const r = proposed(await s.propose({ actor: 'chatgpt', title: 'Fragile', targetType: 'knowledge', body: 'fragile proposal text' }));
    expect(exists(r.path)).toBe(true);
    expect(opEntries('memory_propose').at(-1)).toMatchObject({ result: 'ok', detail: 'index-stale', path: r.path, noteId: r.id });
  });

  it('context never includes proposals', async () => {
    const s = await open();
    proposed(await s.propose({ actor: 'owner', title: 'Ctx prop', targetType: 'preference', body: 'dark mode please contextword' }));
    const c = await s.context({ actor: 'owner', topic: 'contextword' });
    expect(JSON.stringify(c)).not.toContain('Ctx prop');
  });
});

describe('checkPropose', () => {
  const base = { path: '06-Inbox/proposals/x.md', type: 'proposal', tier: 'auto', status: 'proposed', sensitivity: 'normal' } as const;
  const actors: ActorId[] = ['chatgpt', 'owner', 'gateway'];

  it('accepts the exact proposal shape for every actor (also another case of the folder)', () => {
    for (const a of actors) {
      expect(() => checkPropose(a, base)).not.toThrow();
      expect(() => checkPropose(a, { ...base, path: '06-inbox/Proposals/x.md' })).not.toThrow();
      expect(() => checkPropose(a, { ...base, sensitivity: 'private' })).not.toThrow();
    }
  });

  it('refuses another folder, depth, extension, type, status, tier and secret for every actor', () => {
    const bad = [
      { path: '01-Identity/x.md' },
      { path: '06-Inbox/x.md' },
      { path: '06-Inbox/proposals/sub/x.md' },
      { path: '06-Inbox/proposals/x.txt' },
      { path: '06-Inbox/proposals' },
      { path: '06-Inbox/proposals2/x.md' },
      { path: '../06-Inbox/proposals/x.md' },
      { type: 'knowledge' },
      { type: 'identity' },
      { status: 'approved' },
      { status: 'draft' },
      { tier: 'canonical' },
      { sensitivity: 'secret' },
    ] as const;
    for (const a of actors) {
      for (const b of bad) expect(() => checkPropose(a, { ...base, ...b } as never), `${a} ${JSON.stringify(b)}`).toThrow(OpError);
    }
  });

  it('freezes agents (not the owner) when the policy makes 06-Inbox read-only or gateway-only', () => {
    for (const kind of ['read-only', 'gateway-only'] as const) {
      expect(() => checkPropose('chatgpt', base, { '06-Inbox': kind })).toThrow(OpError);
      expect(() => checkPropose('owner', base, { '06-Inbox': kind })).not.toThrow();
    }
    expect(() => checkPropose('chatgpt', base, { '06-Inbox': 'approval' })).not.toThrow();
  });
});
