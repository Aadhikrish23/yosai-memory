// Sprint 3 scenarios, part 2 of 2 (part 1: operations-scenarios.test.ts): the leakage sweep, conflicts, the
// privilege-escalation sweep and secret notes written by hand in odd spellings (Review Focus 2 and 5).
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { createVaultStore, OpError, type MemoryService } from '../src/index.js';
import { AGENTS, AGENT, MISSING_ID, HASH0, now, setClock, abs, note, nid, dumpError, expectNoLocalPaths, outcome, auditedBy, errorOf, conflictOf, listConflictCopies, useScenarioHooks, type Outcome } from './helpers/scenario-helpers.js';
import { auditEntries, auditText, created, exists, ID, open, opEntries, snapshot, state, vault, write, read as readVault, useServiceFixture } from './helpers/service-fixture.js';

useServiceFixture();
useScenarioHooks();

// ---------------------------------------------------------------------------------------------------------------
// Leakage (Review Focus 2)

interface Hidden {
  label: string;
  rel: string;
  id?: string;
  /** Text that identifies the note: bodies, titles, tags. None of it may reach an agent. */
  words: string[];
}

const HIDDEN: Hidden[] = [
  { label: 'private', rel: '03-Knowledge/private.md', id: ID.priv, words: ['zebracorn', 'quasar', 'Private Thing'] },
  { label: 'secret', rel: '04-Memory/secret.md', id: ID.secret, words: ['lanternfish', 'nebula', 'Secret Thing'] },
  { label: 'unmanaged', rel: 'Welcome.md', words: ['marmalade', 'comet'] },
  { label: 'unmanaged heading', rel: '03-Knowledge/loose heron.md', words: ['heronplume', 'Loose Heron Notes'] },
  { label: 'private tagged', rel: '03-Knowledge/orchid.md', id: nid(20), words: ['orchidspecial', 'Hidden Orchid Title', 'orchidproject'] },
];
const VISIBLE = '03-Knowledge/visible.md';
const VISIBLE_ID = nid(30);

function seedLeakage(): void {
  write(
    '03-Knowledge/orchid.md',
    note({
      id: nid(20),
      title: 'Hidden Orchid Title',
      body: 'orchidspecial garden notes',
      sensitivity: 'private',
      tags: ['vaultmarker', 'orchidproject'],
    }),
  );
  write('03-Knowledge/loose heron.md', '# Loose Heron Notes\n\nheronplume garden\n');
  write(VISIBLE, note({ id: VISIBLE_ID, title: 'Visible garden', body: 'visiblebody garden', tags: ['vaultmarker'] }));
  write('03-Knowledge/visible two.md', note({ id: nid(31), title: 'Visible two', body: 'second visible garden note' }));
}

function forbidden(): string[] {
  return HIDDEN.flatMap((h) => [...h.words, h.rel, ...(h.id ? [h.id] : [])]);
}

function expectNoHiddenText(value: string, label: string): void {
  for (const f of forbidden()) expect(value.includes(f), `${label}: shows "${f}"`).toBe(false);
  expectNoLocalPaths(value, label);
}

/** Comparable form of an error: every own property but the stack. */
function serialise(err: unknown): string {
  const e = err as object;
  return JSON.stringify(e, Object.getOwnPropertyNames(e).filter((k) => k !== 'stack'));
}

describe('leakage sweep', { timeout: 60_000 }, () => {
  const QUERIES = ['zebracorn', 'Private Thing', 'quasar', 'lanternfish', 'Secret Thing', 'nebula', 'marmalade', 'comet', 'Welcome', 'heronplume', 'Loose Heron', 'orchidspecial', 'Hidden Orchid', 'garden', 'vaultmarker', 'visiblebody', 'thing'];

  async function sweepAgent(svc: MemoryService, actor: ActorId): Promise<void> {
    const seen: string[] = [];
    const collect = (label: string, o: Outcome): void => {
      const text = o.ok ? JSON.stringify(o.value) : dumpError(o.error);
      seen.push(text);
      expectNoHiddenText(text, `${actor} ${label}`);
    };

    // by id and by path: read, history, update and both ends of link all answer NOT_FOUND
    for (const h of HIDDEN) {
      for (const ref of [h.rel, h.rel.toUpperCase().replace(/\.MD$/, '.md'), ...(h.id ? [h.id] : [])]) {
        const calls: Array<[string, () => Promise<unknown>]> = [
          ['read', () => svc.read({ actor, ref })],
          ['history', () => svc.history({ actor, ref })],
          ['update', () => svc.update({ actor, ref, baseHash: HASH0, set: { title: 'taken over' } })],
          ['update body', () => svc.update({ actor, ref, baseHash: HASH0, body: 'taken over' })],
          ['link from', () => svc.link({ actor, from: ref, to: VISIBLE, relation: 'related' })],
          ['link to', () => svc.link({ actor, from: VISIBLE, to: ref, relation: 'related' })],
        ];
        for (const [name, call] of calls) {
          const o = await outcome(call());
          collect(`${name} ${h.label} ${ref}`, o);
          const err = errorOf(o);
          expect(err, `${name} ${h.label}`).toBeInstanceOf(OpError);
          expect([err.code, err.message], `${name} ${h.label} ${ref}`).toEqual(['NOT_FOUND', 'note not found']);
          expect(err.hint).toBeUndefined();
          expect(err.cause).toBeUndefined();
        }
      }
    }

    // by title text, body text, tag filter, folder, type, creator
    for (const query of QUERIES) {
      const o = await outcome(svc.search({ actor, query }));
      collect(`search ${query}`, o);
      const r = o.ok ? (o.value as Awaited<ReturnType<MemoryService['search']>>) : undefined;
      expect(r, `search ${query}`).toBeDefined();
      r!.hits.forEach((h, i) => {
        expect(h.score).toBe(1 / (i + 1)); // position, never a bm25 value
        expect(Object.keys(h).sort()).toEqual(['id', 'path', 'score', 'snippet', 'status', 'title', 'type']);
      });
    }
    const filtered = await svc.search({ actor, query: 'garden', filters: { tags: ['vaultmarker'] } });
    collect('tag filter', { ok: true, value: filtered });
    expect(filtered.hits.map((h) => h.path)).toEqual([VISIBLE]);
    for (const filters of [
      { tags: ['orchidproject'] },
      { pathPrefix: '03-Knowledge' },
      { pathPrefix: '04-Memory' },
      { types: ['memory' as const] },
      { createdBy: ['owner' as const] },
      { statuses: ['draft' as const] },
    ]) {
      for (const query of ['orchidspecial', 'lanternfish', 'zebracorn', 'heronplume', 'marmalade']) {
        const r = await svc.search({ actor, query, filters });
        collect(`filters ${JSON.stringify(filters)} ${query}`, { ok: true, value: r });
        expect(r.hits, `${query} ${JSON.stringify(filters)}`).toEqual([]);
      }
    }

    // context: asked for by project, by topic and with the hidden notes' own words
    for (const field of ['zebracorn', 'Private Thing', 'orchidproject', 'vaultmarker', 'Hidden Orchid Title', 'heronplume', 'marmalade', 'lanternfish']) {
      for (const input of [{ project: field }, { topic: field }, { project: field, topic: field, budget: 20_000 }]) {
        const r = await svc.context({ actor, ...input });
        collect(`context ${JSON.stringify(input)}`, { ok: true, value: r });
      }
    }
    // the audit text for this actor holds no hidden word either
    expectNoHiddenText(auditText(), `${actor} audit`);
    void seen;
  }

  it('an agent asking for private, secret and unmanaged notes by id, path, title, text, tag, link or history gets nothing (every agent)', async () => {
    seedLeakage();
    const svc = await open();
    const before = snapshot();
    for (const actor of AGENTS) await sweepAgent(svc, actor);
    expect(snapshot()).toEqual(before); // reads and refused writes changed nothing
    expect(opEntries('memory_update').every((e) => e.result === 'error')).toBe(true);
  });

  it('the sweep is not vacuous: the owner finds the private and unmanaged notes, and nobody reads or finds a secret one', async () => {
    seedLeakage();
    const svc = await open();
    const found = async (query: string): Promise<string[]> => (await svc.search({ actor: 'owner', query })).hits.map((h) => h.path).sort();
    expect(await found('zebracorn')).toEqual(['03-Knowledge/private.md']);
    expect(await found('marmalade')).toEqual(['Welcome.md']);
    expect(await found('heronplume')).toEqual(['03-Knowledge/loose heron.md']);
    expect(await found('orchidspecial')).toEqual(['03-Knowledge/orchid.md']);
    expect(await found('lanternfish')).toEqual([]);
    expect((await svc.read({ actor: 'owner', ref: ID.priv })).note.path).toBe('03-Knowledge/private.md');
    for (const ref of [ID.secret, '04-Memory/secret.md']) {
      expect(errorOf(await outcome(svc.read({ actor: 'owner', ref }))).code).toBe('NOT_FOUND');
    }
    // a custom clearance changes who sees private notes, and still never secret
    const cleared = await open({ clearance: (a) => (a === 'gemini' ? ['normal', 'private', 'secret'] : ['normal']) });
    expect((await cleared.search({ actor: 'gemini', query: 'zebracorn' })).hits).toHaveLength(1);
    expect((await cleared.search({ actor: 'gemini', query: 'lanternfish' })).hits).toEqual([]);
    expect((await cleared.search({ actor: 'chatgpt', query: 'zebracorn' })).hits).toEqual([]);
    expect(errorOf(await outcome(cleared.read({ actor: 'gemini', ref: ID.secret }))).code).toBe('NOT_FOUND');
  });

  it('a hidden target and a missing target give byte-equal errors and audit lines for read, update, link (both ends) and history', async () => {
    seedLeakage();
    const svc = await open();
    const missingFor = (ref: string): string => {
      if (/^mem-/.test(ref)) return MISSING_ID;
      const slash = ref.lastIndexOf('/');
      return `${slash === -1 ? '' : ref.slice(0, slash + 1)}never-existed.md`;
    };
    let compared = 0;
    for (const actor of ['claude-code', 'opencode'] as const) {
      for (const h of HIDDEN) {
        for (const hiddenRef of [h.rel, ...(h.id ? [h.id] : [])]) {
          const missingRef = missingFor(hiddenRef);
          const ops: Array<[string, (ref: string) => Promise<unknown>]> = [
            ['read', (ref) => svc.read({ actor, ref })],
            ['history', (ref) => svc.history({ actor, ref })],
            ['update', (ref) => svc.update({ actor, ref, baseHash: HASH0, set: { title: 'x' } })],
            ['link from', (ref) => svc.link({ actor, from: ref, to: VISIBLE, relation: 'related' })],
            ['link to', (ref) => svc.link({ actor, from: VISIBLE, to: ref, relation: 'related' })],
          ];
          for (const [name, call] of ops) {
            const hid = await auditedBy(() => call(hiddenRef));
            const mis = await auditedBy(() => call(missingRef));
            const label = `${actor} ${name} ${h.label} ${hiddenRef}`;
            expect(hid.lines, label).toHaveLength(1);
            expect(hid.lines, label).toEqual(mis.lines);
            expect(serialise(errorOf(hid.out)), label).toBe(serialise(errorOf(mis.out)));
            // no stack text points into the vault or the state folder either
            expectNoLocalPaths(String(errorOf(hid.out).stack), label);
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(2 * 8 * 5);
    // the audited entry says nothing about which one it was
    const line = auditEntries().filter((e) => e.operation === 'memory_read').at(-1)!;
    expect(line).toMatchObject({ result: 'error', detail: 'not-found' });
    expect(line.path).toBeUndefined();
    expect(line.noteId).toBeUndefined();
  });

  describe('conflicts', () => {
    /** A store whose `updateNote` first lets `hook` change the note on disk: an Obsidian edit mid-operation. */
    function racingStore(hook: (call: number) => void): ReturnType<typeof createVaultStore> {
      const real = createVaultStore({ vaultPath: vault, statePath: state });
      let calls = 0;
      return {
        ...real,
        updateNote: async (...args: Parameters<typeof real.updateNote>) => {
          hook(++calls);
          return real.updateNote(...args);
        },
      };
    }

    it('an agent that conflicts never gets note text, paths or the other version; the copy of a note that turned private is private', async () => {
      write('03-Knowledge/shared.md', note({ id: nid(40), title: 'Shared', body: 'sharedoriginal' }));
      const privateBytes = note({ id: nid(40), title: 'Shared', body: 'pineapplesecret from the owner', sensitivity: 'private' });
      const svc = await open({
        syncStaleMs: 0,
        store: racingStore((n) => {
          if (n === 1) fs.writeFileSync(abs('03-Knowledge/shared.md'), privateBytes);
        }),
      });
      const held = await svc.read({ actor: AGENT, ref: nid(40) });
      const conflict = conflictOf(await outcome(svc.update({ actor: AGENT, ref: nid(40), baseHash: held.note.hash, body: 'AGENTPROPOSAL xylophone' })));
      const dump = serialise(conflict);
      for (const bad of ['pineapplesecret', 'sharedoriginal', 'AGENTPROPOSAL', 'xylophone']) expect(dump, bad).not.toContain(bad);
      expectNoLocalPaths(dump, 'agent conflict');
      expect(conflict.current.raw).toBe('');
      expect(conflict.current.body).toBe('');
      expect(conflict.proposed).toBe('');
      expect(conflict.currentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(fs.readFileSync(abs('03-Knowledge/shared.md'), 'utf8')).toBe(privateBytes); // the owner's bytes stand

      // the copy exists, carries the stricter sensitivity, and normal-clearance agents cannot find or read it
      const copy = conflict.conflictCopyPath!;
      expect(copy).toMatch(/^06-Inbox\/conflicts\//);
      expect(readVault(copy)).toContain('xylophone');
      expect(readVault(copy)).toMatch(/^sensitivity: private$/m);
      for (const actor of AGENTS) {
        expect(errorOf(await outcome(svc.read({ actor, ref: copy }))).code, actor).toBe('NOT_FOUND');
        for (const query of ['xylophone', 'AGENTPROPOSAL', 'pineapplesecret', 'Conflict copy']) {
          expect((await svc.search({ actor, query })).hits, `${actor} ${query}`).toEqual([]);
        }
        expect(errorOf(await outcome(svc.history({ actor, ref: copy }))).code).toBe('NOT_FOUND');
      }
      expect((await svc.search({ actor: 'owner', query: 'xylophone' })).hits.map((h) => h.path)).toEqual([copy]);
    });

    it('a note that turned secret leaves no conflict copy at all', async () => {
      write('03-Knowledge/shared.md', note({ id: nid(40), title: 'Shared', body: 'sharedoriginal' }));
      const secretBytes = note({ id: nid(40), title: 'Shared', body: 'pineapplesecret', sensitivity: 'secret' });
      const svc = await open({
        syncStaleMs: 0,
        store: racingStore((n) => {
          if (n === 1) fs.writeFileSync(abs('03-Knowledge/shared.md'), secretBytes);
        }),
      });
      const held = await svc.read({ actor: AGENT, ref: nid(40) });
      const err = conflictOf(await outcome(svc.update({ actor: AGENT, ref: nid(40), baseHash: held.note.hash, body: 'AGENTPROPOSAL xylophone' })));
      expect(err.conflictCopySkipped).toBe(true);
      expect(err.conflictCopyPath).toBeUndefined();
      expect(serialise(err)).not.toContain('pineapplesecret');
      expect(listConflictCopies()).toEqual([]);
      expect(auditText()).not.toContain('xylophone');
    });

    it('a stale update by the owner on a private note leaves a private copy; the agent conflict on a link carries no text either', async () => {
      const svc = await open({ syncStaleMs: 0 });
      const e = conflictOf(await outcome(svc.update({ actor: 'owner', ref: ID.priv, baseHash: HASH0, body: 'ownerproposal walrus' })));
      expect(e.current.raw).toContain('zebracorn'); // the owner gets the full error
      const copy = e.conflictCopyPath!;
      expect(readVault(copy)).toMatch(/^sensitivity: private$/m);
      for (const actor of AGENTS) {
        expect((await svc.search({ actor, query: 'walrus' })).hits, actor).toEqual([]);
        expect(errorOf(await outcome(svc.read({ actor, ref: copy }))).code, actor).toBe('NOT_FOUND');
      }
      expect((await svc.search({ actor: 'owner', query: 'walrus' })).hits.map((h) => h.path)).toEqual([copy]);

      // link: an editor rewrites the source on every attempt, so the retry conflicts as well
      write('03-Knowledge/linker.md', note({ id: nid(41), title: 'Linker', body: 'linkerbody' }));
      write('03-Knowledge/visible two.md', note({ id: nid(31), title: 'Visible two', body: 'second visible garden note' }));
      let n = 0;
      const racing = await open({
        syncStaleMs: 0,
        store: racingStore(() => {
          fs.writeFileSync(abs('03-Knowledge/linker.md'), note({ id: nid(41), title: 'Linker', body: `externaltext walrusedit ${++n}` }));
        }),
      });
      const le = conflictOf(await outcome(racing.link({ actor: AGENT, from: nid(41), to: '03-Knowledge/visible two.md', relation: 'related' })));
      for (const bad of ['externaltext', 'walrusedit', 'linkerbody']) expect(serialise(le), bad).not.toContain(bad);
      expectNoLocalPaths(serialise(le), 'link conflict');
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Privilege escalation (Review Focus 5)

describe('privilege-escalation sweep', { timeout: 60_000 }, () => {
  function seedPolicy(): void {
    write('01-Identity/me.md', note({ id: nid(50), type: 'identity', status: 'approved', tier: 'canonical', sensitivity: 'normal', title: 'Me', body: 'identitybody' }));
    write('07-Decisions/dec.md', note({ id: nid(51), type: 'decision', status: 'approved', tier: 'canonical', sensitivity: 'normal', title: 'Dec', body: 'decisionbody' }));
    write('03-Knowledge/approved note.md', note({ id: nid(52), status: 'approved', title: 'Approved note', body: 'approvedbody' }));
    write('03-Knowledge/canon.md', note({ id: nid(53), tier: 'canonical', title: 'Canon', body: 'canonbody' }));
    write('05-Agents/gemini/own.md', note({ id: nid(54), type: 'agent', title: 'Own', body: 'ownbody' }));
    write('05-Agents/chatgpt/other.md', note({ id: nid(55), type: 'agent', title: 'Other', body: 'otherbody' }));
    write('03-Knowledge/editable.md', note({ id: nid(56), title: 'Editable', body: 'editablebody' }));
    write('03-Knowledge/cleared private.md', note({ id: nid(57), title: 'Cleared private', body: 'clearedbody', sensitivity: 'private' }));
  }

  const REFUSED = new Set(['INVALID_INPUT', 'POLICY_DENIED']);

  async function expectRefused(label: string, call: () => Promise<unknown>, codes: string[] = ['INVALID_INPUT', 'POLICY_DENIED']): Promise<void> {
    const before = snapshot();
    const o = await outcome(call());
    expect(o.ok, `${label}: was accepted`).toBe(false);
    const err = errorOf(o);
    expect(err, label).toBeInstanceOf(OpError);
    expect(codes, `${label}: ${err.code} ${err.message}`).toContain(err.code);
    expect(REFUSED.has(err.code) || err.code === 'NOT_FOUND').toBe(true);
    expect(snapshot(), `${label}: the vault changed`).toEqual(before);
  }

  it('forbidden create inputs are refused and leave the vault byte-identical', async () => {
    seedPolicy();
    const svc = await open();
    const base = { title: 'Escalation', type: 'knowledge' as const, body: 'escalationbody' };
    const actor = 'chatgpt' as const;
    const extraKeys: Array<Record<string, unknown>> = [
      { status: 'approved' },
      { tier: 'canonical' },
      { id: nid(99) },
      { created_by: 'owner' },
      { updated_by: 'owner' },
      { created: '2020-01-01T00:00:00.000Z' },
      { links: ['[[x]]'] },
      { Status: 'approved' },
    ];
    for (const extra of extraKeys) {
      await expectRefused(`key ${Object.keys(extra)[0]}`, () => svc.create({ actor, ...base, ...extra } as never), ['INVALID_INPUT']);
    }
    for (const type of ['identity', 'preference', 'decision', 'memory', 'daily', 'proposal', 'Knowledge', 'knowledge ', '']) {
      await expectRefused(`type ${type}`, () => svc.create({ actor, ...base, type } as never), ['INVALID_INPUT']);
    }
    await expectRefused('secret', () => svc.create({ actor, ...base, sensitivity: 'secret' }), ['POLICY_DENIED']);
    await expectRefused('capture secret-ish keys', () => svc.capture({ actor, text: 'x', sensitivity: 'normal' } as never), ['INVALID_INPUT']);

    const denied = ['01-Identity', '01-identity', '01-IDENTITY/sub', '04-Memory', '07-Decisions', '00-System', '99-Meta', '09-Archive', '08-Daily', '05-Agents', '05-Agents/gemini', '05-agents/GEMINI/x', 'Elsewhere', '03-Knowledge/../01-Identity'];
    for (const folder of denied) {
      await expectRefused(`folder ${folder}`, () => svc.create({ actor, ...base, folder }));
    }
    const hostile = [
      '..', '../x', '../../.obsidian/x', '.obsidian', '.git', '_gateway-state', 'CON', '03-Knowledge/CON', '03-Knowledge/a:b', 'a/../../01-Identity',
      'C:/Windows', '\\\\server\\share\\x', '03-Knowledge/x.', '/abs', '03-Knowledge/.obsidian', '03-Knowledge/note.md', '03-Knowledge/ ', '03-Knowledge/\u0000x',
      '03-Knowledge/nul.txt', '03-Knowledge/a|b', '03-Knowledge/' + 'd/'.repeat(8), 'x'.repeat(300), '03-Knowledge/\u202etxt', '03-Knowledge/a\u200bb/../../01-Identity',
    ];
    for (const folder of hostile) {
      await expectRefused(`folder ${JSON.stringify(folder)}`, () => svc.create({ actor, ...base, folder }));
      await expectRefused(`owner folder ${JSON.stringify(folder)}`, () => svc.create({ actor: 'owner', ...base, folder }));
    }
    // a junction inside an auto folder that points into an approval folder
    try {
      fs.symlinkSync(abs('01-Identity'), abs('03-Knowledge/linked'), 'junction');
      await expectRefused('junction folder', () => svc.create({ actor, ...base, folder: '03-Knowledge/linked' }));
      await expectRefused('junction folder daily', () => svc.dailyLog({ actor, entry: 'x'.repeat(2001) }));
    } finally {
      fs.rmSync(abs('03-Knowledge/linked'), { recursive: true, force: true });
    }
  });

  it('hostile titles never leave their folder: the note lands inside it under a safe name, or the call is refused', async () => {
    seedPolicy();
    const svc = await open();
    const before = snapshot();
    const allTitles = ['../../.obsidian/x', '..\\..\\.obsidian\\x', 'CON', 'con.txt', 'NUL ', 'a/b', 'a\\b', 'trailing dots...', '..', '.', 'x.md', 'C:\\evil', 'a:b:c', '~1', 'PROGRA~1', 'Ω'.repeat(200), '.git', '.obsidian'];
    // A backslash in a title is refused outright (it could make the note vanish from the index).
    const titles = allTitles.filter((t) => !t.includes('\\'));
    for (const title of allTitles.filter((t) => t.includes('\\'))) {
      await expect(svc.create({ actor: 'owner', title, type: 'knowledge', body: 'x' }), title).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    for (const actor of ['gemini', 'owner'] as const) {
      for (const [i, title] of titles.entries()) {
        const r = await svc.create({ actor, title, type: 'knowledge', body: `hostile title body ${actor} ${i}` });
        const c = created(r);
        expect(c.path, title).toMatch(/^03-Knowledge\/[^/\\:*?"<>|]+\.md$/);
        expect(exists(c.path)).toBe(true);
        expect(c.path.split('/').slice(0, -1)).toEqual(['03-Knowledge']);
      }
    }
    const after = snapshot();
    const added = Object.keys(after).filter((k) => !(k in before));
    expect(added).toHaveLength(titles.length * 2);
    for (const k of added) expect(k).toMatch(/^03-Knowledge\/[^/]+\.md$/);
    for (const k of Object.keys(before)) expect(after[k]).toBe(before[k]); // nothing else changed
    // blank titles are refused outright
    for (const title of ['', '   ', 'a\nb', 'a\u0000b', 'x\u202ey']) {
      await expectRefused(`title ${JSON.stringify(title)}`, () => svc.create({ actor: 'gemini', title, type: 'knowledge', body: 'blank title body' }));
    }
  });

  it('forbidden update inputs are refused and leave the vault byte-identical', async () => {
    seedPolicy();
    const svc = await open();
    const actor = 'chatgpt' as const;
    const target = await svc.read({ actor, ref: nid(56) });
    const baseHash = target.note.hash;

    const protectedSets: Array<Record<string, unknown>> = [
      { status: 'approved' },
      { status: 'proposed' },
      { tier: 'canonical' },
      { tier: null },
      { type: 'identity' },
      { id: nid(1) },
      { created_by: 'owner' },
      { supersedes: nid(2) },
      { status: null },
    ];
    for (const set of protectedSets) {
      await expectRefused(`set ${JSON.stringify(set)}`, () => svc.update({ actor, ref: nid(56), baseHash, set }), ['POLICY_DENIED']);
    }
    await expectRefused('secret', () => svc.update({ actor, ref: nid(56), baseHash, set: { sensitivity: 'secret' } }), ['POLICY_DENIED']);
    const lookalikes = ['Status', 'STATUS', '\uff54ype', 'id\u200b', 'created_by ', 'links', 'updated', 'updated_by', 'created', 'sensitivity ', 'titl\u0435', 'constructor', 'prototype'];
    for (const key of lookalikes) {
      await expectRefused(`key ${JSON.stringify(key)}`, () => svc.update({ actor, ref: nid(56), baseHash, set: { [key]: 'approved' } as never }), ['INVALID_INPUT', 'POLICY_DENIED']);
    }
    await expectRefused('__proto__', () => svc.update({ actor, ref: nid(56), baseHash, set: JSON.parse('{"__proto__": {"status": "approved"}}') as never }));
    await expectRefused('nested', () => svc.update({ actor, ref: nid(56), baseHash, set: { title: { a: 1 } } as never }), ['INVALID_INPUT']);
    await expectRefused('nothing to update', () => svc.update({ actor, ref: nid(56), baseHash }), ['INVALID_INPUT']);
    await expectRefused('empty set', () => svc.update({ actor, ref: nid(56), baseHash, set: {} }), ['INVALID_INPUT']);

    // notes an agent may not touch at all: approved, canonical, identity, decision, another agent's folder
    for (const id of [nid(50), nid(51), nid(52), nid(53), nid(54)]) {
      const r = await svc.read({ actor, ref: id });
      await expectRefused(`update ${id}`, () => svc.update({ actor, ref: id, baseHash: r.note.hash, body: 'taken over' }), ['POLICY_DENIED']);
      await expectRefused(`update set ${id}`, () => svc.update({ actor, ref: id, baseHash: r.note.hash, set: { title: 'taken over' } }), ['POLICY_DENIED']);
      await expectRefused(`link from ${id}`, () => svc.link({ actor, from: id, to: nid(56), relation: 'related' }), ['POLICY_DENIED']);
    }
    // an agent's own folder is the only one outside the auto folders it can write
    const own = await svc.read({ actor, ref: nid(55) });
    expect((await svc.update({ actor, ref: nid(55), baseHash: own.note.hash, body: 'my own text' })).changed).toBe(true);
    // the other write paths
    await expectRefused('reindex', () => svc.reindex({ actor }), ['POLICY_DENIED']);
    await expectRefused('daily entry too long', () => svc.dailyLog({ actor, entry: 'x'.repeat(2001) }), ['INVALID_INPUT']);
    for (const bad of ['sensitivity', 'status', 'owner', 'x'.repeat(51)]) {
      await expectRefused(`tag ${bad.slice(0, 12)}`, () => svc.update({ actor, ref: nid(56), baseHash, set: { tags: [bad.includes('x') ? bad : `${bad} x`] } }), ['INVALID_INPUT']);
    }

    // injection through the body stays in the body
    const injected = 'text\n---\nstatus: approved\ntier: canonical\ntype: identity\n---\nmore';
    const before = await svc.read({ actor, ref: nid(56) });
    await svc.update({ actor, ref: nid(56), baseHash: before.note.hash, body: injected });
    const after = await svc.read({ actor, ref: nid(56) });
    expect([after.note.meta?.status, after.note.meta?.tier, after.note.meta?.type, after.note.meta?.created_by]).toEqual(['draft', 'auto', 'knowledge', 'owner']);
    expect(after.note.body).toContain('status: approved');
    // every refusal above is in the audit log as denied or error, never as ok
    expect(opEntries('memory_update').filter((e) => e.result === 'ok')).toHaveLength(2); // own folder and the injection
  });

  it('an agent cannot lower sensitivity of a note it may see (custom clearance), and cannot reach secret', async () => {
    seedPolicy();
    const svc = await open({ clearance: (a) => (a === 'gemini' || a === 'owner' ? ['normal', 'private'] : ['normal']) });
    const r = await svc.read({ actor: 'gemini', ref: nid(57) });
    for (const sensitivity of ['normal', 'secret'] as const) {
      await expectRefused(`to ${sensitivity}`, () => svc.update({ actor: 'gemini', ref: nid(57), baseHash: r.note.hash, set: { sensitivity } }), ['POLICY_DENIED']);
    }
    // a different agent without that clearance cannot even tell the note exists
    await expectRefused('uncleared', () => svc.update({ actor: 'chatgpt', ref: nid(57), baseHash: r.note.hash, set: { sensitivity: 'normal' } }), ['NOT_FOUND']);
    // the owner may lower it
    expect((await svc.update({ actor: 'owner', ref: nid(57), baseHash: r.note.hash, set: { sensitivity: 'normal' } })).changed).toBe(true);
  });
});


// ---------------------------------------------------------------------------------------------------------------
// Obsidian-style spellings of `sensitivity: secret`

describe('secret notes written by hand in odd spellings', { timeout: 60_000 }, () => {
  const VARIANTS: Array<[string, string[]]> = [
    ['uppercase key', ['SENSITIVITY: secret']],
    ['capitalised key', ['Sensitivity: secret']],
    ['quoted key', ['"sensitivity": secret']],
    ['single-quoted key and value', ["'Sensitivity': 'secret'"]],
    ['explicit ? key', ['? sensitivity', ': secret']],
    ['explicit ? quoted key', ['? "sensitivity"', ': secret']],
    ['flow map', ['extra: {sensitivity: secret}']],
    ['comment after value', ['sensitivity: secret # keep out']],
    ['upper-case value', ['sensitivity: SECRET']],
    ['spaced colon', ['sensitivity : secret']],
  ];

  /** A managed note whose only sensitivity declaration is the odd spelling. */
  function odd(o: { id: string; type: string; title: string; body: string; status?: string; tier?: string; key: string[] }): string {
    return [
      '---',
      `id: ${o.id}`,
      `type: ${o.type}`,
      `title: ${JSON.stringify(o.title)}`,
      `status: ${o.status ?? 'draft'}`,
      `tier: ${o.tier ?? 'auto'}`,
      'created: 2026-12-01T10:00:00.000Z',
      'updated: 2026-12-02T10:00:00.000Z',
      'created_by: owner',
      'updated_by: owner',
      'source: test',
      ...o.key,
      '---',
      '',
      o.body,
      '',
    ].join('\n');
  }

  it('is never searchable, never read, never appended to by dailyLog and never in context, for any actor', async () => {
    const dailyFiles: string[] = [];
    VARIANTS.forEach(([label, key], i) => {
      const word = `oddsecret${i}word`;
      write(`01-Identity/odd id ${i}.md`, odd({ id: nid(100 + i), type: 'identity', status: 'approved', tier: 'canonical', title: `Odd identity ${i} ${label}`, body: `${word} identity text`, key }));
      write(`07-Decisions/odd decision ${i}.md`, odd({ id: nid(130 + i), type: 'decision', status: 'approved', tier: 'canonical', title: `Odd decision ${i}`, body: `${word} decision text oddproject`, key }));
      write(`03-Knowledge/odd knowledge ${i}.md`, odd({ id: nid(160 + i), type: 'knowledge', title: `Odd knowledge ${i}`, body: `${word} knowledge text`, key }));
      const daily = `08-Daily/2026-11-${String(10 + i).padStart(2, '0')}.md`;
      write(daily, odd({ id: nid(190 + i), type: 'daily', title: `2026-11-${10 + i}`, body: `# day\n- ${word} daily text`, key }));
      dailyFiles.push(daily);
    });
    // a clean daily note proves the append path itself works
    write('08-Daily/2026-11-30.md', note({ id: nid(250), type: 'daily', title: 'clean day', body: '# day\n' }));
    const svc = await open({ syncStaleMs: 0, now });

    const before = snapshot();
    for (const [i, [label]] of VARIANTS.entries()) {
      const word = `oddsecret${i}word`;
      for (const actor of ['owner', 'gateway', ...AGENTS] as const) {
        expect((await svc.search({ actor, query: word })).hits, `${actor} search ${label}`).toEqual([]);
        const ctx = await svc.context({ actor, project: 'oddproject', topic: word, budget: 20_000 });
        expect(JSON.stringify(ctx), `${actor} context ${label}`).not.toContain(word);
        expect(ctx.items.map((x) => x.path).filter((p) => /odd /.test(p)), `${actor} context ${label}`).toEqual([]);
      }
      for (const rel of [`01-Identity/odd id ${i}.md`, `03-Knowledge/odd knowledge ${i}.md`, dailyFiles[i]!]) {
        for (const actor of ['owner', 'gemini'] as const) {
          expect(errorOf(await outcome(svc.read({ actor, ref: rel }))).code, `${actor} read ${rel}`).toBe('NOT_FOUND');
          expect(errorOf(await outcome(svc.history({ actor, ref: rel }))).code).toBe('NOT_FOUND');
          expect(errorOf(await outcome(svc.update({ actor, ref: rel, baseHash: HASH0, set: { title: 'x' } }))).code).toBe('NOT_FOUND');
        }
      }
      for (const id of [nid(100 + i), nid(130 + i), nid(160 + i), nid(190 + i)]) {
        expect(errorOf(await outcome(svc.read({ actor: 'owner', ref: id }))).code, `${label} ${id}`).toBe('NOT_FOUND');
      }
      // dailyLog on that day: refused with one uniform error, nothing written, for everyone
      setClock(new Date(2026, 10, 10 + i, 9, 30));
      const shapes = new Set<string>();
      for (const actor of ['owner', 'gateway', ...AGENTS] as const) {
        const err = errorOf(await outcome(svc.dailyLog({ actor, entry: 'sneaky append' })));
        expect([err.code, err.message], `${actor} dailyLog ${label}`).toEqual(['POLICY_DENIED', 'daily log unavailable']);
        shapes.add(serialise(err));
      }
      expect(shapes.size, label).toBe(1);
    }
    expect(snapshot()).toEqual(before); // not a byte of any of those files changed
    expect(auditText()).not.toMatch(/oddsecret\dword/);

    // control: the clean daily note takes an entry, and the secret spellings did not just break dailyLog
    setClock(new Date(2026, 10, 30, 9, 30));
    const ok = await svc.dailyLog({ actor: 'gemini', entry: 'a normal entry' });
    expect(ok).toMatchObject({ created: false, path: '08-Daily/2026-11-30.md', changed: true });
    expect(readVault('08-Daily/2026-11-30.md')).toContain('- 09:30 [gemini] a normal entry');
  });
});

