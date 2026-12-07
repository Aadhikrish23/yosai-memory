/** Shared fixture for the service write tests: a temp vault (folder name with a space) and state folder. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect } from 'vitest';
import { OpError } from '../../src/ops/errors.js';
import { createMemoryService, type MemoryService } from '../../src/ops/service.js';
import type { SearchProvider } from '../../src/search/types.js';

export type Service = MemoryService & { close(): Promise<void> };

export let tmp: string;
export let vault: string;
export let state: string;
let services: Service[];
export let providers: SearchProvider[];

export const ID = {
  priv: 'mem-11111111-1111-4111-8111-111111111111',
  secret: 'mem-22222222-2222-4222-8222-222222222222',
  crlf: 'mem-33333333-3333-4333-8333-333333333333',
};

export function managed(o: { id: string; title: string; body: string; type?: string; sensitivity?: string; eol?: string }): string {
  const eol = o.eol ?? '\n';
  const lines = [
    '---',
    `id: ${o.id}`,
    `type: ${o.type ?? 'knowledge'}`,
    `title: ${o.title}`,
    'status: draft',
    'tier: auto',
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-02T10:00:00.000Z',
    'created_by: owner',
    'updated_by: owner',
    'source: test',
  ];
  if (o.sensitivity) lines.push(`sensitivity: ${o.sensitivity}`);
  lines.push('---', '', o.body, '');
  return lines.join(eol);
}

export function write(rel: string, content: string): string {
  const abs = path.join(vault, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

export function read(rel: string): string {
  return fs.readFileSync(path.join(vault, ...rel.split('/')), 'utf8');
}

export function exists(rel: string): boolean {
  return fs.existsSync(path.join(vault, ...rel.split('/')));
}

export const PRIVATE_BODY = 'Hidden private body zebracorn quasar';
export const SECRET_BODY = 'Hidden secret body lanternfish nebula';
export const UNMANAGED_BODY = 'Owner handwritten body marmalade comet';

function seedVault(): void {
  for (const f of ['01-Identity', '02-Projects', '03-Knowledge', '04-Memory', '05-Agents', '06-Inbox', '07-Decisions', '08-Daily']) {
    fs.mkdirSync(path.join(vault, f), { recursive: true });
  }
  write('03-Knowledge/private.md', managed({ id: ID.priv, title: 'Private Thing', body: PRIVATE_BODY, sensitivity: 'private' }));
  write('04-Memory/secret.md', managed({ id: ID.secret, type: 'memory', title: 'Secret Thing', body: SECRET_BODY, sensitivity: 'secret' }));
  write('Welcome.md', `${UNMANAGED_BODY}\n`);
}

/** Every file in the vault with its bytes, for "nothing changed" checks. */
export function snapshot(): Record<string, string> {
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

/** Registers the per-test temp vault, state folder and cleanup. Call once at the top of a test file. */
export function useServiceFixture(): void {
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai create '));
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
}

export async function open(opts: Parameters<typeof createMemoryService>[1] = {}): Promise<Service> {
  const s = await createMemoryService({ vaultPath: vault, statePath: state }, opts);
  services.push(s);
  return s;
}

export async function caught(p: Promise<unknown>): Promise<OpError> {
  try {
    await p;
  } catch (err) {
    return err as OpError;
  }
  throw new Error('expected a rejection');
}

export function auditText(): string {
  const dir = path.join(state, 'audit');
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('');
}

export function auditEntries(): Array<Record<string, unknown>> {
  return auditText()
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** The operation-level entries (the store adds its own entries with hashes for each write). */
export function opEntries(operation: string): Array<Record<string, unknown>> {
  return auditEntries().filter((e) => e.operation === operation && e.hashAfter === undefined);
}

/** Agent paths always carry a random 6-hex suffix: `<folder>/<slug> (a1b2c3).md`. */
export function agentPath(folder: string, slug: string): RegExp {
  const esc = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${esc(folder)}/${esc(slug)} \\([0-9a-f]{6}\\)\\.md$`);
}

export function errorShape(err: unknown): Record<string, unknown> {
  const e = err as OpError;
  return {
    name: e.name,
    code: e.code,
    message: e.message,
    hint: e.hint,
    cause: (e as { cause?: unknown }).cause,
    ownKeys: Object.getOwnPropertyNames(e).filter((k) => k !== 'stack').sort(),
  };
}

export function created<T extends { created: boolean }>(r: T): Extract<T, { created: true }> {
  expect(r.created).toBe(true);
  return r as Extract<T, { created: true }>;
}
