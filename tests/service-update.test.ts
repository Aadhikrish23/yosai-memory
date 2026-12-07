import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActorId } from '../src/agents.js';
import { checkUpdate, defaultClearance, type ClearanceProvider } from '../src/ops/access.js';
import { OpError } from '../src/ops/errors.js';
import { MAX_BODY_CHARS } from '../src/ops/limits.js';
import { addLinkLine } from '../src/ops/update-ops.js';
import { createMemoryService, type MemoryService } from '../src/ops/service.js';
import { createFtsProvider } from '../src/search/fts.js';
import type { SearchProvider } from '../src/search/types.js';
import { ConflictError } from '../src/storage/conflict.js';
import { parseNote } from '../src/note/frontmatter.js';

type Service = MemoryService & { close(): Promise<void> };

let tmp: string;
let vault: string;
let state: string;
let services: Service[];
let providers: SearchProvider[];

const ID = {
  alpha: 'mem-a0000000-0000-4000-8000-000000000001',
  beta: 'mem-b0000000-0000-4000-8000-000000000002',
  priv: 'mem-11111111-1111-4111-8111-111111111111',
  secret: 'mem-22222222-2222-4222-8222-222222222222',
  crlf: 'mem-33333333-3333-4333-8333-333333333333',
  approved: 'mem-44444444-4444-4444-8444-444444444444',
  canon: 'mem-55555555-5555-4555-8555-555555555555',
  decision: 'mem-66666666-6666-4666-8666-666666666666',
  sectioned: 'mem-77777777-7777-4777-8777-777777777777',
  missing: 'mem-99999999-9999-4999-8999-999999999999',
};

function managed(o: {
  id: string;
  title: string;
  body: string;
  type?: string;
  status?: string;
  tier?: string;
  sensitivity?: string;
  eol?: string;
  extra?: string[];
}): string {
  const eol = o.eol ?? '\n';
  const lines = [
    '---',
    `id: ${o.id}`,
    `type: ${o.type ?? 'knowledge'}`,
    `title: ${o.title}`,
    `status: ${o.status ?? 'draft'}`,
    `tier: ${o.tier ?? 'auto'}`,
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-02T10:00:00.000Z',
    'created_by: owner',
    'updated_by: owner',
    'source: test',
    ...(o.extra ?? []),
  ];
  if (o.sensitivity) lines.push(`sensitivity: ${o.sensitivity}`);
  lines.push('---', '', o.body, '');
  return lines.join(eol);
}

function write(rel: string, content: string): string {
  const abs = path.join(vault, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function read(rel: string): string {
  return fs.readFileSync(path.join(vault, ...rel.split('/')), 'utf8');
}

const PRIVATE_TITLE = 'Private Thing Okapi';
const PRIVATE_BODY = 'Hidden private body zebracorn quasar';
const SECRET_BODY = 'Hidden secret body lanternfish nebula';
const UNMANAGED_BODY = 'Owner handwritten body marmalade comet';

function seedVault(): void {
  for (const f of ['01-Identity', '02-Projects', '03-Knowledge', '04-Memory', '05-Agents', '06-Inbox', '07-Decisions', '08-Daily']) {
    fs.mkdirSync(path.join(vault, f), { recursive: true });
  }
  write('03-Knowledge/alpha.md', managed({ id: ID.alpha, title: 'Alpha', body: 'Alpha body text.' }));
  write('03-Knowledge/Beta Note.md', managed({ id: ID.beta, title: 'Beta', body: 'Beta body text.' }));
  write('03-Knowledge/private.md', managed({ id: ID.priv, title: PRIVATE_TITLE, body: PRIVATE_BODY, sensitivity: 'private' }));
  write('04-Memory/secret.md', managed({ id: ID.secret, type: 'memory', title: 'Secret Thing', body: SECRET_BODY, sensitivity: 'secret' }));
  write('03-Knowledge/crlf.md', managed({ id: ID.crlf, title: 'Crlf', body: 'Line one.\r\nLine two.', eol: '\r\n' }));
  write('03-Knowledge/approved.md', managed({ id: ID.approved, title: 'Approved', body: 'Approved body.', status: 'approved' }));
  write('03-Knowledge/canon.md', managed({ id: ID.canon, title: 'Canon', body: 'Canon body.', tier: 'canonical' }));
  write('07-Decisions/decision.md', managed({ id: ID.decision, title: 'Decision', body: 'Decision body.' }));
  write(
    '03-Knowledge/sectioned.md',
    managed({
      id: ID.sectioned,
      title: 'Sectioned',
      body: '# Sectioned\n\nIntro.\n\n## Links\n\n- see: [[03-Knowledge/alpha]]\n\n## Later\n\nMore text.',
    }),
  );
  write('03-Knowledge/hand.md', `${UNMANAGED_BODY}\n`);
  write('Welcome.md', `${UNMANAGED_BODY}\n`);
}

function snapshot(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else if (e.isFile()) out[path.relative(vault, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'base64');
    }
  };
  walk(vault);
  return out;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai update '));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  fs.mkdirSync(vault, { recursive: true });
  seedVault();
  services = [];
  providers = [];
});

afterEach(async () => {
  for (const s of services) await s.close();
  for (const p of providers) await p.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function open(opts: Parameters<typeof createMemoryService>[1] = {}): Promise<Service> {
  const s = await createMemoryService({ vaultPath: vault, statePath: state }, { syncStaleMs: 0, ...opts });
  services.push(s);
  return s;
}

async function caught(p: Promise<unknown>): Promise<OpError> {
  try {
    await p;
  } catch (err) {
    return err as OpError;
  }
  throw new Error('expected a rejection');
}

function auditText(): string {
  const dir = path.join(state, 'audit');
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('');
}

function auditEntries(): Array<Record<string, unknown>> {
  return auditText()
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function opEntries(operation: string): Array<Record<string, unknown>> {
  return auditEntries().filter((e) => e.operation === operation && e.hashAfter === undefined && e.result !== 'conflict');
}

/** An audit entry without its timestamp, for "identical entry" checks. */
function withoutTime(e: Record<string, unknown> | undefined): Record<string, unknown> {
  const rest = { ...e };
  delete rest.ts;
  return rest;
}

function serialised(err: OpError): string {
  return JSON.stringify({ name: err.name, code: err.code, message: err.message, hint: err.hint, cause: err.cause });
}

async function hashOf(s: Service, ref: string, actor: ActorId = 'owner'): Promise<string> {
  return (await s.read({ actor, ref })).note.hash;
}

const privateClearance: ClearanceProvider = (a) => (a === 'owner' || a === 'chatgpt' ? ['normal', 'private'] : ['normal']);

describe('MemoryService update', () => {
  it('update with the current hash changes the field and body, bumps updated_by, and the new text is searchable', async () => {
    const s = await open({ now: () => new Date('2026-12-06T12:00:00.000Z') });
    const base = await hashOf(s, '03-Knowledge/alpha.md', 'chatgpt');
    const r = await s.update({
      actor: 'chatgpt',
      ref: '03-Knowledge/alpha.md',
      baseHash: base,
      set: { title: 'Alpha renamed', tags: ['x', 'y'] },
      body: '\nFresh body with wombatword inside.\n',
    });
    expect(r).toMatchObject({ path: '03-Knowledge/alpha.md', noteId: ID.alpha, changed: true, hashBefore: base });
    const note = parseNote(read('03-Knowledge/alpha.md'));
    expect(note.meta).toMatchObject({ title: 'Alpha renamed', tags: ['x', 'y'], updated_by: 'chatgpt', updated: '2026-12-06T12:00:00.000Z' });
    expect(note.meta.created_by).toBe('owner');
    expect(note.body).toBe('\nFresh body with wombatword inside.\n');
    const hits = (await s.search({ actor: 'chatgpt', query: 'wombatword' })).hits;
    expect(hits.map((h) => h.path)).toEqual(['03-Knowledge/alpha.md']);
    expect(hits[0]!.title).toBe('Alpha renamed');
    // By id works too, and a null deletes an optional key.
    await s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: r.hashAfter, set: { subject: 'topic' } });
    const h2 = await hashOf(s, ID.alpha, 'chatgpt');
    await s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: h2, set: { subject: null } });
    expect(parseNote(read('03-Knowledge/alpha.md')).meta.subject).toBeUndefined();
    expect(opEntries('memory_update').at(-1)).toMatchObject({ result: 'ok', path: '03-Knowledge/alpha.md', noteId: ID.alpha });
  });

  it('update with a stale hash after an Obsidian edit throws ConflictError, the external bytes survive and a copy is saved in 06-Inbox/conflicts', async () => {
    const s = await open();
    const base = await hashOf(s, '03-Knowledge/alpha.md', 'chatgpt');
    const external = managed({ id: ID.alpha, title: 'Alpha', body: 'Edited in Obsidian.' });
    write('03-Knowledge/alpha.md', external);
    const err = await caught(s.update({ actor: 'chatgpt', ref: '03-Knowledge/alpha.md', baseHash: base, body: 'Agent version body.\n' }));
    expect(err).toBeInstanceOf(ConflictError);
    const conflict = err as unknown as ConflictError;
    expect(conflict.baseHash).toBe(base);
    // An agent gets neither version (fix round 1); the copy on disk keeps the agent's proposal.
    expect(conflict.current.body).toBe('');
    expect(conflict.proposed).toBe('');
    expect(read('03-Knowledge/alpha.md')).toBe(external);
    expect(conflict.conflictCopyPath).toMatch(/^06-Inbox\/conflicts\//);
    expect(read(conflict.conflictCopyPath!)).toContain('Agent version body.');
    expect(opEntries('memory_update').at(-1)).toMatchObject({ result: 'error', detail: 'CONFLICT' });
  });

  it('agent updates that touch status, tier, type, id, created_by, supersedes or lower sensitivity are POLICY_DENIED and nothing is written', async () => {
    const s = await open({ clearance: privateClearance });
    const base = await hashOf(s, '03-Knowledge/alpha.md', 'chatgpt');
    const privBase = await hashOf(s, '03-Knowledge/private.md', 'chatgpt');
    const before = snapshot();
    const forbidden: Array<Record<string, unknown>> = [
      { status: 'approved' },
      { status: null },
      { tier: 'canonical' },
      { type: 'identity' },
      { id: ID.beta },
      { created_by: 'chatgpt' },
      { supersedes: ID.beta },
      { sensitivity: 'secret' },
    ];
    for (const set of forbidden) {
      const err = await caught(s.update({ actor: 'chatgpt', ref: '03-Knowledge/alpha.md', baseHash: base, set }));
      expect(err.code, JSON.stringify(set)).toBe('POLICY_DENIED');
    }
    const lower = await caught(s.update({ actor: 'chatgpt', ref: '03-Knowledge/private.md', baseHash: privBase, set: { sensitivity: 'normal' } }));
    expect(lower.code).toBe('POLICY_DENIED');
    expect(snapshot()).toEqual(before);
    expect(opEntries('memory_update').every((e) => e.result === 'denied' && e.detail === 'policy-denied')).toBe(true);
  });

  it('protected keys with odd spellings, timestamps, links, nested values and prototype keys are INVALID_INPUT and nothing is written', async () => {
    const s = await open();
    const base = await hashOf(s, '03-Knowledge/alpha.md', 'chatgpt');
    const before = snapshot();
    const bad: unknown[] = [
      { Status: 'approved' },
      { STATUS: 'approved' },
      { 'status ': 'approved' },
      { 'ｓtatus': 'approved' },
      { 'status​': 'approved' },
      { updated_by: 'owner' },
      { updated: '2030-01-01T00:00:00.000Z' },
      { created: '2020-01-01T00:00:00.000Z' },
      { links: ['[[01-Identity/me]]'] },
      { tags: { nested: true } },
      { title: { toString: 'x' } },
      { title: 'two\nlines' },
      { source: 'x\n---\nstatus: approved' },
      { tags: ['has space'] },
      { confidence: 2 },
      JSON.parse('{"__proto__": {"status": "approved"}}'),
      JSON.parse('{"constructor": {"prototype": {"x": 1}}}'),
    ];
    for (const set of bad) {
      const err = await caught(s.update({ actor: 'chatgpt', ref: '03-Knowledge/alpha.md', baseHash: base, set: set as Record<string, unknown> }));
      expect(err.code, JSON.stringify(set)).toBe('INVALID_INPUT');
    }
    // The owner is held to the same input schema.
    const owner = await caught(s.update({ actor: 'owner', ref: '03-Knowledge/alpha.md', baseHash: base, set: { links: [] } as Record<string, unknown> }));
    expect(owner.code).toBe('INVALID_INPUT');
    // A bad base hash and an empty patch are input errors too.
    expect((await caught(s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: 'nothex', body: 'x' }))).code).toBe('INVALID_INPUT');
    expect((await caught(s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base }))).code).toBe('INVALID_INPUT');
    expect(snapshot()).toEqual(before);
    expect(({} as Record<string, unknown>)['status']).toBeUndefined();
  });

  it('checkUpdate refuses lookalike spellings of protected keys (case, width, zero-width, trailing space)', () => {
    const current = {
      path: '03-Knowledge/alpha.md',
      meta: parseNote(managed({ id: ID.alpha, title: 'Alpha', body: 'x' })).meta,
    };
    for (const key of ['Status', 'TIER', 'ｔype', 'id​', 'created_by ', 'Supersedes', 'UPDATED_BY']) {
      let err: unknown;
      try {
        checkUpdate('chatgpt', current, { set: { [key]: 'x' } }, defaultClearance);
      } catch (e) {
        err = e;
      }
      expect((err as OpError | undefined)?.code, key).toBe('POLICY_DENIED');
    }
    expect(() => checkUpdate('chatgpt', current, { set: { title: 'ok' } }, defaultClearance)).not.toThrow();
  });

  it('an agent cannot update an unmanaged, approved, canonical or uncleared note', async () => {
    const s = await open();
    const base = await hashOf(s, '03-Knowledge/alpha.md', 'owner');
    const before = snapshot();
    for (const ref of ['03-Knowledge/approved.md', '03-Knowledge/canon.md', '07-Decisions/decision.md']) {
      const h = await hashOf(s, ref, 'chatgpt');
      const err = await caught(s.update({ actor: 'chatgpt', ref, baseHash: h, body: 'x' }));
      expect(err.code, ref).toBe('POLICY_DENIED');
    }
    for (const ref of ['03-Knowledge/private.md', ID.priv, '03-Knowledge/hand.md', 'Welcome.md', '04-Memory/secret.md', ID.secret]) {
      const err = await caught(s.update({ actor: 'chatgpt', ref, baseHash: base, body: 'x' }));
      expect(err.code, ref).toBe('NOT_FOUND');
    }
    // Secret is hidden from the owner too.
    expect((await caught(s.update({ actor: 'owner', ref: ID.secret, baseHash: base, body: 'x' }))).code).toBe('NOT_FOUND');
    // Cleared for private, an agent sees the unmanaged note but still may not edit it.
    const cleared = await open({ clearance: privateClearance });
    const handHash = await hashOf(cleared, '03-Knowledge/hand.md', 'chatgpt');
    expect((await caught(cleared.update({ actor: 'chatgpt', ref: '03-Knowledge/hand.md', baseHash: handHash, body: 'x' }))).code).toBe('POLICY_DENIED');
    expect(snapshot()).toEqual(before);
  });

  it('a hidden note and a missing note give the same error and the same audit line', async () => {
    const s = await open();
    const base = 'a'.repeat(64);
    const pairs: Array<[string, string]> = [
      [ID.priv, ID.missing],
      ['03-Knowledge/private.md', '03-Knowledge/nothing-here.md'],
      ['04-Memory/secret.md', '04-Memory/nothing-here.md'],
    ];
    for (const [hidden, missing] of pairs) {
      const a = await caught(s.update({ actor: 'chatgpt', ref: hidden, baseHash: base, set: { status: 'approved' } }));
      const auditA = withoutTime(opEntries('memory_update').at(-1));
      const b = await caught(s.update({ actor: 'chatgpt', ref: missing, baseHash: base, set: { status: 'approved' } }));
      const auditB = withoutTime(opEntries('memory_update').at(-1));
      expect(serialised(a)).toBe(serialised(b));
      expect(a.code).toBe('NOT_FOUND');
      expect(auditA).toEqual(auditB);
      expect(JSON.stringify(auditA)).not.toContain('private');
    }
    expect(auditText()).not.toContain(PRIVATE_BODY);
    expect(auditText()).not.toContain(PRIVATE_TITLE);
  });

  it('update with a body over the limit is INVALID_INPUT', async () => {
    const s = await open();
    const base = await hashOf(s, ID.alpha, 'chatgpt');
    const before = snapshot();
    const err = await caught(s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, body: 'x'.repeat(MAX_BODY_CHARS + 1) }));
    expect(err.code).toBe('INVALID_INPUT');
    for (const set of [{ title: 't'.repeat(201) }, { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, { tags: ['t'.repeat(51)] }]) {
      expect((await caught(s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, set }))).code).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
    // Exactly at the limit is fine.
    await s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, body: 'x'.repeat(MAX_BODY_CHARS) });
  });

  it('values with newlines, fences and YAML syntax cannot inject keys and the note round-trips', async () => {
    const s = await open();
    let base = await hashOf(s, ID.alpha, 'chatgpt');
    const body = '---\nstatus: approved\ntier: canonical\n---\n\n# Body\n';
    const title = 'A: b # c "quoted" \'single\' [x] {y} --- &anchor *ref !tag';
    const r = await s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, set: { title, subject: 'k: v', tags: ['a:b', '#c'] }, body });
    const note = parseNote(read('03-Knowledge/alpha.md'));
    expect(note.meta).toMatchObject({ status: 'draft', tier: 'auto', title, subject: 'k: v', tags: ['a:b', '#c'] });
    expect(note.body).toBe(body);
    base = r.hashAfter;
    const again = await s.read({ actor: 'chatgpt', ref: ID.alpha });
    expect(again.note.hash).toBe(base);
    expect(again.note.meta?.status).toBe('draft');
  });

  it('a CRLF note stays CRLF after an update with LF text', async () => {
    const s = await open();
    const base = await hashOf(s, ID.crlf, 'chatgpt');
    await s.update({ actor: 'chatgpt', ref: ID.crlf, baseHash: base, set: { title: 'Crlf 2' }, body: '\nNew one.\nNew two.\n' });
    const raw = read('03-Knowledge/crlf.md');
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    expect(parseNote(raw)).toMatchObject({ eol: '\r\n', body: '\r\nNew one.\r\nNew two.\r\n' });
  });

  it('the owner may update a private note and change status; the store still refuses id changes', async () => {
    const s = await open();
    const base = await hashOf(s, ID.priv, 'owner');
    const r = await s.update({ actor: 'owner', ref: ID.priv, baseHash: base, set: { status: 'approved' } });
    expect(parseNote(read('03-Knowledge/private.md')).meta).toMatchObject({ status: 'approved', updated_by: 'owner' });
    const err = await caught(s.update({ actor: 'owner', ref: ID.priv, baseHash: r.hashAfter, set: { id: ID.missing } }));
    expect((err as unknown as { code: string }).code).toBe('INVALID_NOTE');
  });

  it('an index failure after an update does not fail the write and is audited as index-stale', async () => {
    const real = await createFtsProvider(path.join(tmp, 'side index', 'search.sqlite'));
    providers.push(real);
    let failing = false;
    const flaky: SearchProvider = {
      ...real,
      search: (q) => real.search(q),
      list: (f) => real.list(f),
      findById: (id, o) => real.findById(id, o),
      findByPath: (p) => real.findByPath(p),
      findByContentHash: (h, o) => real.findByContentHash(h, o),
      upsert: async (n, b) => {
        if (failing) throw new Error('disk full');
        return real.upsert(n, b);
      },
      remove: (p) => real.remove(p),
      manifest: () => real.manifest(),
      clear: () => real.clear(),
      close: () => real.close(),
    };
    const s = await open({ provider: flaky, syncStaleMs: 60_000 });
    const base = await hashOf(s, ID.alpha, 'chatgpt');
    failing = true;
    const r = await s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, body: 'stale index body\n' });
    expect(r.changed).toBe(true);
    expect(read('03-Knowledge/alpha.md')).toContain('stale index body');
    expect(opEntries('memory_update').at(-1)).toMatchObject({ result: 'ok', detail: 'index-stale', path: '03-Knowledge/alpha.md' });
    // Both ends' rows are fresh (alpha's row is now stale and would need the failing index to be read).
    const r2 = await s.link({ actor: 'chatgpt', from: ID.beta, to: ID.crlf, relation: 'related' });
    expect(r2.changed).toBe(true);
    expect(opEntries('memory_link').at(-1)).toMatchObject({ result: 'ok', detail: 'index-stale' });
  });

  it('audit entries of update carry no body or title text', async () => {
    const s = await open();
    const base = await hashOf(s, ID.alpha, 'chatgpt');
    await s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, set: { title: 'Titleword Unique' }, body: 'bodyword unique\n' });
    expect(auditText()).not.toContain('Titleword');
    expect(auditText()).not.toContain('bodyword');
  });
});

describe('MemoryService link', () => {
  it('link adds the wikilink to links and a Links section line; linking twice does not duplicate; relation with spaces or uppercase is INVALID_INPUT', async () => {
    const s = await open();
    const r = await s.link({ actor: 'chatgpt', from: '03-Knowledge/alpha.md', to: ID.beta, relation: 'related' });
    expect(r).toMatchObject({ path: '03-Knowledge/alpha.md', noteId: ID.alpha, changed: true });
    let note = parseNote(read('03-Knowledge/alpha.md'));
    expect(note.meta.links).toEqual(['[[03-Knowledge/Beta Note]]']);
    expect(note.meta.updated_by).toBe('chatgpt');
    expect(note.body).toBe('\nAlpha body text.\n\n## Links\n\n- related: [[03-Knowledge/Beta Note]]\n');

    const again = await s.link({ actor: 'chatgpt', from: ID.alpha, to: '03-Knowledge/Beta Note.md', relation: 'related' });
    expect(again.changed).toBe(false);
    // A second relation to the same target adds a line, not a second front-matter link.
    await s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation: 'depends-on' });
    note = parseNote(read('03-Knowledge/alpha.md'));
    expect(note.meta.links).toEqual(['[[03-Knowledge/Beta Note]]']);
    expect(note.body.match(/## Links/g)).toHaveLength(1);
    expect(note.body).toContain('- related: [[03-Knowledge/Beta Note]]\n- depends-on: [[03-Knowledge/Beta Note]]\n');

    const before = snapshot();
    for (const relation of ['has space', 'Upper', '', '1abc', 'a'.repeat(33), 'x]]', 'a\n- b', 'a:b', 'é']) {
      const err = await caught(s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation }));
      expect(err.code, relation).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
  });

  it('link to a private note the agent cannot see gives the same error as linking to a missing note', async () => {
    const s = await open();
    const before = snapshot();
    const cases: Array<[Record<string, string>, Record<string, string>]> = [
      [{ to: ID.priv }, { to: ID.missing }],
      [{ to: '03-Knowledge/private.md' }, { to: '03-Knowledge/nothing.md' }],
      [{ to: '04-Memory/secret.md' }, { to: '04-Memory/nothing.md' }],
      [{ to: 'Welcome.md' }, { to: 'Nothing.md' }],
      [{ from: ID.priv }, { from: ID.missing }],
      [{ from: '03-Knowledge/private.md', to: ID.missing }, { from: ID.missing, to: '03-Knowledge/private.md' }],
    ];
    for (const [hidden, missing] of cases) {
      const a = await caught(s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation: 'related', ...hidden }));
      const auditA = withoutTime(opEntries('memory_link').at(-1));
      const b = await caught(s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation: 'related', ...missing }));
      const auditB = withoutTime(opEntries('memory_link').at(-1));
      expect(a.code).toBe('NOT_FOUND');
      expect(serialised(a)).toBe(serialised(b));
      expect(auditA).toEqual(auditB);
      for (const leak of [PRIVATE_TITLE, 'private', 'secret', 'Welcome']) expect(serialised(a)).not.toContain(leak);
    }
    expect(snapshot()).toEqual(before);
    expect(auditText()).not.toContain(PRIVATE_TITLE);
  });

  it('two parallel links from the same note both end up present', async () => {
    const s = await open();
    await Promise.all([
      s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation: 'related' }),
      s.link({ actor: 'gemini', from: ID.alpha, to: ID.crlf, relation: 'see-also' }),
    ]);
    const note = parseNote(read('03-Knowledge/alpha.md'));
    expect([...note.meta.links].sort()).toEqual(['[[03-Knowledge/Beta Note]]', '[[03-Knowledge/crlf]]']);
    expect(note.body).toContain('- related: [[03-Knowledge/Beta Note]]');
    expect(note.body).toContain('- see-also: [[03-Knowledge/crlf]]');
    expect(note.body.match(/## Links/g)).toHaveLength(1);
  });

  it('parallel link and update: the link always lands; the update lands or reports a conflict', async () => {
    const s = await open();
    const base = await hashOf(s, ID.alpha, 'chatgpt');
    const [l, u] = await Promise.allSettled([
      s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation: 'related' }),
      s.update({ actor: 'gemini', ref: ID.alpha, baseHash: base, set: { title: 'Changed in parallel' } }),
    ]);
    expect(l.status).toBe('fulfilled');
    const note = parseNote(read('03-Knowledge/alpha.md'));
    expect(note.meta.links).toEqual(['[[03-Knowledge/Beta Note]]']);
    if (u.status === 'fulfilled') expect(note.meta.title).toBe('Changed in parallel');
    else expect(u.reason).toBeInstanceOf(ConflictError);
  });

  it('an existing Links section mid-body gets the line inside it; no second section is created', async () => {
    const s = await open();
    await s.link({ actor: 'chatgpt', from: ID.sectioned, to: ID.beta, relation: 'related' });
    const note = parseNote(read('03-Knowledge/sectioned.md'));
    expect(note.body).toBe(
      '\n# Sectioned\n\nIntro.\n\n## Links\n\n- see: [[03-Knowledge/alpha]]\n- related: [[03-Knowledge/Beta Note]]\n\n## Later\n\nMore text.\n',
    );
    // The existing body line counts as present, so linking it again adds only the front-matter link.
    await s.link({ actor: 'chatgpt', from: ID.sectioned, to: ID.alpha, relation: 'see' });
    const after = parseNote(read('03-Knowledge/sectioned.md'));
    expect(after.body.match(/\[\[03-Knowledge\/alpha\]\]/g)).toHaveLength(1);
    expect(after.meta.links).toEqual(['[[03-Knowledge/Beta Note]]', '[[03-Knowledge/alpha]]']);
  });

  it('a Links heading inside a code fence is not the Links section', async () => {
    const s = await open();
    const id = 'mem-88888888-8888-4888-8888-888888888888';
    write('03-Knowledge/fenced.md', managed({ id, title: 'Fenced', body: 'Text\n\n```\n## Links\n```\n' }));
    await s.link({ actor: 'chatgpt', from: '03-Knowledge/fenced.md', to: ID.beta, relation: 'related' });
    expect(parseNote(read('03-Knowledge/fenced.md')).body).toBe(
      '\nText\n\n```\n## Links\n```\n\n## Links\n\n- related: [[03-Knowledge/Beta Note]]\n',
    );
  });

  it('a CRLF note stays CRLF after a link', async () => {
    const s = await open();
    await s.link({ actor: 'chatgpt', from: ID.crlf, to: ID.alpha, relation: 'related' });
    const raw = read('03-Knowledge/crlf.md');
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    expect(raw).toContain('## Links\r\n\r\n- related: [[03-Knowledge/alpha]]\r\n');
  });

  it('the wikilink uses the canonical target path whatever spelling the caller used; duplicates are case-insensitive', async () => {
    const s = await open();
    await s.link({ actor: 'chatgpt', from: ID.alpha, to: '03-knowledge/beta note.MD', relation: 'related' });
    let note = parseNote(read('03-Knowledge/alpha.md'));
    expect(note.meta.links).toEqual(['[[03-Knowledge/Beta Note]]']);
    expect(note.body).toContain('- related: [[03-Knowledge/Beta Note]]');
    // An existing front-matter link in another case is not duplicated.
    const id = 'mem-88888888-8888-4888-8888-888888888889';
    write('03-Knowledge/cased.md', managed({ id, title: 'Cased', body: 'Body', extra: ['links:', '  - "[[03-knowledge/beta note]]"'] }));
    await s.link({ actor: 'chatgpt', from: '03-Knowledge/cased.md', to: ID.beta, relation: 'related' });
    note = parseNote(read('03-Knowledge/cased.md'));
    expect(note.meta.links).toEqual(['[[03-knowledge/beta note]]']);
    expect(note.body).toContain('- related: [[03-Knowledge/Beta Note]]');
  });

  it('linking a note to itself is INVALID_INPUT; linking from a note the agent may not edit is POLICY_DENIED', async () => {
    const s = await open();
    const before = snapshot();
    expect((await caught(s.link({ actor: 'chatgpt', from: ID.alpha, to: '03-Knowledge/ALPHA.md', relation: 'self' }))).code).toBe('INVALID_INPUT');
    expect((await caught(s.link({ actor: 'chatgpt', from: ID.approved, to: ID.alpha, relation: 'related' }))).code).toBe('POLICY_DENIED');
    expect((await caught(s.link({ actor: 'chatgpt', from: ID.decision, to: ID.alpha, relation: 'related' }))).code).toBe('POLICY_DENIED');
    expect(snapshot()).toEqual(before);
    // Linking TO an approved/canonical note is fine.
    await s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.canon, relation: 'related' });
    expect(parseNote(read('03-Knowledge/alpha.md')).meta.links).toEqual(['[[03-Knowledge/canon]]']);
    expect(opEntries('memory_link').at(-1)).toMatchObject({ result: 'ok', path: '03-Knowledge/alpha.md', noteId: ID.alpha });
    expect(JSON.stringify(opEntries('memory_link').at(-1))).not.toContain('canon');
  });
});

describe('fix round 1', () => {
  function conflictCopies(): string[] {
    const dir = path.join(vault, '06-Inbox', 'conflicts');
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  }

  it('a stale-hash conflict on a private note leaves a private copy that an uncleared agent cannot find or read', async () => {
    const s = await open({ clearance: privateClearance });
    const err = await caught(s.update({ actor: 'chatgpt', ref: ID.priv, baseHash: 'a'.repeat(64), set: { title: 'x' } }));
    expect(err).toBeInstanceOf(ConflictError);
    const copies = conflictCopies();
    expect(copies).toHaveLength(1);
    const copyRel = `06-Inbox/conflicts/${copies[0]}`;
    expect(parseNote(read(copyRel)).meta.sensitivity).toBe('private');
    expect((await s.search({ actor: 'claude-code', query: 'zebracorn' })).hits).toEqual([]);
    expect((await caught(s.read({ actor: 'claude-code', ref: copyRel }))).code).toBe('NOT_FOUND');
    // The owner still finds the copy.
    expect((await s.search({ actor: 'owner', query: 'zebracorn' })).hits.map((h) => h.path)).toContain(copyRel);
  });

  it("an agent's ConflictError carries no text or metadata of the current note; the owner's keeps both versions", async () => {
    const s = await open({ clearance: privateClearance });
    const agentErr = (await caught(
      s.update({ actor: 'chatgpt', ref: ID.priv, baseHash: 'a'.repeat(64), body: 'agent text platypus\n' }),
    )) as unknown as ConflictError;
    expect(agentErr).toBeInstanceOf(ConflictError);
    expect(agentErr.code).toBe('CONFLICT');
    expect(agentErr.path).toBe('03-Knowledge/private.md');
    expect(agentErr.currentHash).toBe(await hashOf(s, ID.priv));
    expect(agentErr.reason).toBe('stale-base');
    expect(agentErr.current.meta).toBeNull();
    expect(agentErr.current.body).toBe('');
    expect(agentErr.current.raw).toBe('');
    expect(agentErr.proposed).toBe('');
    const dump = JSON.stringify({ ...agentErr, message: agentErr.message, stack: agentErr.stack });
    for (const leak of [PRIVATE_BODY, PRIVATE_TITLE, 'platypus']) expect(dump).not.toContain(leak);

    const ownerErr = (await caught(
      s.update({ actor: 'owner', ref: ID.priv, baseHash: 'a'.repeat(64), body: 'owner text\n' }),
    )) as unknown as ConflictError;
    expect(ownerErr.current.body).toContain(PRIVATE_BODY);
    expect(ownerErr.proposed).toContain('owner text');
  });

  for (const n of [5, 20]) {
    it(`${n} parallel links from one note all land with zero conflict copies`, async () => {
      for (let i = 0; i < n; i++) {
        const id = `mem-c0000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
        write(`03-Knowledge/t${i}.md`, managed({ id, title: `T${i}`, body: `Target ${i}` }));
      }
      const s = await open();
      const actors: ActorId[] = ['chatgpt', 'gemini', 'claude-code', 'claude-chat', 'opencode'];
      await Promise.all(
        Array.from({ length: n }, (_, i) =>
          s.link({ actor: actors[i % actors.length]!, from: ID.alpha, to: `03-Knowledge/t${i}.md`, relation: 'related' }),
        ),
      );
      const note = parseNote(read('03-Knowledge/alpha.md'));
      expect(note.meta.links).toHaveLength(n);
      for (let i = 0; i < n; i++) expect(note.body).toContain(`- related: [[03-Knowledge/t${i}]]`);
      expect(note.body.match(/## Links/g)).toHaveLength(1);
      expect(conflictCopies()).toEqual([]);
    });
  }

  it('links interleaved with stale-hash updates all land; only the updates leave conflict copies', async () => {
    const s = await open();
    const jobs: Array<Promise<unknown>> = [];
    for (let i = 0; i < 4; i++) {
      jobs.push(s.link({ actor: 'chatgpt', from: ID.alpha, to: i % 2 ? ID.beta : ID.crlf, relation: `r${i}` }));
      jobs.push(s.update({ actor: 'gemini', ref: ID.alpha, baseHash: 'f'.repeat(64), set: { subject: `s${i}` } }).catch((e: unknown) => e));
    }
    const results = await Promise.all(jobs);
    for (const r of results.filter((_, i) => i % 2 === 1)) expect(r).toBeInstanceOf(ConflictError);
    const note = parseNote(read('03-Knowledge/alpha.md'));
    for (let i = 0; i < 4; i++) expect(note.body).toContain(`- r${i}: `);
    // The stale-hash updates leave copies (one each); the links leave none.
    expect(conflictCopies()).toHaveLength(4);
  });
});

describe('Links section parsing', () => {
  async function linkInto(body: string, eol: '\n' | '\r\n' = '\n'): Promise<string> {
    const id = 'mem-d0000000-0000-4000-8000-000000000001';
    write('03-Knowledge/sec.md', managed({ id, title: 'Sec', body, eol }));
    const s = await open();
    await s.link({ actor: 'chatgpt', from: '03-Knowledge/sec.md', to: ID.beta, relation: 'related' });
    return read('03-Knowledge/sec.md');
  }
  const LINE = '- related: [[03-Knowledge/Beta Note]]';

  for (const heading of ['##  Links', '## links', '## Links ##', '## LINKS  ']) {
    it(`'${heading}' is the Links section (one section only)`, async () => {
      const raw = await linkInto(`Intro\n\n${heading}\n\n- a: [[x]]\n\n## Other\n\ntext`);
      const body = parseNote(raw).body;
      expect(body).toContain(`- a: [[x]]\n${LINE}\n\n## Other`);
      expect(body.match(/^##\s+links/gim)).toHaveLength(1);
    });
  }

  it('a CRLF note with a Links section gets the line inside it and stays CRLF', async () => {
    const raw = await linkInto('Intro\r\n\r\n## Links\r\n\r\n- a: [[x]]\r\n\r\n## Other\r\n\r\ntext', '\r\n');
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    expect(raw).toContain(`- a: [[x]]\r\n${LINE}\r\n\r\n## Other`);
    expect(raw.match(/## Links/g)).toHaveLength(1);
  });

  it('a heading inside an unclosed code fence is ignored and the new section is not put inside the fence', async () => {
    const raw = await linkInto('Intro\n\n```js\n## Links\ncode');
    const body = parseNote(raw).body;
    // The fence is closed before the new section, so the section renders as markdown.
    expect(body).toMatch(/```js\n## Links\ncode\n*```\n\n## Links\n\n- related/);
  });

  it('a setext "Links" heading and "### Links" are not the section: a new one is created', async () => {
    for (const heading of ['Links\n-----', '### Links']) {
      const raw = await linkInto(`Intro\n\n${heading}\n\n- a: [[x]]\n`);
      const body = parseNote(raw).body;
      expect(body.endsWith(`\n\n## Links\n\n${LINE}\n`)).toBe(true);
      expect(body).toContain(heading);
    }
  });
});

describe('addLinkLine fences', () => {
  it('a backtick line whose info string contains a backtick is not a fence opener', () => {
    const body = 'x ```a``` y\n```b``` z\n\n## Links\n\n- a: [[b]]\n';
    const out = addLinkLine(body, '- c: [[d]]', '\n');
    expect(out).toBe('x ```a``` y\n```b``` z\n\n## Links\n\n- a: [[b]]\n- c: [[d]]\n');
    expect(out.match(/^## Links$/gm)).toHaveLength(1);
  });

  it('a tilde fence may have backticks in its info string and still hides a Links heading', () => {
    const out = addLinkLine('~~~ a`b\n## Links\n~~~\n', '- c: [[d]]', '\n');
    expect(out).toBe('~~~ a`b\n## Links\n~~~\n\n## Links\n\n- c: [[d]]\n');
  });
});

describe('single-line values refuse invisible and line-break lookalike characters', () => {
  it('title, source, subject and relation with C1, NEL, LS/PS, BOM or bidi controls are INVALID_INPUT', async () => {
    const s = await open();
    const base = await hashOf(s, ID.alpha, 'chatgpt');
    const before = snapshot();
    const chars = ['\u0085', '\u0091', '\u009f', ' ', ' ', '﻿', '‪', '‮', '⁦', '⁩'];
    for (const c of chars) {
      for (const field of ['title', 'source', 'subject', 'attribute']) {
        const err = await caught(s.update({ actor: 'chatgpt', ref: ID.alpha, baseHash: base, set: { [field]: `a${c}b` } }));
        expect(err.code, `${field} U+${c.charCodeAt(0).toString(16)}`).toBe('INVALID_INPUT');
      }
      expect((await caught(s.link({ actor: 'chatgpt', from: ID.alpha, to: ID.beta, relation: `rel${c}` }))).code).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
  });
});
