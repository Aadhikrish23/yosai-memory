import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseNote } from '../src/note/frontmatter.js';
import { createAuditLog } from '../src/storage/audit.js';
import { CONFLICT_FOLDER, ConflictError } from '../src/storage/conflict.js';
import { createVaultStore, type VaultStore, type WriteContext } from '../src/storage/vault-store.js';

let tmp: string;
let vault: string;
let state: string;

const NOW = new Date('2026-12-06T10:15:30.000Z');
const CTX: WriteContext = { agent: 'claude-code', operation: 'memory_update' };
const REL = '03-Knowledge/note.md';
const BODY_WORD = 'zebracorn';

type Kind = 'normal' | 'private' | 'secret' | 'unmanaged' | 'broken-secret' | 'none';

function noteText(kind: Exclude<Kind, 'none'>): string {
  if (kind === 'unmanaged') return `---\nfoo: bar\n---\nOwner text ${BODY_WORD}\n`;
  if (kind === 'broken-secret') return `---\ntitle: broken\nsensitivity: secret\n---\nOwner text ${BODY_WORD}\n`;
  return [
    '---',
    'id: mem-11111111-1111-4111-8111-111111111111',
    'type: knowledge',
    'title: Note',
    'status: draft',
    'tier: auto',
    'created: 2026-12-01T09:00:00.000Z',
    'updated: 2026-12-01T09:00:00.000Z',
    'created_by: owner',
    'updated_by: owner',
    'source: manual',
    `sensitivity: ${kind}`,
    '---',
    `Body ${BODY_WORD}`,
    '',
  ].join('\n');
}

function put(rel: string, text: string): void {
  const abs = path.join(vault, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function conflictFiles(): string[] {
  const dir = path.join(vault, ...CONFLICT_FOLDER.split('/'));
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function makeStore(): VaultStore {
  let n = 0;
  return createVaultStore(
    { vaultPath: vault, statePath: state },
    { now: () => NOW, newId: () => `mem-${(++n).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000` },
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai conflict copy '));
  vault = path.join(tmp, 'Yosai Memory');
  state = path.join(tmp, '_gateway-state');
  fs.mkdirSync(vault, { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const RANK = { normal: 0, private: 1, secret: 2 } as const;

/** What the copy must be: the stricter of both sides, unmanaged counting as private; secret means no copy. */
function expected(current: Exclude<Kind, 'none'>, proposed: Kind): 'normal' | 'private' | 'skip' {
  // A `sensitivity` key added to unmanaged front matter is judged fail-closed (as the index does): secret.
  if (current === 'unmanaged' && proposed !== 'none') return 'skip';
  const c = current === 'unmanaged' ? 'private' : current === 'broken-secret' ? 'secret' : current;
  const p = proposed === 'none' || proposed === 'unmanaged' || proposed === 'broken-secret' ? c : proposed;
  const worst = RANK[c] >= RANK[p] ? c : p;
  return worst === 'secret' ? 'skip' : worst;
}

describe('conflict copy sensitivity', () => {
  const currents: Array<Exclude<Kind, 'none'>> = ['normal', 'private', 'secret', 'unmanaged', 'broken-secret'];
  const proposals: Kind[] = ['none', 'normal', 'private', 'secret'];
  for (const current of currents) {
    for (const proposed of proposals) {
      it(`current ${current} x proposed ${proposed}`, async () => {
        put(REL, noteText(current === 'secret' ? 'normal' : current));
        const store = makeStore();
        const base = (await store.readNote(REL)).hash;
        // An external edit makes the base stale; the note on disk is now `current`.
        put(REL, noteText(current) + '\nexternal edit\n');
        const change = proposed === 'none' ? { body: `Agent body ${BODY_WORD}\n` } : { set: { sensitivity: proposed } };
        const err = (await store.updateNote(REL, change, base, CTX).catch((e: unknown) => e)) as ConflictError;
        expect(err).toBeInstanceOf(ConflictError);
        const want = expected(current, proposed);
        const last = (await createAuditLog(state, { now: () => NOW }).read({ date: '2026-12-06' })).at(-1);
        if (want === 'skip') {
          expect(err.conflictCopyPath).toBeUndefined();
          expect(err.conflictCopySkipped).toBe(true);
          expect(conflictFiles()).toEqual([]);
          expect(last).toMatchObject({ result: 'conflict', detail: expect.stringContaining('conflict-copy-skipped') });
          return;
        }
        expect(err.conflictCopyPath).toBeDefined();
        const copy = parseNote(fs.readFileSync(path.join(vault, ...err.conflictCopyPath!.split('/')), 'utf8'));
        expect(copy.meta.sensitivity).toBe(want);
      });
    }
  }

  it('a proposed change that could not be applied (JSON fallback) asking for secret writes no copy', async () => {
    put(REL, noteText('normal'));
    const store = makeStore();
    const base = (await store.readNote(REL)).hash;
    put(REL, `No front matter at all ${BODY_WORD}\n`);
    const err = (await store.updateNote(REL, { set: { sensitivity: 'secret' } }, base, CTX).catch((e: unknown) => e)) as ConflictError;
    expect(err).toBeInstanceOf(ConflictError);
    expect(err.conflictCopySkipped).toBe(true);
    expect(conflictFiles()).toEqual([]);
  });

  it('a JSON-fallback copy of a change to an unmanaged note is at least private', async () => {
    put(REL, noteText('normal'));
    const store = makeStore();
    const base = (await store.readNote(REL)).hash;
    put(REL, `No front matter at all ${BODY_WORD}\n`);
    const err = (await store.updateNote(REL, { body: 'x' }, base, CTX).catch((e: unknown) => e)) as ConflictError;
    const copy = parseNote(fs.readFileSync(path.join(vault, ...err.conflictCopyPath!.split('/')), 'utf8'));
    expect(copy.meta.sensitivity).toBe('private');
  });
});
