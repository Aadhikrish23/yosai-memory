import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { computeFindings, type FindingsContext, type FindingsInput } from '../src/ops/findings.js';
import { defaultClearance } from '../src/ops/access.js';
import { MAX_SIMILARITY_CANDIDATES } from '../src/ops/limits.js';
import { createFtsProvider } from '../src/search/fts.js';
import { createIndexer, type Indexer } from '../src/search/indexer.js';
import type { SearchProvider } from '../src/search/types.js';
import { createVaultStore, type VaultStore } from '../src/storage/vault-store.js';
import { read, state, useServiceFixture, vault, write } from './helpers/service-fixture.js';

useServiceFixture();

const AGENT: ActorId = 'chatgpt';

interface Env {
  ctx: FindingsContext;
  store: VaultStore;
  provider: SearchProvider;
  indexer: Indexer;
  /** When false the index is not synced before a check, so rows can be stale. */
  autoSync: { value: boolean };
}

const opened: SearchProvider[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const p of opened.splice(0)) await p.close();
});

async function env(): Promise<Env> {
  const store = createVaultStore({ vaultPath: vault, statePath: state });
  const provider = await createFtsProvider(path.join(state, 'index', 'search.sqlite'));
  opened.push(provider);
  const indexer = createIndexer({ vaultPath: vault, provider });
  const autoSync = { value: true };
  const ctx: FindingsContext = {
    store,
    clearance: defaultClearance,
    index: {
      provider: () => provider,
      run: async (fn, opts) => {
        if (opts.sync && autoSync.value) await indexer.sync();
        return fn();
      },
    },
  };
  return { ctx, store, provider, indexer, autoSync };
}

let counter = 0;
function mid(): string {
  counter++;
  return `mem-${counter.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

interface Spec {
  id?: string;
  title?: string;
  body: string;
  status?: string;
  sensitivity?: string;
  subject?: string;
  attribute?: string;
  type?: string;
  createdBy?: string;
  updated?: string;
}

function noteText(o: Spec): string {
  const lines = [
    '---',
    `id: ${o.id ?? mid()}`,
    `type: ${o.type ?? 'knowledge'}`,
    `title: ${o.title ?? 'A title'}`,
    `status: ${o.status ?? 'draft'}`,
    'tier: auto',
    'created: 2026-12-01T10:00:00.000Z',
    `updated: ${o.updated ?? '2026-12-02T10:00:00.000Z'}`,
    `created_by: ${o.createdBy ?? 'owner'}`,
    'updated_by: owner',
    'source: test',
  ];
  if (o.sensitivity) lines.push(`sensitivity: ${o.sensitivity}`);
  if (o.subject !== undefined) lines.push(`subject: ${o.subject}`);
  if (o.attribute !== undefined) lines.push(`attribute: ${o.attribute}`);
  lines.push('---', '', o.body, '');
  return lines.join('\n');
}

function put(rel: string, o: Spec): string {
  write(rel, noteText(o));
  return rel;
}

function input(over: Partial<FindingsInput> & { body: string }): FindingsInput {
  return { actor: AGENT, title: 'Candidate', ...over };
}

const EMPTY = { duplicates: [], similar: [], contradictions: [] };

/** n distinct letter-only words (digits would count as numbers). */
function words(n: number, prefix = 'qq'): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
}

describe('computeFindings: what is found', () => {
  it('an exact duplicate of a visible note is a duplicate (case and spacing do not matter), not a similar note', async () => {
    const e = await env();
    const id = mid();
    put('03-Knowledge/dup.md', { id, body: 'Alice prefers green tea in the morning.' });
    const r = await computeFindings(e.ctx, input({ body: '  alice PREFERS green tea\nin the morning. ' }));
    expect(r).toEqual({ duplicates: [{ id, path: '03-Knowledge/dup.md' }], similar: [], contradictions: [] });
  });

  it('a 65% similar note is similar (with its similarity), not a duplicate', async () => {
    const e = await env();
    const base = words(30);
    const other = base.slice();
    other[8] = 'zzone';
    other[20] = 'zztwo';
    put('03-Knowledge/sim.md', { body: base.join(' ') });
    const r = await computeFindings(e.ctx, input({ body: other.join(' ') }));
    expect(r.duplicates).toEqual([]);
    expect(r.similar).toHaveLength(1);
    expect(r.similar[0]!.path).toBe('03-Knowledge/sim.md');
    expect(r.similar[0]!.similarity).toBeGreaterThanOrEqual(0.6);
    expect(r.similar[0]!.similarity).toBeLessThanOrEqual(0.7);
    expect(r.contradictions).toEqual([]);
  });

  it('an unrelated note gives no finding', async () => {
    const e = await env();
    put('03-Knowledge/other.md', { body: 'Quantum chromodynamics describes the strong interaction between quarks.' });
    expect(await computeFindings(e.ctx, input({ body: 'Alice prefers green tea in the morning.' }))).toEqual(EMPTY);
  });

  it('same subject and attribute with another body is a contradiction, found through case and space folding', async () => {
    const e = await env();
    const id = mid();
    put('03-Knowledge/colour.md', { id, body: 'Alice loves the colour blue.', subject: 'Alice', attribute: 'Favourite Colour', status: 'approved' });
    const r = await computeFindings(
      e.ctx,
      input({ body: 'Her preferred shade is a deep red.', title: 'Colour', subject: '  ALICE ', attribute: 'favourite   colour' }),
    );
    expect(r).toEqual({ duplicates: [], similar: [], contradictions: [{ id, path: '03-Knowledge/colour.md', reason: 'same-subject-attribute' }] });
  });

  it('a different attribute or subject is no contradiction', async () => {
    const e = await env();
    put('03-Knowledge/a.md', { body: 'Alice loves blue.', subject: 'Alice', attribute: 'Colour' });
    put('03-Knowledge/b.md', { body: 'Bob loves blue.', subject: 'Bob', attribute: 'Food' });
    const r = await computeFindings(e.ctx, input({ body: 'Totally different text about pizza.', subject: 'Alice', attribute: 'Food' }));
    expect(r).toEqual(EMPTY);
  });

  it('the subject comes from the file, not from the index row: a subject changed on disk is not a contradiction', async () => {
    const e = await env();
    put('03-Knowledge/a.md', { body: 'Alice loves blue.', subject: 'Alice', attribute: 'Colour' });
    await e.indexer.sync();
    put('03-Knowledge/a.md', { body: 'Alice loves blue.', subject: 'Someone else', attribute: 'Colour' });
    e.autoSync.value = false;
    const r = await computeFindings(e.ctx, input({ body: 'Her preferred shade is a deep red.', subject: 'Alice', attribute: 'Colour' }));
    expect(r.contradictions).toEqual([]);
  });

  it('numbers that differ in a text that is at least half the same are a contradiction', async () => {
    const e = await env();
    put('03-Knowledge/meet.md', { body: 'The weekly team meeting is at 5 pm in the main room' });
    const r = await computeFindings(e.ctx, input({ body: 'The weekly team meeting is at 6 pm in the main room' }));
    expect(r.contradictions).toEqual([{ id: expect.any(String), path: '03-Knowledge/meet.md', reason: 'numbers' }]);
    expect(r.similar).toEqual([]); // 0.54: contradicting, not yet similar
  });

  it('a negation that differs in a similar text is a contradiction', async () => {
    const e = await env();
    put('03-Knowledge/horror.md', { body: 'Alice likes horror movies and watches them every weekend night' });
    const r = await computeFindings(e.ctx, input({ body: 'Alice likes horror movies and watches them every weekend night not' }));
    expect(r.contradictions.map((c) => c.reason)).toEqual(['negation']);
    const n = await computeFindings(e.ctx, input({ body: "Alice likes horror movies and watches them every weekend night, doesn't she" }));
    expect(n.contradictions.map((c) => c.reason)).toEqual(['negation']);
  });

  it('archived, superseded and rejected notes are ignored (duplicate, similar and subject lookups)', async () => {
    const e = await env();
    for (const status of ['archived', 'superseded', 'rejected']) {
      put(`03-Knowledge/${status}.md`, { status, body: 'Alice prefers green tea in the morning.', subject: 'Alice', attribute: 'Drink' });
    }
    expect(
      await computeFindings(e.ctx, input({ body: 'Alice prefers green tea in the morning.', subject: 'Alice', attribute: 'Drink' })),
    ).toEqual(EMPTY);
    expect(await computeFindings(e.ctx, input({ body: 'Something else entirely', subject: 'Alice', attribute: 'Drink' }))).toEqual(EMPTY);
  });

  it('draft, proposed and approved notes count', async () => {
    const e = await env();
    const authors: Record<string, string> = { draft: 'chatgpt', proposed: 'claude-chat', approved: 'owner' }; // one author gets at most 2 slots
    for (const status of ['draft', 'proposed', 'approved']) {
      put(`03-Knowledge/${status}.md`, { status, body: `Alice drinks tea ${status}`, subject: 'Alice', attribute: 'Drink', createdBy: authors[status] });
    }
    const r = await computeFindings(e.ctx, input({ body: 'Completely different words here', subject: 'alice', attribute: 'drink' }));
    expect(r.contradictions.map((c) => c.path)).toEqual(['03-Knowledge/approved.md', '03-Knowledge/draft.md', '03-Knowledge/proposed.md']);
  });

  it('an empty or whitespace body never duplicates and is never similar, even with notes that have empty bodies', async () => {
    const e = await env();
    put('03-Knowledge/empty.md', { body: '' });
    put('03-Knowledge/blank.md', { body: '   ' });
    put('03-Knowledge/real.md', { body: 'Some real text here', subject: 'S', attribute: 'A' });
    for (const body of ['', '   \n\t ', '!!! ???']) {
      const r = await computeFindings(e.ctx, input({ body, title: 'Some real text here', subject: 'S', attribute: 'A' }));
      expect(r.duplicates).toEqual([]);
      expect(r.similar).toEqual([]);
      expect(r.contradictions).toEqual([]);
    }
  });

  it('very short bodies: equal ones duplicate, different ones do not', async () => {
    const e = await env();
    put('03-Knowledge/ok.md', { body: 'ok' });
    expect((await computeFindings(e.ctx, input({ body: 'OK', title: 'ok' }))).duplicates).toHaveLength(1);
    expect(await computeFindings(e.ctx, input({ body: 'no', title: 'ok' }))).toEqual(EMPTY);
  });

  it('identical titles with different bodies are no finding', async () => {
    const e = await env();
    put('03-Knowledge/t.md', { title: 'Weekly plan', body: 'Buy groceries and clean the garage on Saturday.' });
    expect(await computeFindings(e.ctx, input({ title: 'Weekly plan', body: 'Quarterly revenue forecast and hiring targets.' }))).toEqual(EMPTY);
  });

  it('CJK, Indic and emoji texts: duplicates by hash, similar by shingles', async () => {
    const e = await env();
    const cjk = '今日は天気がいい 散歩に行く 公園で遊ぶ 夕方に帰る 夜は早く寝る';
    const indic = 'यह एक परीक्षण वाक्य है जो काफी लंबा है और इसमें कई शब्द हैं ताकि तुलना हो सके';
    const emoji = '🍕 🍔 🍟 🌭 🥗 🍕 🍔 🍟 🌭 🥗';
    put('03-Knowledge/cjk.md', { body: cjk });
    put('03-Knowledge/indic.md', { body: indic });
    put('03-Knowledge/emoji.md', { body: emoji });
    expect((await computeFindings(e.ctx, input({ body: cjk }))).duplicates.map((d) => d.path)).toEqual(['03-Knowledge/cjk.md']);
    expect((await computeFindings(e.ctx, input({ body: indic }))).duplicates.map((d) => d.path)).toEqual(['03-Knowledge/indic.md']);
    expect((await computeFindings(e.ctx, input({ body: emoji }))).duplicates.map((d) => d.path)).toEqual(['03-Knowledge/emoji.md']);
    const nearCjk = await computeFindings(e.ctx, input({ body: '今日は天気がいい 散歩に行く 公園で遊ぶ 夕方に帰る 夜は遅く寝る' }));
    expect(nearCjk.similar.map((s) => s.path)).toEqual(['03-Knowledge/cjk.md']);
    const nearIndic = await computeFindings(e.ctx, input({ body: `${indic} बहुत` }));
    expect(nearIndic.similar.map((s) => s.path)).toEqual(['03-Knowledge/indic.md']);
  });

  it('results hold only ids, paths, similarity and reason: no titles, text or absolute paths', async () => {
    const e = await env();
    const base = words(30).join(' ');
    put('03-Knowledge/x.md', { title: 'Secretive Title Zebracorn', body: `${base} 5 weekly meeting`, subject: 'S', attribute: 'A' });
    const r = await computeFindings(e.ctx, input({ body: `${base} 6 weekly meeting`, subject: 'S', attribute: 'A' }));
    const text = JSON.stringify(r);
    expect(text).not.toMatch(/Zebracorn|weekly|meeting/);
    expect(text.toLowerCase()).not.toContain(vault.toLowerCase().replaceAll('\\', '\\\\'));
    expect(Object.keys(r).sort()).toEqual(['contradictions', 'duplicates', 'similar']);
    expect(Object.keys(r.similar[0]!).sort()).toEqual(['id', 'path', 'similarity']);
    expect(Object.keys(r.contradictions[0]!).sort()).toEqual(['id', 'path', 'reason']);
    expect(Object.keys(r.contradictions[0]!)).not.toContain('similarity');
  });
});

describe('computeFindings: order, self-exclusion', () => {
  it('orders by similarity descending, then path ascending; duplicates by path', async () => {
    const e = await env();
    const base = words(30);
    const near = base.slice();
    near[10] = 'zzone';
    const nearer = base.slice();
    nearer[29] = 'zztwo';
    put('03-Knowledge/b-near.md', { body: near.join(' ') });
    put('03-Knowledge/a-near.md', { body: near.join(' ') });
    put('03-Knowledge/c-nearer.md', { body: nearer.join(' ') });
    put('03-Knowledge/z-dup.md', { body: base.join(' ') });
    put('03-Knowledge/y-dup.md', { body: base.join(' ') });
    const r = await computeFindings(e.ctx, input({ body: base.join(' ') }));
    expect(r.duplicates.map((d) => d.path)).toEqual(['03-Knowledge/y-dup.md', '03-Knowledge/z-dup.md']);
    expect(r.similar.map((s) => s.path)).toEqual(['03-Knowledge/c-nearer.md', '03-Knowledge/a-near.md', '03-Knowledge/b-near.md']);
    const sims = r.similar.map((s) => s.similarity);
    expect([...sims].sort((a, b) => b - a)).toEqual(sims);
    expect(await computeFindings(e.ctx, input({ body: base.join(' ') }))).toEqual(r);
  });

  it('excludePath (any case) and excludeId leave the note itself out', async () => {
    const e = await env();
    const id = mid();
    put('03-Knowledge/self.md', { id, body: 'Alice prefers green tea in the morning.', subject: 'Alice', attribute: 'Drink' });
    const body = 'Alice prefers green tea in the morning.';
    expect((await computeFindings(e.ctx, input({ body }))).duplicates).toHaveLength(1);
    expect(await computeFindings(e.ctx, input({ body, excludePath: '03-Knowledge/self.md' }))).toEqual(EMPTY);
    expect(await computeFindings(e.ctx, input({ body, excludePath: '03-KNOWLEDGE/SELF.md' }))).toEqual(EMPTY);
    expect(await computeFindings(e.ctx, input({ body, excludeId: id }))).toEqual(EMPTY);
    const other = await computeFindings(e.ctx, input({ body: 'x y z', subject: 'Alice', attribute: 'Drink', excludeId: id }));
    expect(other).toEqual(EMPTY);
  });
});

describe('computeFindings: hidden notes are invisible', () => {
  const BODY = 'Alice prefers green tea in the morning with a little honey and lemon';
  const NEAR = 'Alice prefers green tea in the morning with a little honey and a lemon slice';

  function hiddenNotes(prefix: string, n: number): void {
    for (let i = 0; i < n; i++) {
      put(`03-Knowledge/${prefix}-private-${i}.md`, { sensitivity: 'private', body: i % 2 ? BODY : NEAR, subject: 'Alice', attribute: 'Drink', title: 'Alice tea' });
      put(`04-Memory/${prefix}-secret-${i}.md`, { sensitivity: 'secret', type: 'memory', body: i % 2 ? BODY : NEAR, subject: 'Alice', attribute: 'Drink', title: 'Alice tea' });
      write(`${prefix}-unmanaged-${i}.md`, `${i % 2 ? BODY : NEAR}\n`);
    }
  }

  it('a private, secret or unmanaged twin or same-subject note produces no finding for an agent', async () => {
    const e = await env();
    hiddenNotes('h', 1);
    const r = await computeFindings(e.ctx, input({ body: BODY, subject: 'Alice', attribute: 'Drink' }));
    expect(r).toEqual(EMPTY);
  });

  it('results for an agent are byte-equal with and without 30 hidden notes of each kind', async () => {
    const e = await env();
    put('03-Knowledge/visible-dup.md', { body: BODY, subject: 'Alice', attribute: 'Drink' });
    put('03-Knowledge/visible-near.md', { body: NEAR });
    put('03-Knowledge/visible-other.md', { body: 'Bob has another fact', subject: 'Alice', attribute: 'Drink' });
    const run = (): Promise<unknown> =>
      computeFindings(e.ctx, input({ body: BODY, title: 'Alice tea', subject: 'ALICE', attribute: 'drink' }));
    const before = JSON.stringify(await run());
    expect(before).toContain('visible-dup');
    hiddenNotes('hid', 30);
    const readSpy = vi.spyOn(e.store, 'readNote');
    const after = JSON.stringify(await run());
    expect(after).toBe(before);
    // No hidden file was even opened.
    expect(readSpy.mock.calls.map((c) => String(c[0])).filter((p) => /hid-|private\.md|secret|Welcome/.test(p))).toEqual([]);
  });

  it('the owner sees private and unmanaged notes (never secret ones)', async () => {
    const e = await env();
    put('03-Knowledge/p.md', { sensitivity: 'private', body: BODY });
    put('04-Memory/s.md', { sensitivity: 'secret', type: 'memory', body: BODY });
    write('hand.md', `${BODY}\n`);
    const r = await computeFindings(e.ctx, input({ actor: 'owner', body: BODY }));
    expect(r.duplicates.map((d) => d.path).sort()).toEqual(['03-Knowledge/p.md', 'hand.md']);
    expect(JSON.stringify(r)).not.toContain('s.md');
  });

  it('a visible row whose file became private on disk meanwhile is dropped (fresh re-check)', async () => {
    const e = await env();
    put('03-Knowledge/flip.md', { body: BODY, subject: 'Alice', attribute: 'Drink' });
    await e.indexer.sync();
    const r1 = await computeFindings(e.ctx, input({ body: BODY, subject: 'Alice', attribute: 'Drink' }));
    expect(r1.duplicates).toHaveLength(1);
    put('03-Knowledge/flip.md', { body: BODY, subject: 'Alice', attribute: 'Drink', sensitivity: 'private' });
    e.autoSync.value = false;
    expect(await computeFindings(e.ctx, input({ body: BODY, subject: 'Alice', attribute: 'Drink' }))).toEqual(EMPTY);
    // Secret on disk: also dropped, and so is a file whose front matter no longer parses (an unmanaged note is private).
    put('03-Knowledge/flip.md', { body: BODY, sensitivity: 'secret' });
    expect(await computeFindings(e.ctx, input({ body: BODY }))).toEqual(EMPTY);
    write('03-Knowledge/flip.md', `---\nnot: [valid\n---\n${BODY}\n`);
    expect(await computeFindings(e.ctx, input({ body: BODY }))).toEqual(EMPTY);
  });

  it('a row whose file was deleted between index and read is skipped without error', async () => {
    const e = await env();
    put('03-Knowledge/gone.md', { body: BODY });
    put('03-Knowledge/stays.md', { body: BODY });
    await e.indexer.sync();
    fs.rmSync(path.join(vault, '03-Knowledge', 'gone.md'));
    e.autoSync.value = false;
    const r = await computeFindings(e.ctx, input({ body: BODY }));
    expect(r.duplicates.map((d) => d.path)).toEqual(['03-Knowledge/stays.md']);
  });

  it('a file that became a duplicate-looking note with another body is judged by its bytes, not its row', async () => {
    const e = await env();
    put('03-Knowledge/changed.md', { body: BODY });
    await e.indexer.sync();
    put('03-Knowledge/changed.md', { body: 'Entirely different content now' });
    e.autoSync.value = false;
    expect(await computeFindings(e.ctx, input({ body: BODY }))).toEqual(EMPTY);
  });
});

describe('computeFindings: bounded work', () => {
  it('reads at most 10 candidates from disk however many notes match', async () => {
    const e = await env();
    for (let i = 0; i < 25; i++) put(`03-Knowledge/same-${String(i).padStart(2, '0')}.md`, { body: 'Alice prefers green tea', subject: 'Alice', attribute: 'Drink' });
    for (let i = 0; i < 25; i++) put(`03-Knowledge/near-${String(i).padStart(2, '0')}.md`, { body: `Alice prefers green tea number${i} and more words`, subject: 'Alice', attribute: 'Drink' });
    const spy = vi.spyOn(e.store, 'readNote');
    const r = await computeFindings(e.ctx, input({ body: 'Alice prefers green tea', subject: 'Alice', attribute: 'Drink' }));
    expect(spy.mock.calls.length).toBeLessThanOrEqual(MAX_SIMILARITY_CANDIDATES);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    expect(r.duplicates.length).toBeGreaterThan(0);
    expect(r.duplicates.length + r.similar.length + r.contradictions.length).toBeGreaterThan(0);
  });

  it('a 200 000 character body against a 200 000 character note completes in under 2 s', async () => {
    const e = await env();
    const big = 'alpha beta gamma delta epsilon '.repeat(6_400); // about 198 000 characters
    put('03-Knowledge/big.md', { body: big, subject: 'S', attribute: 'A' });
    put('03-Knowledge/big2.md', { body: `${big} extra`, subject: 'S', attribute: 'A' });
    const t0 = performance.now();
    const r = await computeFindings(e.ctx, input({ body: big.slice(0, 199_990), subject: 'S', attribute: 'A' }));
    const ms = performance.now() - t0;
    expect(ms, `took ${ms.toFixed(0)} ms`).toBeLessThan(2_000);
    expect(r.similar.length + r.duplicates.length).toBeGreaterThan(0);
  });

  it('hostile 200 000 character bodies (spaces, newlines, punctuation runs) are handled in under 2 s each', async () => {
    const e = await env();
    const N = 200_000;
    const hostile: Record<string, string> = {
      spaces: `head${' '.repeat(N)}tail`,
      newlines: `head${'\n'.repeat(N)}tail`,
      'space-newline': `head${' \n'.repeat(N / 2)}x`,
      punctuation: `head${'.'.repeat(N)}tail`,
      'punctuation and spaces': `a${'. '.repeat(N / 2)}b`,
      'dashes': `head${'-'.repeat(N)}tail`,
    };
    for (const [name, body] of Object.entries(hostile)) put(`03-Knowledge/h-${name.replaceAll(' ', '-')}.md`, { body: body.slice(0, 190_000) });
    for (const [name, body] of Object.entries(hostile)) {
      const t0 = performance.now();
      await computeFindings(e.ctx, input({ body, title: body.slice(0, 190_000), subject: body.slice(0, 150), attribute: 'x' }));
      const ms = performance.now() - t0;
      expect(ms, `${name} took ${ms.toFixed(0)} ms`).toBeLessThan(2_000);
    }
  });

  it('a note on disk is never modified', async () => {
    const e = await env();
    put('03-Knowledge/n.md', { body: 'Some stable text for the note here' });
    const before = read('03-Knowledge/n.md');
    await computeFindings(e.ctx, input({ body: 'Some stable text for the note here' }));
    expect(read('03-Knowledge/n.md')).toBe(before);
  });
});

describe('computeFindings: marks, starvation, dropped candidates (review I1, I2, M2, M5)', () => {
  const ZALGO = (base: string): string => `${base}${'\u0301'.repeat(10_000)}${'\u0323'.repeat(9_999)}`;

  it('a 20 000 character run of combining marks against 10 candidates finishes in well under 1.5 s', async () => {
    const e = await env();
    for (let i = 0; i < 10; i++) {
      put(`03-Knowledge/z-${i}.md`, { body: `${ZALGO('a')} variant${'x'.repeat(i)}`, subject: 'S', attribute: 'A' });
    }
    await e.indexer.sync();
    e.autoSync.value = false;
    const spy = vi.spyOn(e.store, 'readNote');
    const t0 = performance.now();
    const r = await computeFindings(e.ctx, input({ body: ZALGO('a'), title: ZALGO('a').slice(0, 200), subject: 'S', attribute: 'A' }));
    const ms = performance.now() - t0;
    expect(ms, `took ${ms.toFixed(0)} ms`).toBeLessThan(1_500);
    expect(spy.mock.calls.length).toBe(10);
    expect(r.duplicates.length + r.similar.length + r.contradictions.length).toBeGreaterThan(0);
  });

  it('valid texts give the same findings as before the mark cap (similarity, reason, order)', async () => {
    const e = await env();
    const id = mid();
    put('03-Knowledge/a.md', { id, body: 'Alice prefers green tea in the morning, not coffee. Version 2.5 costs 1,000 EUR.', status: 'approved' });
    const r = await computeFindings(
      e.ctx,
      input({ body: 'Alice prefers green tea in the morning, never coffee. Version 3.5 costs 1,000 EUR.' }),
    );
    expect(r).toEqual({ duplicates: [], similar: [], contradictions: [] });
    const r2 = await computeFindings(
      e.ctx,
      input({ body: 'Alice prefers green tea in the morning, not coffee. Version 3.5 costs 1,000 EUR.' }),
    );
    expect(r2.contradictions).toEqual([{ id, path: '03-Knowledge/a.md', reason: 'numbers' }]);
    expect(r2.similar).toEqual([{ id, path: '03-Knowledge/a.md', similarity: 0.647 }]);
  });

  it('an agent cannot push the owner\'s approved note out of the contradiction check with its own same-subject drafts', async () => {
    const e = await env();
    const ownerId = mid();
    put('03-Knowledge/owner-fact.md', {
      id: ownerId,
      body: 'Totally unrelated wording alpha',
      subject: 'Alice',
      attribute: 'Drink',
      status: 'approved',
      createdBy: 'owner',
      updated: '2026-12-01T10:00:00.000Z',
    });
    for (let i = 0; i < 4; i++) {
      put(`03-Knowledge/agent-copy-${i}.md`, {
        body: `Different junk phrase number${'x'.repeat(i + 1)} words`,
        subject: 'Alice',
        attribute: 'Drink',
        status: 'draft',
        createdBy: 'chatgpt',
        updated: `2026-12-0${3 + i}T10:00:00.000Z`,
      });
    }
    const r = await computeFindings(e.ctx, input({ body: 'Brand new claim zeta omega', subject: 'Alice', attribute: 'Drink' }));
    const paths = r.contradictions.map((c) => c.path);
    expect(paths).toContain('03-Knowledge/owner-fact.md');
    expect(paths.filter((p) => p.includes('agent-copy')).length).toBeLessThanOrEqual(2);
  });

  it('with only one author, no more than 2 of the 4 same-subject slots are used', async () => {
    const e = await env();
    for (let i = 0; i < 6; i++) {
      put(`03-Knowledge/solo-${i}.md`, { body: `Junk phrase q${'x'.repeat(i + 1)}`, subject: 'Alice', attribute: 'Drink', createdBy: 'chatgpt' });
    }
    const r = await computeFindings(e.ctx, input({ body: 'Brand new claim zeta omega', subject: 'Alice', attribute: 'Drink' }));
    expect(r.contradictions).toHaveLength(2);
  });

  it('approved notes come before drafts in the same-subject slots, even when the drafts are newer and from several authors', async () => {
    const e = await env();
    for (let i = 0; i < 3; i++) {
      put(`03-Knowledge/appr-${i}.md`, { body: `Approved wording k${'x'.repeat(i + 1)}`, subject: 'Alice', attribute: 'Drink', status: 'approved', createdBy: 'owner', updated: '2026-12-01T10:00:00.000Z' });
    }
    for (const [i, who] of ['chatgpt', 'claude-chat', 'gemini', 'chatgpt'].entries()) {
      put(`03-Knowledge/dr-${i}.md`, { body: `Draft wording m${'x'.repeat(i + 1)}`, subject: 'Alice', attribute: 'Drink', status: 'draft', createdBy: who, updated: `2026-12-0${5 + i}T10:00:00.000Z` });
    }
    const r = await computeFindings(e.ctx, input({ body: 'Brand new claim zeta omega', subject: 'Alice', attribute: 'Drink' }));
    const paths = r.contradictions.map((c) => c.path);
    // owner has 3 approved notes but only 2 slots; the remaining slots go to other authors
    expect(paths.filter((p) => p.includes('appr-'))).toHaveLength(2);
    expect(paths.length).toBe(4);
  });

  it('subject and attribute are matched without invisible characters (zero-width space), on the proposal and in the file', async () => {
    const e = await env();
    const id = mid();
    put('03-Knowledge/a.md', { id, body: 'Totally unrelated wording alpha', subject: 'Alice', attribute: 'Drink' });
    const r = await computeFindings(e.ctx, input({ body: 'Brand new claim zeta omega', subject: 'Alice\u200b', attribute: 'Dri\u00adnk\ufeff' }));
    expect(r.contradictions).toEqual([{ id, path: '03-Knowledge/a.md', reason: 'same-subject-attribute' }]);
    put('03-Knowledge/b.md', { id: mid(), body: 'Other unrelated wording beta', subject: 'Bob\u200b', attribute: 'Colour' });
    const r2 = await computeFindings(e.ctx, input({ body: 'Brand new claim zeta omega', subject: 'Bob', attribute: 'Colour' }));
    expect(r2.contradictions.map((c) => c.path)).toEqual(['03-Knowledge/b.md']);
  });

  it('candidates that are gone on disk do not use up the 10 read budget (up to 30 rows are looked at)', async () => {
    const e = await env();
    const BODYX = 'the quick brown fox jumps over the lazy dog near the river bank today';
    for (let i = 0; i < 12; i++) put(`03-Knowledge/a-gone-${String(i).padStart(2, '0')}.md`, { body: `${BODYX} gone${'x'.repeat(i + 1)}` });
    for (let i = 0; i < 3; i++) put(`03-Knowledge/z-live-${i}.md`, { body: `${BODYX} live${'x'.repeat(i + 1)}` });
    await e.indexer.sync();
    for (let i = 0; i < 12; i++) fs.rmSync(path.join(vault, '03-Knowledge', `a-gone-${String(i).padStart(2, '0')}.md`));
    e.autoSync.value = false;
    // Rows come in path order, so the 12 gone notes are first.
    e.ctx.index = {
      run: e.ctx.index.run,
      provider: () => ({
        ...e.provider,
        search: async (q) => (await e.provider.search(q)).sort((x, y) => (x.note.path < y.note.path ? -1 : 1)),
      }),
    };
    const spy = vi.spyOn(e.store, 'readNote');
    const r = await computeFindings(e.ctx, input({ body: BODYX }));
    expect(r.similar.map((s) => s.path)).toEqual(['03-Knowledge/z-live-0.md', '03-Knowledge/z-live-1.md', '03-Knowledge/z-live-2.md']);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(30);
  });

  it('never looks at more than 30 index rows, and never keeps more than 10 candidates', async () => {
    const e = await env();
    const BODYX = 'the quick brown fox jumps over the lazy dog near the river bank today';
    for (let i = 0; i < 40; i++) put(`03-Knowledge/n-${String(i).padStart(2, '0')}.md`, { body: `${BODYX} n${'x'.repeat(i + 1)}` });
    const spy = vi.spyOn(e.store, 'readNote');
    const r = await computeFindings(e.ctx, input({ body: BODYX }));
    expect(spy.mock.calls.length).toBe(10);
    expect(r.similar).toHaveLength(10);
  });
});
