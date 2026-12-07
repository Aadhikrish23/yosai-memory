import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect } from 'vitest';
import type { ActorId } from '../../src/agents.js';
import { createFtsProvider, ConflictError, type OpError } from '../../src/index.js';
import type { SearchProvider } from '../../src/search/types.js';
import { auditEntries, providers, tmp, vault } from './service-fixture.js';

// Shared by the operation scenario files (tests/operations-*.test.ts): fixtures for a temp vault come from
// service-fixture.ts; this file adds the clock, isolated git configuration and the comparison helpers.

export const AGENTS: ActorId[] = ['claude-chat', 'claude-code', 'chatgpt', 'gemini', 'opencode'];
export const AGENT: ActorId = 'claude-code';
export const MISSING_ID = 'mem-99999999-9999-4999-8999-999999999999';
export const HASH0 = '0'.repeat(64);


// A fixed local clock for dailyLog: 2026-12-06 10:15 local time.
let clock = new Date(2026, 11, 6, 10, 15, 0);
export const now = (): Date => new Date(clock);
/** Sets the local time dailyLog sees. */
export function setClock(d: Date): void {
  clock = d;
}

/** Services opened outside open() (another state folder, a custom store); closed after each test. */
export const extraServices: Array<{ close(): Promise<void> }> = [];

/** Registers the clock reset, an isolated git configuration (no global config) and the cleanup. Call once per file. */
export function useScenarioHooks(): void {
  let savedEnv: Record<string, string | undefined> = {};
  const keys = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];
  beforeEach(() => {
    setClock(new Date(2026, 11, 6, 10, 15, 0));
    savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const emptyConfig = path.join(tmp, 'empty gitconfig');
    fs.writeFileSync(emptyConfig, '');
    process.env.GIT_CONFIG_GLOBAL = emptyConfig;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_DIR;
  });
  afterEach(async () => {
    for (const s of extraServices.splice(0)) await s.close();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}


export function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'commit.gpgsign=false', ...args], {
    cwd: vault,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function abs(rel: string): string {
  return path.join(vault, ...rel.split('/'));
}

/** A managed note as Obsidian or the owner would write it. Values are JSON-quoted (valid YAML). */
export function note(o: {
  id: string;
  title: string;
  body: string;
  type?: string;
  status?: string;
  tier?: string;
  sensitivity?: string;
  tags?: string[];
  eol?: string;
  extra?: string[];
}): string {
  const lines = [
    '---',
    `id: ${o.id}`,
    `type: ${o.type ?? 'knowledge'}`,
    `title: ${JSON.stringify(o.title)}`,
    `status: ${o.status ?? 'draft'}`,
    `tier: ${o.tier ?? 'auto'}`,
    'created: 2026-12-01T10:00:00.000Z',
    'updated: 2026-12-02T10:00:00.000Z',
    'created_by: owner',
    'updated_by: owner',
    'source: test',
  ];
  if (o.sensitivity) lines.push(`sensitivity: ${o.sensitivity}`);
  if (o.tags) lines.push(`tags: ${JSON.stringify(o.tags)}`);
  lines.push(...(o.extra ?? []), '---', '', o.body, '');
  return lines.join(o.eol ?? '\n');
}

export function nid(n: number): string {
  return `mem-${n.toString(16).padStart(8, '0')}-bbbb-4bbb-8bbb-bbbbbbbbbbbb`;
}

/** Everything an error shows to a caller, as one string (own properties, message, hint, cause, stack). */
export function dumpError(err: unknown): string {
  if (typeof err !== 'object' || err === null) return String(err);
  return JSON.stringify(err, Object.getOwnPropertyNames(err));
}

/** Absolute paths of the temp vault and state must never reach a caller (the unique temp folder name is in both). */
export function expectNoLocalPaths(text: string, label: string): void {
  const unique = path.basename(tmp);
  const forms = [tmp, tmp.replaceAll('\\', '/'), tmp.replaceAll('\\', '\\\\'), unique, '_gateway-state'];
  for (const f of forms) expect(text.includes(f), `${label}: contains ${f}`).toBe(false);
}

export type Outcome = { ok: true; value: unknown } | { ok: false; error: unknown };
export async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
}

/** The audit lines appended by `fn`, without their timestamps. */
export async function auditedBy(fn: () => Promise<unknown>): Promise<{ out: Outcome; lines: string[] }> {
  const before = auditEntries().length;
  const out = await outcome(fn());
  const lines = auditEntries()
    .slice(before)
    .map((e) => {
      const { ts: _ts, ...rest } = e;
      void _ts;
      return JSON.stringify(rest);
    });
  return { out, lines };
}

export function errorOf(out: Outcome): OpError {
  if (out.ok) throw new Error('expected a rejection but the call succeeded');
  return out.error as OpError;
}

export function conflictOf(out: Outcome): ConflictError {
  const err = errorOf(out) as unknown;
  expect(err).toBeInstanceOf(ConflictError);
  return err as ConflictError;
}

export function listConflictCopies(): string[] {
  const dir = abs('06-Inbox/conflicts');
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

export async function newProvider(file: string): Promise<SearchProvider> {
  const p = await createFtsProvider(file);
  providers.push(p);
  return p;
}

/** Every index row, by path (the provider has no "all rows" call: manifest, then one lookup per path). */
export async function dumpRows(p: SearchProvider): Promise<unknown[]> {
  const paths = (await p.manifest()).map((m) => m.path).sort();
  const rows: unknown[] = [];
  for (const rel of paths) rows.push(await p.findByPath(rel));
  return rows;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function hitsView(r: { hits: Array<{ path: string; title: string; snippet: string; score: number }> }): unknown[] {
  return r.hits.map((h) => [h.path, h.title, h.snippet, h.score]);
}

