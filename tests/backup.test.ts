import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backupFile, listBackups } from '../src/storage/backup.js';
import { StorageError } from '../src/storage/errors.js';
import { sha256Hex } from '../src/storage/hash.js';

let dir: string;
let statePath: string;
let vault: string;
const at = (iso: string) => ({ now: (): Date => new Date(iso) });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai backup '));
  statePath = path.join(dir, 'state');
  vault = path.join(dir, 'vault');
  fs.mkdirSync(statePath);
  fs.mkdirSync(vault);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const write = (rel: string, data: string | Buffer): string => {
  const abs = path.join(vault, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  return abs;
};

const backupsDir = (rel: string): string => path.join(statePath, 'backups', 'files', ...rel.split('/'));

async function rejectsWriteFailed(p: Promise<unknown>): Promise<void> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(StorageError);
  expect((err as StorageError).code).toBe('WRITE_FAILED');
}

describe('backupFile', () => {
  it('backs up an existing file byte for byte and returns its path', async () => {
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0xc3, 0x28, 0x68, 0x69]); // not valid UTF-8, has CRLF
    const abs = write('Notes/a.md', bytes);

    const result = await backupFile(statePath, 'Notes/a.md', abs, at('2026-12-05T14:30:12.123Z'));

    const expectedName = `20261205T143012123-${sha256Hex(bytes).slice(0, 8)}.bak`;
    expect(result).toBe(path.join(backupsDir('Notes/a.md'), expectedName));
    expect(fs.readFileSync(result as string).equals(bytes)).toBe(true);
    expect(fs.readFileSync(abs).equals(bytes)).toBe(true); // source untouched
  });

  it('backs up an empty file', async () => {
    const abs = write('empty.md', '');
    const result = await backupFile(statePath, 'empty.md', abs, at('2026-12-05T14:30:12.123Z'));
    expect(result).toMatch(/20261205T143012123-e3b0c442\.bak$/);
    expect(fs.readFileSync(result as string)).toHaveLength(0);
  });

  it('returns null when the file does not exist', async () => {
    const result = await backupFile(statePath, 'Notes/missing.md', path.join(vault, 'Notes', 'missing.md'));
    expect(result).toBeNull();
    expect(fs.existsSync(path.join(statePath, 'backups'))).toBe(false);
  });

  it('wraps other read failures (source is a directory) as WRITE_FAILED', async () => {
    fs.mkdirSync(path.join(vault, 'adir'));
    await rejectsWriteFailed(backupFile(statePath, 'adir', path.join(vault, 'adir')));
  });

  it('two backups in the same millisecond get different names and both survive', async () => {
    const abs = write('Notes/a.md', 'same content');
    const opts = at('2026-12-05T14:30:12.123Z');

    const first = await backupFile(statePath, 'Notes/a.md', abs, opts);
    const second = await backupFile(statePath, 'Notes/a.md', abs, opts);
    const third = await backupFile(statePath, 'Notes/a.md', abs, opts);

    expect(new Set([first, second, third]).size).toBe(3);
    for (const p of [first, second, third]) expect(fs.readFileSync(p as string, 'utf8')).toBe('same content');
    expect(fs.readdirSync(backupsDir('Notes/a.md'))).toHaveLength(3);
  });

  it('same millisecond with different content: both survive and the later one lists as newer', async () => {
    const abs = write('Notes/a.md', 'v1');
    const opts = at('2026-12-05T14:30:12.123Z');
    const first = await backupFile(statePath, 'Notes/a.md', abs, opts);
    fs.writeFileSync(abs, 'v2');
    const second = await backupFile(statePath, 'Notes/a.md', abs, opts);

    const listed = await listBackups(statePath, 'Notes/a.md');
    expect(listed.map((b) => b.path)).toEqual([second, first]);
  });

  it('never overwrites an existing backup, even when it appears after the directory was listed', async () => {
    const abs = write('Notes/a.md', 'new content');
    const dirPath = backupsDir('Notes/a.md');
    fs.mkdirSync(dirPath, { recursive: true });
    const taken = path.join(dirPath, `20261205T143012123-${sha256Hex('new content').slice(0, 8)}.bak`);
    fs.writeFileSync(taken, 'precious');

    // Simulate losing the race: the directory listing does not show the existing file.
    const realReaddir = fs.promises.readdir.bind(fs.promises);
    let calls = 0;
    vi.spyOn(fs.promises, 'readdir').mockImplementation(((...args: unknown[]) => {
      calls++;
      if (calls === 1) return Promise.resolve([]);
      return (realReaddir as (...a: unknown[]) => unknown)(...args);
    }) as unknown as typeof fs.promises.readdir);

    const result = await backupFile(statePath, 'Notes/a.md', abs, at('2026-12-05T14:30:12.123Z'));

    expect(result).not.toBe(taken);
    expect(fs.readFileSync(taken, 'utf8')).toBe('precious');
    expect(fs.readFileSync(result as string, 'utf8')).toBe('new content');
  });

  it('wraps a failure to create the backups folder as WRITE_FAILED', async () => {
    const abs = write('Notes/a.md', 'content');
    // A file where the backups directory should be makes mkdir fail.
    fs.writeFileSync(path.join(statePath, 'backups'), 'not a directory');
    await rejectsWriteFailed(backupFile(statePath, 'Notes/a.md', abs));
  });
});

describe('listBackups', () => {
  it('returns [] when there are no backups', async () => {
    expect(await listBackups(statePath, 'Notes/none.md')).toEqual([]);
  });

  it('returns newest first with the hash prefix and a parsed takenAt', async () => {
    const abs = write('Notes/a.md', 'v1');
    const p1 = await backupFile(statePath, 'Notes/a.md', abs, at('2026-12-05T14:30:12.123Z'));
    fs.writeFileSync(abs, 'v2');
    const p2 = await backupFile(statePath, 'Notes/a.md', abs, at('2026-12-05T14:30:12.124Z'));
    fs.writeFileSync(abs, 'v3');
    const p3 = await backupFile(statePath, 'Notes/a.md', abs, at('2027-01-02T03:04:05.006Z'));

    const listed = await listBackups(statePath, 'Notes/a.md');
    expect(listed).toEqual([
      { path: p3, takenAt: '2027-01-02T03:04:05.006Z', hash8: sha256Hex('v3').slice(0, 8) },
      { path: p2, takenAt: '2026-12-05T14:30:12.124Z', hash8: sha256Hex('v2').slice(0, 8) },
      { path: p1, takenAt: '2026-12-05T14:30:12.123Z', hash8: sha256Hex('v1').slice(0, 8) },
    ]);
  });

  it('orders same-millisecond backups by counter, later is newer', async () => {
    const abs = write('Notes/a.md', 'same');
    const opts = at('2026-12-05T14:30:12.123Z');
    const paths: string[] = [];
    for (let i = 0; i < 12; i++) paths.push((await backupFile(statePath, 'Notes/a.md', abs, opts)) as string);

    const listed = await listBackups(statePath, 'Notes/a.md');
    expect(listed.map((b) => b.path)).toEqual([...paths].reverse()); // 10 > 9 numerically, not as text
    expect(new Set(listed.map((b) => b.takenAt))).toEqual(new Set(['2026-12-05T14:30:12.123Z']));
  });

  it('ignores non-.bak files, names that do not match, impossible dates and sub-folders', async () => {
    const abs = write('Notes/a.md', 'v1');
    const good = (await backupFile(statePath, 'Notes/a.md', abs, at('2026-12-05T14:30:12.123Z'))) as string;
    const d = backupsDir('Notes/a.md');
    fs.writeFileSync(path.join(d, '20261205T143012123-deadbeef.txt'), 'x');
    fs.writeFileSync(path.join(d, 'notes.bak'), 'x');
    fs.writeFileSync(path.join(d, '20261205T143012123-DEADBEEF.bak'), 'x'); // uppercase hash
    fs.writeFileSync(path.join(d, '20261205T143012123-deadbee.bak'), 'x'); // 7 hex
    fs.writeFileSync(path.join(d, '20261305T143012123-deadbeef.bak'), 'x'); // month 13
    fs.writeFileSync(path.join(d, '20261205T253012123-deadbeef.bak'), 'x'); // hour 25
    fs.mkdirSync(path.join(d, '20261205T143012124-deadbeef.bak')); // a directory

    const listed = await listBackups(statePath, 'Notes/a.md');
    expect(listed.map((b) => b.path)).toEqual([good]);
  });

  it('keeps backups of different files apart', async () => {
    const a = write('a.md', 'a');
    const b = write('b.md', 'b');
    await backupFile(statePath, 'a.md', a, at('2026-12-05T14:30:12.123Z'));
    await backupFile(statePath, 'b.md', b, at('2026-12-05T14:30:12.123Z'));
    expect(await listBackups(statePath, 'a.md')).toHaveLength(1);
    expect(await listBackups(statePath, 'b.md')).toHaveLength(1);
  });
});

describe('relPath containment', () => {
  const evil = [
    '../escape.md',
    'Notes/../../escape.md',
    'Notes/../escape.md',
    '..',
    '.',
    '',
    '/abs/escape.md',
    '\\abs\\escape.md',
    'C:/escape.md',
    'C:\\escape.md',
    'c:escape.md',
    '..\\..\\escape.md',
    'Notes\\..\\..\\escape.md',
    'Notes\\a.md',
    'Notes//a.md',
    'Notes/a.md/',
    'Notes/./a.md',
    'Notes/a.md.',
    'Notes/a.md ',
    'Notes/CON',
    'Notes/nul.md',
    'Notes/COM1.txt',
    'Notes/lpt9.md',
    'Notes/a:stream.md',
    'Notes/a?.md',
    'Notes/a*.md',
    'Notes/a<b>.md',
    'Notes/a"b.md',
    'Notes/a|b.md',
    'Notes/a\u0000b.md',
    '//server/share/x.md',
    '\\\\server\\share\\x.md',
  ];

  it.each(evil)('a relPath of %j cannot escape the backups folder', async (rel) => {
    const abs = write('src.md', 'content');
    await rejectsWriteFailed(backupFile(statePath, rel, abs));
    await rejectsWriteFailed(listBackups(statePath, rel));
    expect(fs.existsSync(path.join(dir, 'escape.md'))).toBe(false);
    expect(fs.existsSync(path.join(statePath, 'escape.md'))).toBe(false);
    expect(fs.existsSync(path.join(statePath, 'backups'))).toBe(false);
  });

  it('an absolute path built from a real directory is refused', async () => {
    const abs = write('src.md', 'content');
    await rejectsWriteFailed(backupFile(statePath, abs, abs));
    await rejectsWriteFailed(backupFile(statePath, abs.replaceAll('\\', '/'), abs));
  });

  it('accepts ordinary names with spaces, dots, unicode and dotfile-like parts', async () => {
    const rel = 'Daily Notes/2026.12/日本語 note.v2.md';
    const abs = write(rel, 'x');
    const result = await backupFile(statePath, rel, abs, at('2026-12-05T14:30:12.123Z'));
    expect(result?.startsWith(path.join(statePath, 'backups', 'files') + path.sep)).toBe(true);
    expect(await listBackups(statePath, rel)).toHaveLength(1);
  });
});
