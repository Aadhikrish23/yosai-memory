import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFtsProvider } from '../src/search/fts.js';
import type { SearchProvider } from '../src/search/types.js';
import { createVaultStore } from '../src/storage/vault-store.js';
import { ensureVaultGit } from '../src/vault/git.js';
import {
  caught,
  created,
  errorShape,
  exists,
  ID,
  managed,
  open,
  opEntries,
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

describe('MemoryService dailyLog', () => {
  it("dailyLog creates today's note on first call, appends on the next, keeps a CRLF daily note CRLF, and two parallel calls both land", async () => {
    let now = new Date(2026, 11, 6, 9, 5);
    const s = await open({ now: () => now, syncStaleMs: 60_000 });

    const first = await s.dailyLog({ actor: 'chatgpt', entry: 'Started the sprint' });
    expect(first.created).toBe(true);
    expect(first.path).toBe('08-Daily/2026-12-06.md');
    const store = createVaultStore({ vaultPath: vault, statePath: state });
    const note = await store.readNote(first.path);
    expect(note.meta).toMatchObject({ type: 'daily', status: 'draft', tier: 'auto', created_by: 'chatgpt', title: '2026-12-06' });
    expect(note.body).toContain('- 09:05 [chatgpt] Started the sprint\n');

    now = new Date(2026, 11, 6, 17, 45);
    const second = await s.dailyLog({ actor: 'gemini', entry: 'Line one\nLine two\r\n\r\nLine four' });
    expect(second.created).toBe(false);
    expect(second.changed).toBe(true);
    const body = (await store.readNote(first.path)).body;
    expect(body).toContain('- 09:05 [chatgpt] Started the sprint\n- 17:45 [gemini] Line one\n  Line two\n\n  Line four\n');
    expect(body.indexOf('09:05')).toBeLessThan(body.indexOf('17:45'));
    // Indexed at once.
    expect((await s.search({ actor: 'chatgpt', query: 'sprint' })).hits.map((h) => h.path)).toEqual([first.path]);

    // A CRLF daily note written by Obsidian stays CRLF.
    write('08-Daily/2026-12-07.md', managed({ id: ID.crlf, type: 'daily', title: '2026-12-07', body: '# 2026-12-07', eol: '\r\n' }));
    now = new Date(2026, 11, 7, 7, 0);
    const crlf = await s.dailyLog({ actor: 'chatgpt', entry: 'multi\nline' });
    expect(crlf.created).toBe(false);
    const text = read('08-Daily/2026-12-07.md');
    expect(text).toContain('- 07:00 [chatgpt] multi\r\n  line\r\n');
    expect(text.replace(/\r\n/g, '')).not.toContain('\n');

    // Two parallel calls on a new day: one creates, the other appends after losing the race.
    now = new Date(2026, 11, 8, 23, 59);
    const both = await Promise.all([
      s.dailyLog({ actor: 'chatgpt', entry: 'parallel A' }),
      s.dailyLog({ actor: 'gemini', entry: 'parallel B' }),
    ]);
    expect(both.map((r) => r.created).sort()).toEqual([false, true]);
    const day3 = read('08-Daily/2026-12-08.md');
    expect(day3).toContain('- 23:59 [chatgpt] parallel A');
    expect(day3).toContain('- 23:59 [gemini] parallel B');
  });

  it('dailyLog is the only way for an agent into 08-Daily, refuses oversized entries, and never lets an entry break the front matter', async () => {
    const now = new Date(2026, 0, 2, 3, 4);
    const s = await open({ now: () => now });
    expect((await caught(s.create({ actor: 'chatgpt', title: '2026-01-02', type: 'knowledge', body: 'x', folder: '08-Daily' }))).code).toBe(
      'POLICY_DENIED',
    );
    for (const entry of ['', '   ', 'x'.repeat(2001)]) {
      expect((await caught(s.dailyLog({ actor: 'chatgpt', entry }))).code).toBe('INVALID_INPUT');
    }
    expect((await caught(s.dailyLog({ actor: 'chatgpt', entry: 'x', date: '2020-01-01' } as never))).code).toBe('INVALID_INPUT');
    expect(exists('08-Daily/2026-01-02.md')).toBe(false);

    const r = await s.dailyLog({ actor: 'chatgpt', entry: 'x'.repeat(1900) + '\n---\nid: mem-evil\n---' });
    expect(r.created).toBe(true);
    const note = await createVaultStore({ vaultPath: vault, statePath: state }).readNote(r.path);
    expect(note.meta?.type).toBe('daily');
    expect(note.body).toContain('\n  ---\n  id: mem-evil\n  ---\n');
    expect(r.path).toBe('08-Daily/2026-01-02.md');
  });

  it('eight parallel daily log calls on a new day all land, exactly one creates the note', async () => {
    const s = await open({ now: () => new Date(2026, 2, 3, 4, 5) });
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => s.dailyLog({ actor: i % 2 === 0 ? 'chatgpt' : 'gemini', entry: `stress entry ${i}` })),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const text = read('08-Daily/2026-03-03.md');
    for (let i = 0; i < 8; i++) expect(text).toContain(`] stress entry ${i}
`);
  });

  it('dailyLog refuses one uniform way for a daily note it may not append to, and writes nothing', async () => {
    const day = (d: number): Date => new Date(2026, 4, d, 12, 0);
    const daily = (o: Partial<Parameters<typeof managed>[0]> & { extra?: string[] }): string => {
      const text = managed({ id: 'mem-66666666-6666-4666-8666-666666666666', type: 'daily', title: 'd', body: 'my private diary words', ...o });
      return o.extra ? text.replace('source: test', ['source: test', ...o.extra].join('\n')) : text;
    };
    write('08-Daily/2026-05-01.md', 'my private diary words\n'); // unmanaged
    write('08-Daily/2026-05-02.md', daily({ sensitivity: 'secret' }));
    write('08-Daily/2026-05-03.md', daily({ sensitivity: 'private' }));
    write('08-Daily/2026-05-04.md', daily({ type: 'knowledge' }));
    write('08-Daily/2026-05-05.md', daily({}).replace('tier: auto', 'tier: canonical'));
    write('08-Daily/2026-05-06.md', daily({}).replace('status: draft', 'status: approved'));
    write('08-Daily/2026-05-07.md', daily({}).replace('status: draft', 'status: archived'));
    let now = day(1);
    const s = await open({ now: () => now });
    const before = snapshot();
    const shapes: string[] = [];
    for (let d = 1; d <= 7; d++) {
      now = day(d);
      const err = await caught(s.dailyLog({ actor: 'chatgpt', entry: 'hello' }));
      shapes.push(JSON.stringify(errorShape(err)));
      expect(err.code).toBe('POLICY_DENIED');
      expect(err.message).toBe('daily log unavailable');
    }
    expect(new Set(shapes).size).toBe(1);
    expect(shapes[0]).not.toMatch(/mem-|diary|[0-9a-f]{64}|2026/);
    expect(snapshot()).toEqual(before);
    const denied = opEntries('memory_daily_log');
    expect(denied).toHaveLength(7);
    for (const e of denied) expect(e).toEqual({ ...denied[0], ts: e.ts });

    // The owner may append to a daily note it can see (private), never to a secret one.
    now = day(3);
    expect((await s.dailyLog({ actor: 'owner', entry: 'owner line' })).created).toBe(false);
    expect(read('08-Daily/2026-05-03.md')).toContain('[owner] owner line');
    now = day(2);
    expect((await caught(s.dailyLog({ actor: 'owner', entry: 'x' }))).message).toBe('daily log unavailable');
    now = day(4);
    expect((await caught(s.dailyLog({ actor: 'gateway', entry: 'x' }))).message).toBe('daily log unavailable');
  });

  it('create and append return the same result keys', async () => {
    const s = await open({ now: () => new Date(2026, 6, 1, 1, 1) });
    const a = await s.dailyLog({ actor: 'chatgpt', entry: 'one' });
    const b = await s.dailyLog({ actor: 'gemini', entry: 'two' });
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
    expect(Object.keys(a).sort()).toEqual(['changed', 'commit', 'created', 'gitNote', 'hashAfter', 'noteId', 'path']);
  });

  it('an index failure during dailyLog does not fail it and is audited as index-stale', async () => {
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
        if (n.path.startsWith('08-Daily/')) throw new Error('disk full');
        return real.upsert(n, b);
      },
      remove: (p) => real.remove(p),
      manifest: () => real.manifest(),
      clear: () => real.clear(),
      close: () => real.close(),
    };
    const s = await open({ provider: flaky, now: () => new Date(2026, 6, 2, 1, 1) });
    const r = await s.dailyLog({ actor: 'chatgpt', entry: 'stale entry' });
    expect(exists(r.path)).toBe(true);
    expect(opEntries('memory_daily_log').at(-1)).toMatchObject({ result: 'ok', detail: 'index-stale', path: r.path });
  });
});

describe('dailyLog fix round 2', () => {
  it('a daily note the index would treat as secret or unmanaged is refused like any other', async () => {
    const day = (d: number): Date => new Date(2026, 8, d, 12, 0);
    const base = managed({ id: 'mem-66666666-6666-4666-8666-666666666666', type: 'daily', title: 'd', body: 'diary words' });
    const withLine = (line: string): string => base.replace('source: test', `source: test\n${line}`);
    write('08-Daily/2026-09-01.md', withLine('SENSITIVITY: secret'));
    write('08-Daily/2026-09-02.md', withLine("'Sensitivity': secret"));
    write('08-Daily/2026-09-03.md', withLine('sensitivity: normal\nSensitivity: secret').replace('sensitivity: normal\n', 'sensitivity: normal\n'));
    write('08-Daily/2026-09-04.md', withLine('extra: {sensitivity: secret}'));
    write('08-Daily/2026-09-05.md', withLine(`tags2: [${Array.from({ length: 4000 }, (_, i) => `tag${i}`).join(', ')}]`));
    let now = day(1);
    const s = await open({ now: () => now });
    const before = snapshot();
    const shapes = new Set<string>();
    for (let d = 1; d <= 5; d++) {
      now = day(d);
      const err = await caught(s.dailyLog({ actor: 'chatgpt', entry: 'hello' }));
      expect(err.message, `day ${d}`).toBe('daily log unavailable');
      shapes.add(JSON.stringify(errorShape(err)));
    }
    expect(shapes.size).toBe(1);
    expect(snapshot()).toEqual(before);
    // The owner is cleared for private (the oversized, unparsed front matter counts as unmanaged) but never secret.
    now = day(5);
    expect((await s.dailyLog({ actor: 'owner', entry: 'owner ok' })).created).toBe(false);
    now = day(1);
    expect((await caught(s.dailyLog({ actor: 'owner', entry: 'x' }))).message).toBe('daily log unavailable');
  });
});

describe('git notes in results', () => {
  const KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    const cfg = path.join(tmp, 'empty gitconfig');
    fs.writeFileSync(cfg, '');
    process.env.GIT_CONFIG_GLOBAL = cfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_DIR;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('a failed commit gives a fixed git note without git text or paths, for agents and the owner', async () => {
    await ensureVaultGit(vault, { apply: true });
    fs.writeFileSync(path.join(vault, '.git', 'index.lock'), '');
    const s = await open({ now: () => new Date(2026, 9, 1, 9, 0) });
    const results: unknown[] = [];
    for (const actor of ['chatgpt', 'owner'] as const) {
      const c = created(await s.create({ actor, title: `Git ${actor}`, type: 'knowledge', body: `git body ${actor}` }));
      expect(c.write.gitNote).toBe('not committed');
      expect(c.write.commit).toBeUndefined();
      const cap = created(await s.capture({ actor, text: `git capture ${actor}` }));
      expect(cap.write.gitNote).toBe('not committed');
      const d = await s.dailyLog({ actor, entry: `git daily ${actor}` });
      expect(d.gitNote).toBe('not committed');
      expect(d.commit).toBeNull();
      results.push(c, cap, d);
    }
    const text = JSON.stringify(results);
    for (const bad of [vault, tmp, JSON.stringify(vault).slice(1, -1), 'index.lock', '.git', 'fatal']) expect(text).not.toContain(bad);
  });

  it('a successful commit is reported with its sha and no note', async () => {
    await ensureVaultGit(vault, { apply: true });
    const s = await open({ now: () => new Date(2026, 9, 2, 9, 0) });
    const c = created(await s.create({ actor: 'chatgpt', title: 'Committed', type: 'knowledge', body: 'committed body' }));
    expect(c.write.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(c.write.gitNote).toBeUndefined();
    const d = await s.dailyLog({ actor: 'chatgpt', entry: 'committed daily' });
    expect(d.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(d.gitNote).toBeNull();
  });
});
