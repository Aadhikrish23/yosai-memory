import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentHashOf, createIndexer, isEmptyBody, type Indexer } from '../src/search/indexer.js';
import { createFtsProvider } from '../src/search/fts.js';
import type { IndexedNote, SearchProvider } from '../src/search/types.js';
import type { Sensitivity } from '../src/schema/note.js';
import { sha256Hex } from '../src/storage/hash.js';
import { createVaultStore } from '../src/storage/vault-store.js';

let tmp: string;
let vault: string;
let state: string;
let providers: SearchProvider[];
let upserts: string[];

const ALL: Sensitivity[] = ['normal', 'private', 'secret'];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai indexer '));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  fs.mkdirSync(vault, { recursive: true });
  providers = [];
  upserts = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const p of providers) await p.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A provider whose `upsert` calls are recorded in `upserts`. */
async function openProvider(file = path.join(state, 'index', 'search.sqlite')): Promise<SearchProvider> {
  const real = await createFtsProvider(file);
  providers.push(real);
  return {
    ...real,
    async upsert(note, body) {
      upserts.push(note.path);
      return real.upsert(note, body);
    },
  };
}

async function setup(): Promise<{ indexer: Indexer; provider: SearchProvider }> {
  const provider = await openProvider();
  return { indexer: createIndexer({ vaultPath: vault, provider }), provider };
}

function write(rel: string, content: string | Buffer): string {
  const abs = path.join(vault, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/** Moves the mtime so a rewrite within the same millisecond or size is still seen as a change. */
function touch(abs: string, secondsAhead: number): void {
  const t = new Date(Date.now() + secondsAhead * 1000);
  fs.utimesSync(abs, t, t);
}

function managed(
  over: { id?: string; title?: string; sensitivity?: string; type?: string; tags?: string[]; eol?: string; body?: string } = {},
): string {
  const eol = over.eol ?? '\n';
  const lines = [
    '---',
    `id: ${over.id ?? 'mem-11111111-1111-4111-8111-111111111111'}`,
    `type: ${over.type ?? 'knowledge'}`,
    `title: ${over.title ?? 'A managed note'}`,
    'status: draft',
    'tier: auto',
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-02T10:00:00.000Z',
    'created_by: claude-code',
    'updated_by: claude-code',
    'source: test',
    `tags: [${(over.tags ?? ['alpha', 'beta']).join(', ')}]`,
  ];
  if (over.sensitivity) lines.push(`sensitivity: ${over.sensitivity}`);
  lines.push('---');
  return lines.join(eol) + eol + (over.body ?? 'Hello world body text.\n');
}

/** Distinct YAML keys (duplicate keys would make the front matter invalid). */
function keyLines(n: number): string {
  return Array.from({ length: n }, (_, i) => `x${i}: y\n`).join('');
}

function idN(n: number): string {
  return `mem-${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;
}

async function paths(provider: SearchProvider): Promise<string[]> {
  return (await provider.manifest()).map((m) => m.path);
}

async function rows(provider: SearchProvider): Promise<IndexedNote[]> {
  const out: IndexedNote[] = [];
  for (const p of await paths(provider)) out.push((await provider.findByPath(p))!);
  return out;
}

describe('contentHashOf', () => {
  it('ignores case and whitespace differences only', () => {
    expect(contentHashOf('  Hello\r\n\tWorld  ')).toBe(contentHashOf('hello world'));
    expect(contentHashOf('hello world')).toBe(sha256Hex('hello world'));
    expect(contentHashOf('hello worlds')).not.toBe(contentHashOf('hello world'));
  });
});

describe('reindex', () => {
  it('indexes managed notes with their metadata and the file hash equal to sha256Hex of the bytes', async () => {
    const abs = write(
      '03-Knowledge/Café notes.md',
      managed({ title: 'Coffee', tags: ['drinks', 'beans'], body: 'Espresso is strong.\n' }),
    );
    const { indexer, provider } = await setup();

    const report = await indexer.reindex();

    expect(report).toMatchObject({ scanned: 1, added: 1, updated: 0, removed: 0, skipped: 0 });
    const row = (await provider.findByPath('03-Knowledge/Café notes.md'))!;
    const bytes = fs.readFileSync(abs);
    expect(row).toMatchObject({
      managed: true,
      id: 'mem-11111111-1111-4111-8111-111111111111',
      type: 'knowledge',
      title: 'Coffee',
      status: 'draft',
      tier: 'auto',
      sensitivity: 'normal',
      tags: ['drinks', 'beans'],
      createdBy: 'claude-code',
      updated: '2026-12-02T10:00:00.000Z',
      hash: sha256Hex(bytes),
      contentHash: contentHashOf('Espresso is strong.\n'),
      size: bytes.length,
      mtimeMs: fs.statSync(abs).mtimeMs,
    });
    const store = createVaultStore({ vaultPath: vault, statePath: state });
    expect((await store.readNote('03-Knowledge/Café notes.md')).hash).toBe(row.hash);
    const hits = await provider.search({ text: 'espresso', allowedSensitivities: ALL });
    expect(hits.map((h) => h.note.path)).toEqual(['03-Knowledge/Café notes.md']);
  });

  it('defaults identity notes to private through the schema', async () => {
    write('01-Identity/Me.md', managed({ type: 'identity' }).replace('tier: auto', 'tier: canonical'));
    const { indexer, provider } = await setup();
    await indexer.reindex();
    expect((await provider.findByPath('01-Identity/Me.md'))!.sensitivity).toBe('private');
  });

  it('a note without front matter (Welcome.md style) is indexed unmanaged with sensitivity private', async () => {
    write('Welcome.md', '\n# Welcome to the vault\n\nSome text about onboarding.\n');
    write('00-System/No Heading.md', 'Just a line of text.\n');
    write('00-System/Code first.md', '```\n# not a heading\n```\n\n## Real heading ##\n');
    const { indexer, provider } = await setup();

    await indexer.reindex();

    expect(await provider.findByPath('Welcome.md')).toMatchObject({
      managed: false,
      id: null,
      type: null,
      status: null,
      tier: null,
      createdBy: null,
      updated: null,
      title: 'Welcome to the vault',
      sensitivity: 'private',
      tags: [],
    });
    expect((await provider.findByPath('00-System/No Heading.md'))!.title).toBe('No Heading');
    expect((await provider.findByPath('00-System/Code first.md'))!.title).toBe('Real heading');
  });

  it('front matter that is not valid YAML or not valid Yosai metadata is indexed unmanaged, not fatal', async () => {
    write('bad-yaml.md', '---\nid: [unclosed\n: :\n---\n# After yaml\nbody words here\n');
    write('bad-meta.md', '---\ntitle: Hand written\ntags: [x]\n---\nPlain body zebra.\n');
    write('open-fence.md', '---\nno closing fence\n# Heading in text\n');
    const { indexer, provider } = await setup();

    const report = await indexer.reindex();

    expect(report).toMatchObject({ scanned: 3, added: 3, skipped: 0 });
    for (const p of ['bad-yaml.md', 'bad-meta.md', 'open-fence.md']) {
      expect(await provider.findByPath(p)).toMatchObject({ managed: false, id: null, sensitivity: 'private' });
    }
    expect((await provider.findByPath('bad-yaml.md'))!.title).toBe('After yaml');
    expect((await provider.findByPath('bad-meta.md'))!.title).toBe('bad-meta');
    // The front matter is not part of the searchable body of an unmanaged note.
    expect(await provider.search({ text: 'zebra', allowedSensitivities: ALL })).toHaveLength(1);
    expect(await provider.search({ text: 'Hand written', allowedSensitivities: ALL })).toHaveLength(0);
  });

  it('secret notes are not indexed and are removed from the index when a note becomes secret', async () => {
    write('a.md', managed({ id: idN(1), title: 'Open', body: 'visible words\n' }));
    const secretAbs = write('s.md', managed({ id: idN(2), title: 'Hidden', sensitivity: 'secret', body: 'launchcode\n' }));
    // Not valid Yosai metadata, but it says secret: never index it as an ordinary private note.
    write('hand.md', '---\ntitle: Mine\nSensitivity: "Secret"\n---\nlaunchcode two\n');
    const { indexer, provider } = await setup();

    const report = await indexer.reindex();

    expect(report).toMatchObject({ scanned: 3, added: 1, skipped: 2 });
    expect(await paths(provider)).toEqual(['a.md']);
    expect(await provider.search({ text: 'launchcode', allowedSensitivities: ALL })).toEqual([]);

    // Now an indexed note becomes secret.
    const aAbs = path.join(vault, 'a.md');
    fs.writeFileSync(aAbs, managed({ id: idN(1), title: 'Open', sensitivity: 'secret', body: 'visible words\n' }));
    touch(aAbs, 5);
    const synced = await indexer.sync();
    expect(synced.removed).toBe(1);
    expect(await paths(provider)).toEqual([]);
    expect(await provider.search({ text: 'visible', allowedSensitivities: ALL })).toEqual([]);
    expect(fs.existsSync(secretAbs)).toBe(true);
  });

  it('.obsidian, .git, _gateway-state, .trash, non-md files, symlinks and files over 5 MB are skipped and counted', async () => {
    write('keep.md', managed());
    write('.obsidian/workspace.md', '# obsidian');
    write('.git/info/x.md', '# git');
    write('_gateway-state/audit.md', '# state');
    write('02-Projects/_gateway-state/inside.md', '# state inside');
    write('.trash/old.md', '# trash');
    write('.TRASH/upper.md', '# trash upper');
    write('image.png', 'not a note');
    write('notes.txt', 'text');
    write('big.md', Buffer.alloc(5 * 1024 * 1024 + 1, 'a'));
    write('exactly.md', Buffer.alloc(5 * 1024 * 1024, 'a'));
    // A real directory junction: lstat sees it as a link; it must not be followed.
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'leak.md'), '# leak');
    fs.symlinkSync(outside, path.join(vault, 'linked-dir'), 'junction');
    let fileLink = false;
    try {
      fs.symlinkSync(path.join(outside, 'leak.md'), path.join(vault, 'linked-file.md'), 'file');
      fileLink = true;
    } catch {
      // Creating file symlinks needs a privilege on Windows; the junction above covers links there.
    }
    const { indexer, provider } = await setup();

    const report = await indexer.reindex();

    expect(await paths(provider)).toEqual(['exactly.md', 'keep.md']);
    // big.md (size) + the junction (+ the file symlink when it could be created).
    expect(report).toMatchObject({ scanned: 3, added: 2, skipped: 2 + (fileLink ? 1 : 0) });
  });

  it('a binary file renamed .md and an invalid UTF-8 note are skipped, not fatal', async () => {
    write('good.md', managed());
    write('binary.md', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01]));
    write('latin1.md', Buffer.from('# Caf\xe9\nbody\n', 'latin1'));
    write('nul.md', Buffer.from('text\u0000more text\n'));
    const { indexer, provider } = await setup();

    const report = await indexer.reindex();

    expect(await paths(provider)).toEqual(['good.md']);
    expect(report).toMatchObject({ scanned: 4, added: 1, skipped: 3 });
  });

  it('a CRLF note with BOM is indexed with a clean title and body', async () => {
    const raw = '\uFEFF' + managed({ eol: '\r\n', title: 'Windows note', body: 'First line\r\nSecond   LINE\r\n' });
    write('crlf.md', raw);
    write('crlf-plain.md', '\uFEFF# Heading with BOM\r\n\r\nText line\r\n');
    const { indexer, provider } = await setup();

    await indexer.reindex();

    const row = (await provider.findByPath('crlf.md'))!;
    expect(row).toMatchObject({ managed: true, title: 'Windows note', tags: ['alpha', 'beta'] });
    expect(row.contentHash).toBe(contentHashOf('first line second line'));
    expect(row.hash).toBe(sha256Hex(Buffer.from(raw, 'utf8')));
    const plain = (await provider.findByPath('crlf-plain.md'))!;
    expect(plain.title).toBe('Heading with BOM');
    expect(plain.managed).toBe(false);
  });

  it('two notes with the same title both appear (distinct paths)', async () => {
    write('a/Same.md', managed({ id: idN(1), title: 'Same title', body: 'one\n' }));
    write('b/Same.md', managed({ id: idN(2), title: 'Same title', body: 'two\n' }));
    const { indexer, provider } = await setup();

    await indexer.reindex();

    const hits = await provider.search({ text: 'same title', allowedSensitivities: ALL });
    expect(hits.map((h) => h.note.path).sort()).toEqual(['a/Same.md', 'b/Same.md']);
  });

  it('keeps a row when rebuilding, replaces stale rows and drops rows for files that vanished', async () => {
    write('a.md', managed({ id: idN(1), title: 'A', body: 'one\n' }));
    const { indexer, provider } = await setup();
    await indexer.reindex();
    // A stale row for a file that no longer exists, and a row that is out of date.
    await provider.upsert(
      { ...(await provider.findByPath('a.md'))!, path: 'ghost.md', title: 'Ghost' },
      'ghost text',
    );
    await provider.upsert({ ...(await provider.findByPath('a.md'))!, title: 'Stale title' }, 'stale');

    const report = await indexer.reindex();

    expect(report).toMatchObject({ scanned: 1, added: 0, updated: 1, removed: 1 });
    expect(await paths(provider)).toEqual(['a.md']);
    expect((await provider.findByPath('a.md'))!.title).toBe('A');
    expect(await provider.search({ text: 'stale', allowedSensitivities: ALL })).toEqual([]);
  });

  it('does not abort when a file cannot be read: it is skipped, counted and its old row dropped', async () => {
    write('ok.md', managed({ id: idN(1) }));
    const lockedAbs = write('locked.md', managed({ id: idN(2), title: 'Locked' }));
    const { indexer, provider } = await setup();
    await indexer.reindex();
    expect(await paths(provider)).toEqual(['locked.md', 'ok.md']);

    const realRead = fs.promises.readFile.bind(fs.promises);
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (String(file) === lockedAbs) return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      return (realRead as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    }) as typeof fs.promises.readFile);

    const report = await indexer.reindex();

    expect(report).toMatchObject({ scanned: 2, skipped: 1, removed: 1 });
    expect(await paths(provider)).toEqual(['ok.md']);

    vi.restoreAllMocks();
    const healed = await indexer.sync();
    expect(healed).toMatchObject({ added: 1, skipped: 0 });
    expect(await paths(provider)).toEqual(['locked.md', 'ok.md']);
  });

  it('throws a clear error when the vault folder does not exist', async () => {
    const provider = await openProvider();
    const indexer = createIndexer({ vaultPath: path.join(tmp, 'missing'), provider });
    await expect(indexer.reindex()).rejects.toMatchObject({ name: 'StorageError', code: 'READ_FAILED' });
  });
});

describe('sync', () => {
  it('picks up an edited, a new, a deleted and a renamed file and does not re-read unchanged files', async () => {
    write('keep.md', managed({ id: idN(1), title: 'Keep', body: 'unchanged\n' }));
    const editAbs = write('edit.md', managed({ id: idN(2), title: 'Edit', body: 'before\n' }));
    write('delete.md', managed({ id: idN(3), title: 'Delete' }));
    write('old name.md', managed({ id: idN(4), title: 'Moves' }));
    const { indexer, provider } = await setup();
    await indexer.reindex();
    upserts.length = 0;

    const nothing = await indexer.sync();
    expect(nothing).toEqual({ scanned: 4, added: 0, updated: 0, removed: 0, skipped: 0 });
    expect(upserts).toEqual([]);

    fs.writeFileSync(editAbs, managed({ id: idN(2), title: 'Edit', body: 'after the edit\n' }));
    touch(editAbs, 10);
    write('new.md', managed({ id: idN(5), title: 'New' }));
    fs.rmSync(path.join(vault, 'delete.md'));
    fs.renameSync(path.join(vault, 'old name.md'), path.join(vault, 'new name.md'));

    const report = await indexer.sync();

    expect(report).toEqual({ scanned: 4, added: 2, updated: 1, removed: 2, skipped: 0 });
    expect(upserts.sort()).toEqual(['edit.md', 'new name.md', 'new.md']);
    expect(await paths(provider)).toEqual(['edit.md', 'keep.md', 'new name.md', 'new.md']);
    expect(await provider.search({ text: 'after the edit', allowedSensitivities: ALL })).toHaveLength(1);
    expect(await provider.search({ text: 'before', allowedSensitivities: ALL })).toHaveLength(0);
  });

  it('a rename that only changes the case ends with exactly one row, in the on-disk case', async () => {
    const a = write('Folder/Alpha.md', managed({ id: idN(1) }));
    const { indexer, provider } = await setup();
    await indexer.reindex();

    fs.renameSync(a, path.join(vault, 'Folder', 'alpha.md'));
    await indexer.sync();
    expect(await paths(provider)).toEqual(['Folder/alpha.md']);

    // Same through indexPath, asked with the old spelling of file and folder.
    fs.renameSync(path.join(vault, 'Folder', 'alpha.md'), path.join(vault, 'Folder', 'ALPHA.md'));
    if (process.platform === 'win32') {
      expect(await indexer.indexPath('folder/alpha.md')).toBe('indexed');
      expect(await paths(provider)).toEqual(['Folder/ALPHA.md']);
    }
  });

  it('removes rows for files that grew past 5 MB, turned binary or became unreadable text', async () => {
    const big = write('grows.md', managed({ id: idN(1) }));
    const bin = write('turns.md', managed({ id: idN(2) }));
    const { indexer, provider } = await setup();
    await indexer.reindex();
    expect(await paths(provider)).toEqual(['grows.md', 'turns.md']);

    fs.writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 10, 'x'));
    touch(big, 10);
    fs.writeFileSync(bin, Buffer.from([0xff, 0xfe, 0xfd]));
    touch(bin, 10);

    const report = await indexer.sync();

    expect(report).toMatchObject({ scanned: 2, removed: 2, skipped: 2 });
    expect(await paths(provider)).toEqual([]);
  });

  it('full reindex yields the same rows as incremental sync after the same edits', async () => {
    write('a.md', managed({ id: idN(1), title: 'A', body: 'alpha\n' }));
    const editAbs = write('b.md', managed({ id: idN(2), title: 'B', body: 'bravo\n' }));
    write('gone.md', managed({ id: idN(3), title: 'Gone' }));
    write('secret later.md', managed({ id: idN(4), title: 'Soon secret' }));
    write('Hand.md', '# Hand written\n');
    const { indexer, provider } = await setup();
    await indexer.reindex();

    fs.writeFileSync(editAbs, managed({ id: idN(2), title: 'B2', body: 'bravo two\n', tags: ['new'] }));
    touch(editAbs, 10);
    fs.rmSync(path.join(vault, 'gone.md'));
    const secretAbs = path.join(vault, 'secret later.md');
    fs.writeFileSync(secretAbs, managed({ id: idN(4), title: 'Soon secret', sensitivity: 'secret' }));
    touch(secretAbs, 10);
    write('c/New.md', managed({ id: idN(5), title: 'C' }));
    write('Hand.md', '# Hand written again\n');
    touch(path.join(vault, 'Hand.md'), 10);
    await indexer.sync();
    const incremental = await rows(provider);

    const second = await openProvider(path.join(state, 'index', 'second.sqlite'));
    await createIndexer({ vaultPath: vault, provider: second }).reindex();
    const full = await rows(second);

    expect(full).toEqual(incremental);
    expect(full.map((r) => r.path)).toEqual(['Hand.md', 'a.md', 'b.md', 'c/New.md']);
  });
});

describe('indexPath', () => {
  it('re-indexes one note and removes it when the file is gone', async () => {
    const abs = write('03-Knowledge/One.md', managed({ id: idN(1), title: 'One', body: 'first\n' }));
    write('Other.md', managed({ id: idN(2), title: 'Other' }));
    const { indexer, provider } = await setup();

    expect(await indexer.indexPath('03-Knowledge/One.md')).toBe('indexed');
    expect(await paths(provider)).toEqual(['03-Knowledge/One.md']);

    fs.writeFileSync(abs, managed({ id: idN(1), title: 'One edited', body: 'second\n' }));
    // Backslashes and a differently written path are accepted.
    expect(await indexer.indexPath('03-Knowledge\\One.md')).toBe('indexed');
    expect((await provider.findByPath('03-Knowledge/One.md'))!.title).toBe('One edited');
    expect(await provider.search({ text: 'second', allowedSensitivities: ALL })).toHaveLength(1);

    fs.rmSync(abs);
    expect(await indexer.indexPath('03-Knowledge/One.md')).toBe('removed');
    expect(await paths(provider)).toEqual([]);
    // Nothing to remove the second time.
    expect(await indexer.indexPath('03-Knowledge/One.md')).toBe('skipped');
  });

  it('removes the row when the note became secret or is no longer a plain valid file', async () => {
    const abs = write('n.md', managed({ id: idN(1) }));
    const { indexer, provider } = await setup();
    await indexer.indexPath('n.md');

    fs.writeFileSync(abs, managed({ id: idN(1), sensitivity: 'secret' }));
    expect(await indexer.indexPath('n.md')).toBe('removed');
    expect(await paths(provider)).toEqual([]);
    expect(await indexer.indexPath('n.md')).toBe('skipped');

    fs.writeFileSync(abs, managed({ id: idN(1) }));
    expect(await indexer.indexPath('n.md')).toBe('indexed');
    fs.writeFileSync(abs, Buffer.from([0xff, 0xfe]));
    expect(await indexer.indexPath('n.md')).toBe('removed');
  });

  it('skips reserved, excluded, traversing, absolute, non-md and missing-parent paths without throwing', async () => {
    write('ok.md', managed());
    write('.trash/x.md', managed());
    write('.obsidian/x.md', managed());
    write('file.txt', 'x');
    fs.mkdirSync(path.join(vault, 'dir.md'));
    const { indexer, provider } = await setup();

    for (const bad of [
      '../outside.md',
      '..\\outside.md',
      'a/../../outside.md',
      '.obsidian/x.md',
      '.git/config.md',
      '_gateway-state/x.md',
      '.trash/x.md',
      'CON.md',
      'file.txt',
      'dir.md',
      'C:\\Windows\\x.md',
      '/etc/x.md',
      '',
      'trailing./x.md',
      'no/such/dir/x.md',
    ]) {
      expect(await indexer.indexPath(bad), bad).toBe('skipped');
    }
    expect(await paths(provider)).toEqual([]);
    expect(await indexer.indexPath('ok.md')).toBe('indexed');
  });

  it('does not follow a junction out of the vault', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'leak.md'), '# leak');
    fs.symlinkSync(outside, path.join(vault, 'linked'), 'junction');
    const { indexer, provider } = await setup();

    expect(await indexer.indexPath('linked/leak.md')).toBe('skipped');
    expect(await paths(provider)).toEqual([]);
  });
});

describe('contentHashOf and empty bodies', () => {
  it('isEmptyBody is true for nothing but whitespace, and those bodies all share one content hash', () => {
    expect(isEmptyBody('')).toBe(true);
    expect(isEmptyBody(' \r\n\t \n')).toBe(true);
    expect(isEmptyBody('x')).toBe(false);
    expect(contentHashOf('')).toBe(contentHashOf('  \n '));
  });
});

describe('title scan stays linear', () => {
  it('a note of 200 000 spaces, and a heading with 200 000 inner spaces, index quickly with sane titles', async () => {
    write('spaces only.md', ' '.repeat(200_000));
    write('heading spaces.md', `# a${' '.repeat(200_000)}b\n`);
    write('trailing spaces.md', `#${' '.repeat(200_000)}\nSecond\n`);
    write('long title.md', `# ${'word '.repeat(2000)}\n`);
    write('many hashes.md', `# ${'#'.repeat(200_000)}\n`);
    const { indexer, provider } = await setup();

    const started = performance.now();
    const report = await indexer.reindex();
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(report).toMatchObject({ scanned: 5, added: 5 });
    expect((await provider.findByPath('spaces only.md'))!.title).toBe('spaces only');
    expect((await provider.findByPath('heading spaces.md'))!.title).toBe('a');
    expect((await provider.findByPath('trailing spaces.md'))!.title).toBe('trailing spaces');
    expect((await provider.findByPath('long title.md'))!.title.length).toBeLessThanOrEqual(200);
    expect((await provider.findByPath('many hashes.md'))!.title.length).toBeLessThanOrEqual(200);
  });

  it('only looks at the first lines for a heading', async () => {
    write('late.md', `${'text\n'.repeat(500)}# Too late\n`);
    const { indexer, provider } = await setup();
    await indexer.reindex();
    expect((await provider.findByPath('late.md'))!.title).toBe('late');
  });
});

describe('secret detection fails closed', () => {
  const BS = String.fromCharCode(92);
  const bigSplitKey =
    '---\n{' +
    managed().split('\n').slice(1, 12).join(', ') +
    ',\n' +
    Array.from({ length: 600 }, (_, i) => `k${i}: v,\n`).join('') +
    ' sensitivity\n: secret}\n---\nbody words\n';
  const asCrlfBom = (s: string): string => '\uFEFF' + s.replace(/\n/g, '\r\n');
  const SECRET: Record<string, string> = {
    'unterminated fence': '---\nsensitivity: secret\nsome text',
    'quoted key': '---\n"sensitivity": secret\n---\nbody words\n',
    'single quoted key and value, spaced': "---\n'Sensitivity' :   'SECRET'\n---\nbody words\n",
    'flow list': '---\nsensitivity: [secret]\n---\nbody words\n',
    'block list': '---\nsensitivity:\n  - normal\n  - secret\n---\nbody words\n',
    'terminated, capital S': '---\ntitle: x\nsensitivity: Secret\n---\nbody words\n',
    'yaml escape': '---\nsensitivity: "\\x73ecret"\n---\nbody words\n',
    'flow mapping': '---\n{sensitivity: secret}\n---\nbody words\n',
    'comment after value': '---\nsensitivity: secret # keep out\n---\nbody words\n',
    'unterminated crlf bom': asCrlfBom('---\nsensitivity: secret\nsome text'),
    'flow list crlf bom': asCrlfBom('---\nsensitivity: [secret]\n---\nbody words\n'),
    'terminated crlf bom': asCrlfBom('---\ntitle: x\nsensitivity: Secret\n---\nbody words\n'),
    'managed note with a differently cased key': managed().replace(/\n---\n/, '\nSensitivity: secret\n---\n'),
    'value on the next line': '---\nsensitivity:\nsecret\n---\nbody words\n',
    'alias': '---\nx: &a secret\nsensitivity: *a\n---\nbody words\n',
    'tag': '---\nsensitivity: !!str secret\n---\nbody words\n',
    'explicit key': '---\n? sensitivity\n: secret\n---\nbody words\n',
    'space before colon': '---\nsensitivity :  secret\n---\nbody words\n',
    'tab indented': '---\n\tsensitivity: secret\n---\nbody words\n',
    'nested map': '---\nmeta:\n  sensitivity: secret\n---\nbody words\n',
    'duplicate keys, one secret': '---\nsensitivity: normal\nsensitivity: secret\n---\nbody words\n',
    'list item key': '---\n- sensitivity: secret\n---\nbody words\n',
    'after a comma in a flow map': '---\n{title: x, sensitivity: secret}\n---\nbody words\n',
    'secretive is not a plain literal': '---\nsensitivity: secretive\n---\nbody words\n',
    'escaped key': '---\n"sens\\x69tivity": secret\n---\nbody words\n',
    'trailing-space fence line inside': '---\ntitle: x\n--- \nsensitivity: secret\n---\nbody words\n',
    'document end line inside': '---\ntitle: x\n...\nsensitivity: secret\n---\nbody words\n',
    'unterminated, key after line 100': `---\n${'k: v\n'.repeat(300)}sensitivity: secret\n`,
    'terminated, key after line 500': `---\n${'k: v\n'.repeat(900)}sensitivity: secret\n---\nbody words\n`,
    'explicit key over several lines': '---\n?\n  sensitivity\n: secret\n---\nbody words\n',
    'explicit key in a flow map': '---\n{? sensitivity : secret}\n---\nbody words\n',
    'explicit key after a comma in a flow map': '---\n{a: 1, ? sensitivity : secret}\n---\nbody words\n',
    'explicit key with an escaped spelling': '---\n? "sens\\x69tivity"\n: secret\n---\nbody words\n',
    'anchor on the key': '---\n&a sensitivity: secret\n---\nbody words\n',
    'tag on the key': '---\n!!str sensitivity: secret\n---\nbody words\n',
    'anchor and tag on the key': '---\n&a !t "sensitivity": secret\n---\nbody words\n',
    'key beyond the 2000 character line cap': `---\n{a: ${'y'.repeat(3000)}, sensitivity: secret}\n---\nbody words\n`,
    'stray CR fence inside an LF note': '---\ntitle: x\n---\r\nsensitivity: secret\n---\nbody words\n',
    'lone LF fence inside a CRLF note': '---\r\ntitle: x\r\n---\nsensitivity: secret\r\n---\r\nbody words\r\n',
    // Reviewer repros: key split from its colon, escaped line break in a key, key hidden by the line cap.
    'flow key split from its colon': '---\n{sensitivity\n: secret}\n---\nbody words\n',
    'quoted flow key split from its colon': '---\n{"sensitivity"\n: secret}\n---\nbody words\n',
    'anchored flow key split from its colon': '---\n{&a sensitivity\n: secret}\n---\nbody words\n',
    'commented flow key split from its colon': '---\n{sensitivity # c\n: secret}\n---\nbody words\n',
    'escaped line break inside a double-quoted key': `---\n{"sens${BS}\nitivity": secret}\n---\nbody words\n`,
    'over-long line with a quoted key': `---\n{a: ${'y'.repeat(3000)}, "sensitivity": secret}\n---\nbody words\n`,
    'CRLF note with a bare-LF line before the fence': '---\r\ntitle: x\r\n# c\n---\r\nsensitivity: secret\r\n---\r\nbody words\r\n',
    'oversized note with a split key, not parsed': bigSplitKey,
    // Documented price of never parsing hostile YAML: an unmanaged note whose front matter mentions the
    // word, or has any backslash, is not indexed (it stays on disk untouched).
    'unmanaged note with sensitivity normal': '---\ntitle: x\nsensitivity: normal\n---\nbody\n',
    'unmanaged note mentioning the word in a title': '---\ntitle: "Sensitivity: how secret notes work"\n---\nbody\n',
    'unmanaged note mentioning the word in another value': '---\ndescription: sensitivity: secret\n---\nbody\n',
    'unmanaged note with a tag called sensitivity': '---\ntags: [sensitivity, topic]\n---\nbody\n',
    'unmanaged note with a Windows path': `---\ntitle: x\npath: C:${BS}Users${BS}me\n---\nbody\n`,
    'horizontal rule then text mentioning the word': '---\n\nsensitivity is a topic\n',
  };
  const VISIBLE: Record<string, string> = {
    'valid managed note, the words in the body': managed({ body: 'sensitivity: secret appears in the body\n' }),
    'managed note with sensitivity normal': managed({ sensitivity: 'normal' }),
    'managed note with sensitivity private': managed({ sensitivity: 'private' }),
    'managed note with a quoted title mention': managed({ title: '"Sensitivity: how secret notes work"' }),
    'managed note with a tag called sensitivity': managed({ tags: ['sensitivity', 'secret'] }),
    'managed note with normal and a comment': managed().replace(/\n---\n/, '\nsensitivity: normal # not secret\n---\n'),
    'managed note with a quoted private': managed().replace(/\n---\n/, '\nsensitivity: "private"\n---\n'),
    'words in the body after a terminated fence': '---\ntitle: x\n---\nsensitivity: secret\n',
    'words in a note without front matter': 'Plain text\nsensitivity: secret\n',
    'a note with front matter that does not mention it': '---\ntitle: x\n---\nbody\n',
    'an explicit key that is not about sensitivity': '---\ntitle: x\n? other\n: value\n---\nbody\n',
    'a long line without the word': `---\ndescription: ${'y'.repeat(5000)}\n---\nbody\n`,
  };

  it('does not index any of the secret forms, and removes rows that turn into one', async () => {
    const names = Object.keys(SECRET);
    for (const [i, name] of names.entries()) write(`s${i}.md`, managed({ id: idN(i + 1), title: name }));
    for (const [i, name] of Object.keys(VISIBLE).entries()) write(`v${i}.md`, `# ${name}\n`);
    const { indexer, provider } = await setup();
    await indexer.reindex();
    expect(await paths(provider)).toHaveLength(names.length + Object.keys(VISIBLE).length);

    for (const [i, name] of names.entries()) {
      const abs = path.join(vault, `s${i}.md`);
      fs.writeFileSync(abs, SECRET[name]!);
      touch(abs, 10);
    }
    for (const [i, name] of Object.keys(VISIBLE).entries()) {
      const abs = path.join(vault, `v${i}.md`);
      fs.writeFileSync(abs, VISIBLE[name]!);
      touch(abs, 10);
    }
    const report = await indexer.sync();

    const left = await paths(provider);
    expect(left.filter((p) => p.startsWith('s')), 'secret rows left').toEqual([]);
    expect(left.filter((p) => p.startsWith('v'))).toHaveLength(Object.keys(VISIBLE).length);
    expect(report.removed).toBe(names.length);

    // A fresh rebuild agrees, and nothing of them is searchable.
    const second = await openProvider(path.join(state, 'index', 'second.sqlite'));
    await createIndexer({ vaultPath: vault, provider: second }).reindex();
    expect(await paths(second)).toEqual(left);
    expect(await second.search({ text: 'some text', allowedSensitivities: ALL })).toEqual([]);
  });
});

describe('adversarial lines stay linear', () => {
  it('property, flow and anchor runs on 2 000-character lines (5 MB each) reindex in under 2 s', async () => {
    const BS = String.fromCharCode(92);
    // A leading backslash makes every line a candidate for the key scan.
    const unit = (u: string): string => BS + u.repeat(Math.ceil(1990 / u.length)).slice(0, 1989) + '\n';
    const patterns = [`${BS} {&`, '{&', ',!', '{&!', '{&a&', '&{ ', '!, '];
    for (const [i, p] of patterns.entries()) {
      const lines = unit(p).repeat(2600);
      write(`closed ${i}.md`, `---\n${lines}---\nbody words\n`);
      write(`open ${i}.md`, `---\n${lines}`);
    }
    const { indexer } = await setup();

    const started = performance.now();
    const report = await indexer.reindex();
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(report.scanned).toBe(patterns.length * 2);
    expect(report.added + report.skipped).toBe(patterns.length * 2);
  });
});

describe('sturdier sync', () => {
  it('keeps the rows under a folder that cannot be listed, and counts it as skipped', async () => {
    write('sub/in sub.md', managed({ id: idN(1) }));
    write('sub/deeper/in deeper.md', managed({ id: idN(2) }));
    write('top.md', managed({ id: idN(3) }));
    const { indexer, provider } = await setup();
    await indexer.reindex();

    const realReaddir = fs.promises.readdir.bind(fs.promises) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'readdir').mockImplementation(((dir: unknown, ...rest: unknown[]) => {
      if (String(dir) === path.join(vault, 'sub')) return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      return realReaddir(dir, ...rest);
    }) as unknown as typeof fs.promises.readdir);

    const report = await indexer.sync();

    expect(report).toMatchObject({ scanned: 1, removed: 0, skipped: 1 });
    expect(await paths(provider)).toEqual(['sub/deeper/in deeper.md', 'sub/in sub.md', 'top.md']);

    vi.restoreAllMocks();
    fs.rmSync(path.join(vault, 'sub'), { recursive: true });
    expect(await indexer.sync()).toMatchObject({ removed: 2 });
  });

  it('keeps the row of a file that cannot be stat-ed, but a vanished file (ENOENT) is gone', async () => {
    const busy = write('busy.md', managed({ id: idN(1) }));
    const vanished = write('vanished.md', managed({ id: idN(2) }));
    const { indexer, provider } = await setup();
    await indexer.reindex();

    const realLstat = fs.promises.lstat.bind(fs.promises) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (String(file) === busy) return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      if (String(file) === vanished) return Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      return realLstat(file, ...rest);
    }) as unknown as typeof fs.promises.lstat);

    const report = await indexer.sync();

    expect(report).toMatchObject({ scanned: 0, removed: 1, skipped: 1 });
    expect(await paths(provider)).toEqual(['busy.md']);
  });

  it('does not re-read files it already decided are not indexable until they change', async () => {
    write('secret.md', managed({ id: idN(1), sensitivity: 'secret' }));
    const binAbs = write('binary.md', Buffer.from([0xff, 0xfe, 0x00]));
    write('fine.md', managed({ id: idN(2) }));
    const { indexer, provider } = await setup();
    const realRead = fs.promises.readFile.bind(fs.promises) as (...a: unknown[]) => Promise<unknown>;
    const reads: string[] = [];
    vi.spyOn(fs.promises, 'readFile').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      reads.push(path.basename(String(file)));
      return realRead(file, ...rest);
    }) as unknown as typeof fs.promises.readFile);

    await indexer.sync();
    expect(reads.sort()).toEqual(['binary.md', 'fine.md', 'secret.md']);

    reads.length = 0;
    const again = await indexer.sync();
    expect(reads).toEqual([]);
    expect(again).toMatchObject({ scanned: 3, added: 0, skipped: 2 });

    fs.writeFileSync(binAbs, managed({ id: idN(3), title: 'Now text' }));
    touch(binAbs, 10);
    reads.length = 0;
    expect(await indexer.sync()).toMatchObject({ added: 1, skipped: 1 });
    expect(reads).toEqual(['binary.md']);
    expect(await paths(provider)).toEqual(['binary.md', 'fine.md']);

    // reindex is the documented heal and always re-reads.
    reads.length = 0;
    await indexer.reindex();
    expect(reads.sort()).toEqual(['binary.md', 'fine.md', 'secret.md']);
  });
});

describe('bounded front-matter handling', () => {
  it('pathological front matter never hangs the run and is indexed as an unmanaged private note', async () => {
    const bodyTail = '\n---\nbody words\n';
    const cases: Record<string, string> = {
      'unterminated question marks': '---\n' + '? '.repeat(1000),
      'terminated question marks': '---\n' + '? '.repeat(1000) + bodyTail,
      'unterminated quotes': '---\n' + '"'.repeat(190_000),
      'terminated quotes': '---\n' + '"'.repeat(190_000) + bodyTail,
      'unterminated brackets': '---\n' + '['.repeat(4_000_000),
      'terminated brackets': '---\n' + '['.repeat(4_000_000) + bodyTail,
      'terminated braces': '---\n' + '{'.repeat(40_000) + bodyTail,
      'many key lines': '---\n' + 'k: v\n'.repeat(20_000) + '---\nbody words\n',
      'one huge line': '---\n' + 'a'.repeat(4_000_000) + '\n---\nbody words\n',
      'flow starts and question marks': '---\n' + '{,? '.repeat(1_000_000) + '\n---\nbody words\n',
      'many explicit marker lines': '---\n' + '?\n'.repeat(200_000) + '---\nbody words\n',
      'stray CRs': '---\n' + '---\r\n'.repeat(100_000) + '---\nbody words\n',
    };
    for (const [name, content] of Object.entries(cases)) write(`${name}.md`, content);
    const { indexer, provider } = await setup();

    const started = performance.now();
    const report = await indexer.reindex();
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2000);
    expect(report).toMatchObject({ scanned: Object.keys(cases).length, added: Object.keys(cases).length, skipped: 0 });
    for (const name of Object.keys(cases)) {
      expect(await provider.findByPath(`${name}.md`), name).toMatchObject({ managed: false, sensitivity: 'private' });
    }
  });

  it('does not parse front matter over 500 lines, 32 KB or with explicit keys: valid metadata still means unmanaged', async () => {
    write('long.md', managed().replace(/\n---\n/, `\n${keyLines(600)}---\n`));
    write('wide.md', managed().replace(/\n---\n/, `\nnote: ${'w'.repeat(40_000)}\n---\n`));
    write('explicit.md', managed().replace(/\n---\n/, '\n? extra\n: value\n---\n'));
    write('ok.md', managed({ id: idN(9) }).replace(/\n---\n/, `\n${keyLines(100)}---\n`));
    const { indexer, provider } = await setup();

    await indexer.reindex();

    for (const p of ['long.md', 'wide.md', 'explicit.md']) {
      expect(await provider.findByPath(p), p).toMatchObject({ managed: false, id: null, sensitivity: 'private' });
    }
    expect(await provider.findByPath('ok.md')).toMatchObject({ managed: true });
  });

  it('a secret note is still caught when its front matter is too big to parse', async () => {
    write('big secret.md', managed().replace(/\n---\n/, `\n${keyLines(600)}sensitivity: secret\n---\n`));
    const { indexer, provider } = await setup();
    const report = await indexer.reindex();
    expect(report).toMatchObject({ added: 0, skipped: 1 });
    expect(await paths(provider)).toEqual([]);
  });
});

describe('indexPath when the file cannot be inspected', () => {
  it('leaves the row alone when lstat fails with something other than ENOENT', async () => {
    const abs = write('n.md', managed({ id: idN(1) }));
    const { indexer, provider } = await setup();
    expect(await indexer.indexPath('n.md')).toBe('indexed');

    const real = fs.realpathSync.native(abs);
    const realLstat = fs.promises.lstat.bind(fs.promises) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(fs.promises, 'lstat').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (String(file) === real) return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      return realLstat(file, ...rest);
    }) as unknown as typeof fs.promises.lstat);

    expect(await indexer.indexPath('n.md')).toBe('skipped');
    expect(await paths(provider)).toEqual(['n.md']);
  });
});
