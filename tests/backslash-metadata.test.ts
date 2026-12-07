/**
 * A backslash in a managed note's metadata can make the indexer's fail-closed line check (classify.ts, tier 1)
 * classify the note as secret, so it would silently vanish from search and read. create/update refuse a
 * backslash in title, source, subject, attribute and tags; capture replaces it with `/` in its derived title
 * and project tag (the body keeps its text; the body is never scanned).
 */
import { describe, expect, it } from 'vitest';
import { caught, created, managed, open, read, snapshot, useServiceFixture, write } from './helpers/service-fixture.js';

useServiceFixture();

const BS = String.fromCharCode(92);
const NOTE = 'mem-aaaaaaaa-0000-4000-8000-000000000001';
const REL = '03-Knowledge/plain.md';
const BAD_TITLE = `a, "b${BS}": c`;
const FIELDS = ['title', 'source', 'subject', 'attribute', 'tags'] as const;

function value(field: (typeof FIELDS)[number]): string | string[] {
  if (field === 'tags') return [`t{"a${BS}${BS}":_b`];
  return `x, "y${BS}": z`;
}

describe('create refuses a backslash in metadata', () => {
  for (const field of FIELDS) {
    it(`${field}: INVALID_INPUT, nothing written, the value is not echoed`, async () => {
      const svc = await open();
      const before = snapshot();
      const input = { actor: 'owner', title: 'Fine', type: 'knowledge', body: 'plain', [field]: value(field) } as Parameters<typeof svc.create>[0];
      const err = await caught(svc.create(input));
      expect(err.code).toBe('INVALID_INPUT');
      expect(JSON.stringify({ m: err.message, h: err.hint })).not.toContain(BS);
      expect(snapshot()).toEqual(before);
    });
  }
});

describe('update refuses a backslash in metadata', () => {
  for (const field of FIELDS) {
    it(`${field}: INVALID_INPUT and nothing is written`, async () => {
      write(REL, managed({ id: NOTE, title: 'Plain', body: 'plainword visible body' }));
      const svc = await open();
      const { note } = await svc.read({ actor: 'owner', ref: NOTE });
      const before = snapshot();
      const err = await caught(svc.update({ actor: 'owner', ref: NOTE, baseHash: note.hash, set: { [field]: value(field) } }));
      expect(err.code).toBe('INVALID_INPUT');
      expect(JSON.stringify({ m: err.message, h: err.hint })).not.toContain(BS);
      expect(snapshot()).toEqual(before);
    });
  }
});

describe('capture neutralises backslashes and stays findable', () => {
  it('first line a, "b\\": c is searchable by a body word and readable by id', async () => {
    const svc = await open();
    const text = `${BAD_TITLE}\nuniqcapword body`;
    const c = created(await svc.capture({ actor: 'chatgpt', text }));
    const hits = await svc.search({ actor: 'owner', query: 'uniqcapword' });
    expect(hits.hits.map((h) => h.id)).toContain(c.id);
    const r = await svc.read({ actor: 'owner', ref: c.id });
    expect(r.note.meta?.title).not.toContain(BS);
    expect(r.note.meta?.title).toBe('a, "b/": c');
    expect(r.note.body).toContain(BAD_TITLE);
    expect(read(c.path)).toContain(BAD_TITLE);
  });

  it('a Windows path as first line is findable and readable, the body keeps its backslashes', async () => {
    const svc = await open();
    const first = `D:${BS}foo${BS}bar`;
    const c = created(await svc.capture({ actor: 'chatgpt', text: `${first}\nwinpathword here`, project: 'yosai' }));
    const hits = await svc.search({ actor: 'owner', query: 'winpathword' });
    expect(hits.hits.map((h) => h.id)).toContain(c.id);
    const r = await svc.read({ actor: 'owner', ref: c.id });
    expect(r.note.meta?.title).toBe('D:/foo/bar');
    expect(r.note.body).toContain(first);
  });

  it('a capture whose only line is a backslash run still works', async () => {
    const svc = await open();
    const c = created(await svc.capture({ actor: 'chatgpt', text: `${BS}${BS}${BS} onlyslashword` }));
    expect((await svc.search({ actor: 'owner', query: 'onlyslashword' })).hits.map((h) => h.id)).toContain(c.id);
  });
});

describe('backslashes in the body and in daily log entries are fine', () => {
  it('create with a backslash body is searchable', async () => {
    const svc = await open();
    const c = created(await svc.create({ actor: 'owner', title: 'Body slash', type: 'knowledge', body: `C:${BS}x, "y${BS}": z bodyslashword` }));
    expect((await svc.search({ actor: 'owner', query: 'bodyslashword' })).hits.map((h) => h.id)).toContain(c.id);
    expect((await svc.read({ actor: 'owner', ref: c.id })).note.body).toContain(`C:${BS}x`);
  });

  it('update with a backslash body is fine', async () => {
    write(REL, managed({ id: NOTE, title: 'Plain', body: 'plainword visible body' }));
    const svc = await open();
    const { note } = await svc.read({ actor: 'owner', ref: NOTE });
    await svc.update({ actor: 'owner', ref: NOTE, baseHash: note.hash, body: `new ${BS}${BS} slashbodyword` });
    expect((await svc.search({ actor: 'owner', query: 'slashbodyword' })).hits.map((h) => h.id)).toContain(NOTE);
  });

  it('dailyLog entries with backslashes are written', async () => {
    const svc = await open();
    await svc.dailyLog({ actor: 'chatgpt', entry: `opened D:${BS}foo, "x${BS}": y dailyslashword` });
    const day = Object.keys(snapshot()).find((p) => p.startsWith('08-Daily/'))!;
    expect(Buffer.from(snapshot()[day]!, 'base64').toString('utf8')).toContain(`D:${BS}foo`);
  });
});
