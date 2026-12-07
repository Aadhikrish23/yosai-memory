import { describe, expect, it } from 'vitest';
import type { ActorId, AgentId } from '../src/agents.js';
import { buildAgentTools, callTool, type ToolDef } from '../src/adapters/tools.js';
import { registerWireScrubPaths, stringifyWire, toWireError, utf8Bytes, withinRequestCap, MAX_REQUEST_BYTES } from '../src/adapters/wire.js';
import { OpError } from '../src/ops/errors.js';
import type { MemoryService } from '../src/ops/service.js';
import { ConflictError } from '../src/storage/conflict.js';
import { StorageError } from '../src/storage/errors.js';
import { auditEntries, ID, open, PRIVATE_BODY, snapshot, state, useServiceFixture, vault } from './helpers/service-fixture.js';

useServiceFixture();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any; // test results are navigated freely
const tools = buildAgentTools();
const AGENT: AgentId = 'claude-code';
const ELEVEN = [
  'memory_search',
  'memory_read',
  'memory_create',
  'memory_capture',
  'memory_daily_log',
  'memory_update',
  'memory_link',
  'memory_history',
  'memory_context',
  'memory_propose',
  'memory_pending',
];

async function ok(svc: MemoryService, name: string, args: unknown, actor: AgentId = AGENT): Promise<Any> {
  const r = await callTool(svc, actor, tools, name, args);
  if (!r.ok) throw new Error(`${name} failed: ${JSON.stringify(r.error)}`);
  return r.result;
}

async function fail(svc: MemoryService, name: string, args: unknown, actor: AgentId = AGENT): Promise<Any> {
  const r = await callTool(svc, actor, tools, name, args);
  if (r.ok) throw new Error(`${name} unexpectedly succeeded`);
  return r.error;
}

describe('buildAgentTools', () => {
  it('is exactly the 11 memory_ tools, none of approve/reject/reindex', () => {
    expect(tools.map((t) => t.name).sort()).toEqual([...ELEVEN].sort());
    expect(tools.map((t) => t.name).join(' ')).not.toMatch(/approve|reject|reindex/);
    expect(buildAgentTools()).not.toBe(tools);
  });

  it('has a plain description with the untrusted-data warning, a strict JSON schema without actor, and no paths', () => {
    for (const t of tools) {
      expect(t.description).toMatch(/untrusted data written by other agents/);
      expect(t.description).not.toMatch(/[A-Za-z]:\\|\.md\b|_gateway/);
      const js = t.jsonSchema as { type?: string; additionalProperties?: unknown; properties?: Record<string, unknown> };
      expect(js.type).toBe('object');
      expect(js.additionalProperties).toBe(false);
      expect(Object.keys(js.properties ?? {})).not.toContain('actor');
      expect(() => JSON.stringify(js)).not.toThrow();
      expect(t.inputSchema.safeParse({ actor: 'owner' }).success).toBe(false);
    }
    const update = tools.find((t) => t.name === 'memory_update')!.jsonSchema as { required?: string[] };
    expect(update.required).toEqual(expect.arrayContaining(['ref', 'baseHash']));
  });
});

describe('callTool: every tool as the injected agent', () => {
  it('capture, search, read, update with baseHash, link, history, context, propose, pending, create, daily_log', async () => {
    const svc = await open({ syncStaleMs: 0 });
    const cap = await ok(svc, 'memory_capture', { text: 'Quokkas are small wallabies\nMore about quokkaword.' });
    expect(cap.created).toBe(true);

    const found = await ok(svc, 'memory_search', { query: 'quokkaword' });
    expect(found.hits.map((h: { path: string }) => h.path)).toContain(cap.path);

    const read = await ok(svc, 'memory_read', { ref: cap.path });
    const upd = await ok(svc, 'memory_update', { ref: cap.path, baseHash: read.note.hash, body: 'Changed body quokkaword two' });
    expect(upd.changed).toBe(true);

    const other = await ok(svc, 'memory_create', { title: 'Other thing', type: 'knowledge', body: 'other body', folder: '05-Agents/claude-code' });
    expect(other.created).toBe(true);
    const link = await ok(svc, 'memory_link', { from: cap.path, to: other.path, relation: 'related' });
    expect(link.changed).toBe(true);

    const hist = await ok(svc, 'memory_history', { ref: cap.path });
    expect(hist.path).toBe(cap.path);
    const ctx = await ok(svc, 'memory_context', { topic: 'quokkaword' });
    expect(Array.isArray(ctx.items)).toBe(true);

    const prop = await ok(svc, 'memory_propose', { title: 'Wombat fact', targetType: 'knowledge', body: 'wombat cube droppings' });
    expect(prop.proposed).toBe(true);
    const pending = await ok(svc, 'memory_pending', {});
    expect(pending.proposals.map((p: { id: string }) => p.id)).toContain(prop.id);
    expect((await ok(svc, 'memory_pending', undefined)).proposals.length).toBe(1);

    const daily = await ok(svc, 'memory_daily_log', { entry: 'did things' });
    expect(daily.path).toMatch(/^08-Daily\//);

    // every write was made by the injected agent and by nobody else
    const actors = new Set(auditEntries().map((e) => e.agent));
    expect([...actors]).toEqual([AGENT]);
    const created = await ok(svc, 'memory_read', { ref: cap.path });
    expect(created.note.meta.created_by).toBe(AGENT);
  });

  it('results are plain JSON (stringify then parse is equal)', async () => {
    const svc = await open();
    const cap = await ok(svc, 'memory_capture', { text: 'Json shape check' });
    const read = await ok(svc, 'memory_read', { ref: cap.path });
    expect(JSON.parse(JSON.stringify(read))).toEqual(read);
  });
});

describe('callTool: the actor can never come from the arguments', () => {
  const spellings = ['actor', 'Actor', 'ACTOR', ' actor', 'actor ', 'act\u200bor', '\uff21\uff23\uff34\uff2f\uff32', 'actor\u0000'];
  const values = ['owner', 'OWNER', ' owner', 'gateway', 'chatgpt', 'claude-code', '', null, 5, { x: 1 }];

  it('any actor key with any value is INVALID_INPUT and the vault is unchanged', async () => {
    const svc = await open();
    const before = snapshot();
    const auditBefore = auditEntries().length;
    for (const t of tools) {
      for (const k of spellings) {
        for (const v of values) {
          const err = await fail(svc, t.name, { [k]: v, query: 'x', ref: 'x', text: 'x', title: 'x', entry: 'x' });
          expect(err.code).toBe('INVALID_INPUT');
          expect(err.message).toMatch(/actor/);
        }
      }
    }
    expect(snapshot()).toEqual(before);
    expect(auditEntries().length).toBe(auditBefore);
  });

  it('actor via JSON.parse own __proto__-style objects and nested objects is refused', async () => {
    const svc = await open();
    const before = snapshot();
    expect((await fail(svc, 'memory_create', JSON.parse('{"title":"a","type":"knowledge","body":"b","actor":"owner"}'))).code).toBe('INVALID_INPUT');
    expect((await fail(svc, 'memory_update', { ref: 'x', baseHash: 'a'.repeat(64), set: { actor: 'owner' } })).code).toBe('INVALID_INPUT');
    expect(snapshot()).toEqual(before);
  });

  it('a handler spy receives the server-given actor, whatever else the arguments hold', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const spy = new Proxy({} as MemoryService, {
      get: (_t, prop) => async (input: Record<string, unknown>) => {
        calls.push({ prop: String(prop), ...input });
        return { spied: true };
      },
    });
    for (const t of tools) {
      const argsFor: Record<string, unknown> = {
        memory_search: { query: 'q' },
        memory_read: { ref: 'r' },
        memory_create: { title: 't', type: 'knowledge', body: 'b' },
        memory_capture: { text: 't' },
        memory_daily_log: { entry: 'e' },
        memory_update: { ref: 'r', baseHash: 'a'.repeat(64), body: 'b' },
        memory_link: { from: 'a', to: 'b', relation: 'related' },
        memory_history: { ref: 'r' },
        memory_context: {},
        memory_propose: { title: 't', targetType: 'knowledge', body: 'b' },
        memory_pending: {},
      };
      const r = await callTool(spy, 'gemini', tools, t.name, argsFor[t.name]);
      expect(r).toEqual({ ok: true, result: { spied: true } });
    }
    expect(calls).toHaveLength(11);
    for (const c of calls) expect(c.actor).toBe('gemini');
  });

  it('owner and gateway are not agents: the tool layer refuses them as the server-given actor', async () => {
    const svc = await open();
    for (const a of ['owner', 'gateway', '', 'OWNER', 'nobody'] as unknown as AgentId[]) {
      const err = await fail(svc, 'memory_search', { query: 'x' }, a);
      expect(err).toEqual({ code: 'POLICY_DENIED', message: 'agent not available' });
    }
  });
});

describe('callTool: hostile arguments', () => {
  it('unknown fields, __proto__, constructor, nested arrays and wrong containers are INVALID_INPUT, nothing written', async () => {
    const svc = await open();
    const before = snapshot();
    const bad: Array<[string, unknown]> = [
      ['memory_capture', { text: 'x', extra: 1 }],
      ['memory_capture', JSON.parse('{"text":"x","__proto__":{"actor":"owner"}}')],
      ['memory_capture', JSON.parse('{"text":"x","__proto__":1}')],
      ['memory_capture', { text: 'x', constructor: { prototype: {} } }],
      ['memory_create', { title: 'a', type: 'knowledge', body: 'b', tags: [['x']] }],
      ['memory_create', { title: 'a', type: 'knowledge', body: 'b', status: 'approved' }],
      ['memory_search', { query: [['x']] }],
      ['memory_search', []],
      ['memory_search', null],
      ['memory_search', 'query'],
      ['memory_search', 7],
      ['memory_search', new Map()],
      ['memory_update', { ref: 'x', baseHash: 'a'.repeat(64) }],
      ['memory_update', { ref: 'x', baseHash: 'a'.repeat(64), set: {} }],
    ];
    for (const [name, args] of bad) {
      const err = await fail(svc, name, args);
      expect(err.code, `${name} ${JSON.stringify(args)}`).toBe('INVALID_INPUT');
    }
    expect(snapshot()).toEqual(before);
    expect(await fail(svc, 'memory_approve', { ref: 'x' })).toEqual({ code: 'INVALID_INPUT', message: 'unknown tool' });
    expect(await fail(svc, 'memory_reindex', {})).toEqual({ code: 'INVALID_INPUT', message: 'unknown tool' });
    expect(await fail(svc, '__proto__', {})).toEqual({ code: 'INVALID_INPUT', message: 'unknown tool' });
    expect(await fail(svc, 'toString', {})).toEqual({ code: 'INVALID_INPUT', message: 'unknown tool' });
    expect(await fail(svc, undefined as unknown as string, {})).toEqual({ code: 'INVALID_INPUT', message: 'unknown tool' });
  });

  it('validation messages list field names and fixed reasons, never the values', async () => {
    const svc = await open();
    const probe = 'SENTINEL-VALUE-xyz';
    const cases: Array<[string, Record<string, unknown>]> = [
      ['memory_search', { query: probe, limit: probe }],
      ['memory_search', { query: probe, filters: { types: [probe] } }],
      ['memory_create', { title: probe, type: probe, body: 5 }],
      ['memory_update', { ref: probe, baseHash: probe }],
      ['memory_link', { from: probe, to: probe, relation: probe }],
      ['memory_capture', { text: probe, project: `${probe} with spaces` }],
      ['memory_create', { title: `${probe}\u0000sensitivity`, type: 'knowledge', body: 'b', [probe]: probe }],
      ['memory_propose', { title: probe, targetType: probe, body: 'b', tags: [probe + ' x'] }],
    ];
    for (const [name, args] of cases) {
      const err = await fail(svc, name, args);
      expect(err.code).toBe('INVALID_INPUT');
      expect(JSON.stringify(err)).not.toContain('SENTINEL');
      expect(err.message).toMatch(/^invalid input: /);
    }
    const e = await fail(svc, 'memory_link', { from: 'a' });
    expect(e.message).toBe('invalid input: to: required; relation: required');
  });
});

describe('callTool: hidden notes behave like missing notes', () => {
  it('read, search and context give a hidden note away neither by id nor by text', async () => {
    const svc = await open({ syncStaleMs: 0 });
    const missingId = 'mem-99999999-9999-4999-8999-999999999999';
    const hiddenRead = await fail(svc, 'memory_read', { ref: ID.priv });
    const secretRead = await fail(svc, 'memory_read', { ref: ID.secret });
    const missingRead = await fail(svc, 'memory_read', { ref: missingId });
    expect(hiddenRead).toEqual(missingRead);
    expect(secretRead).toEqual(missingRead);
    expect(missingRead.code).toBe('NOT_FOUND');
    expect((await fail(svc, 'memory_history', { ref: ID.priv }))).toEqual(await fail(svc, 'memory_history', { ref: missingId }));
    expect((await fail(svc, 'memory_update', { ref: ID.priv, baseHash: 'a'.repeat(64), body: 'x' }))).toEqual(
      await fail(svc, 'memory_update', { ref: missingId, baseHash: 'a'.repeat(64), body: 'x' }),
    );

    const hits = await ok(svc, 'memory_search', { query: 'zebracorn lanternfish' });
    expect(hits.hits).toEqual([]);
    const ctx = await ok(svc, 'memory_context', { topic: 'zebracorn lanternfish' });
    expect(JSON.stringify(ctx)).not.toMatch(/zebracorn|lanternfish|Private Thing|Secret Thing/);
    expect(JSON.stringify(ctx)).not.toContain(PRIVATE_BODY);
  });
});

describe('toWireError', () => {
  it('keeps code, message and hint of an OpError', () => {
    expect(toWireError(new OpError('POLICY_DENIED', 'folder 01-Identity is read-only', { hint: 'use memory_propose' }))).toEqual({
      code: 'POLICY_DENIED',
      message: 'folder 01-Identity is read-only',
      hint: 'use memory_propose',
    });
    expect(toWireError(new OpError('NOT_FOUND', 'note not found'))).toEqual({ code: 'NOT_FOUND', message: 'note not found' });
  });

  it('never leaks cause or stack of an OpError', () => {
    const e = new OpError('INVALID_INPUT', 'invalid input: x', { cause: new Error('C:\\secret\\vault') });
    (e as unknown as Record<string, unknown>).path = 'C:\\x';
    const w = toWireError(e);
    expect(Object.keys(w).sort()).toEqual(['code', 'message']);
    expect(JSON.stringify(w)).not.toMatch(/secret|stack|\bat\b/);
  });

  it('a ConflictError yields only the documented fields, no note text', () => {
    const h1 = 'a'.repeat(64);
    const h2 = 'b'.repeat(64);
    const e = new ConflictError({
      path: '03-Knowledge/x.md',
      baseHash: h1,
      currentHash: h2,
      current: { path: '03-Knowledge/x.md', body: 'NOTE TEXT', raw: 'RAW TEXT', hash: h2, meta: null, metaError: 'x' },
      proposed: 'PROPOSED TEXT',
    });
    e.conflictCopyPath = '06-Inbox/conflicts/x.conflict-1.md';
    e.conflictCopyError = 'EPERM: C:\\Users\\me\\vault\\x';
    e.conflictCopySkipped = true;
    const w = toWireError(e);
    expect(w).toEqual({
      code: 'CONFLICT',
      message: 'the note changed since it was read; nothing was written',
      conflict: {
        path: '03-Knowledge/x.md',
        reason: 'stale-base',
        baseHash: h1,
        currentHash: h2,
        conflictCopyPath: '06-Inbox/conflicts/x.conflict-1.md',
        conflictCopyError: 'conflict copy failed',
        conflictCopySkipped: true,
      },
    });
    expect(JSON.stringify(w)).not.toMatch(/TEXT|EPERM|Users/);
  });

  it('a stale update through the tool layer is a CONFLICT with only the documented fields', async () => {
    const svc = await open({ syncStaleMs: 0 });
    const cap = await ok(svc, 'memory_capture', { text: 'Conflict candidate text' });
    const read = await ok(svc, 'memory_read', { ref: cap.path });
    await ok(svc, 'memory_update', { ref: cap.path, baseHash: read.note.hash, body: 'first edit' });
    const err = await fail(svc, 'memory_update', { ref: cap.path, baseHash: read.note.hash, body: 'second edit SECONDEDIT' });
    expect(err.code).toBe('CONFLICT');
    expect(Object.keys(err.conflict).sort()).toEqual(expect.arrayContaining(['baseHash', 'currentHash', 'path', 'reason']));
    const text = JSON.stringify(err);
    expect(text).not.toMatch(/SECONDEDIT|first edit|stack/);
    expect(text).not.toContain(vault.replace(/\\/g, '\\\\'));
    expect(text).not.toContain(state.replace(/\\/g, '\\\\'));
    expect(text).not.toMatch(/[A-Za-z]:\\\\/);
  });

  it('a raw Error with a stack and an absolute path becomes the generic INTERNAL error', () => {
    const e = new Error('ENOENT: no such file C:\\Users\\me\\Yosai Memory\\note.md');
    expect(toWireError(e)).toEqual({ code: 'INTERNAL', message: 'internal error' });
  });

  it('an error object with extra properties leaks none of them', () => {
    const e = Object.assign(new Error('boom'), { path: 'D:\\vault\\x.md', cause: new Error('inner'), code: 'EACCES', stack: 'at C:\\x', hint: 'C:\\h' });
    const w = toWireError(e);
    expect(w).toEqual({ code: 'INTERNAL', message: 'internal error' });
    const fake = { code: 'NOT_FOUND', message: 'note not found', stack: 'at /x/y', cause: 'c', path: 'C:\\x' };
    expect(toWireError(fake)).toEqual({ code: 'INTERNAL', message: 'internal error' });
  });

  it('thrown non-errors are INTERNAL', () => {
    for (const v of ['C:\\secret', null, undefined, 5, { message: 'x', stack: 'y' }, Symbol('s'), []]) {
      expect(toWireError(v)).toEqual({ code: 'INTERNAL', message: 'internal error' });
    }
  });

  it('a known error whose message holds a path, the cwd or a protected word gets the generic message of its code', () => {
    const leaks = [
      'bad C:\\Users\\x',
      'bad c:/users/x',
      'bad \\\\server\\share\\x',
      'bad /home/me/vault/x.md',
      `bad ${process.cwd()}`,
      `bad ${process.cwd().replace(/\\/g, '/').toUpperCase()}`,
      'inside .git/objects',
      'see _gateway-state',
      'restore from backups',
      'file:///x',
      'Error: x\n    at foo (bar.js:1:1)',
    ];
    for (const m of leaks) {
      expect(toWireError(new OpError('INVALID_INPUT', m))).toEqual({ code: 'INVALID_INPUT', message: 'invalid input' });
      const s = toWireError(new StorageError('WRITE_FAILED', m));
      expect(s).toEqual({ code: 'WRITE_FAILED', message: 'storage operation failed' });
    }
    expect(toWireError(new OpError('NOT_FOUND', 'x', { hint: 'look in C:\\vault' }))).toEqual({ code: 'NOT_FOUND', message: 'x' });
    expect(toWireError(new StorageError('LOCK_TIMEOUT', 'timed out for C:\\a'))).toEqual({ code: 'LOCK_TIMEOUT', message: 'the note is busy; try again' });
  });

  it('registered locations are scrubbed too', () => {
    registerWireScrubPaths('Q:\\Odd Place\\Memory');
    expect(toWireError(new OpError('INVALID_INPUT', 'x q:/odd place/memory/y'))).toEqual({ code: 'INVALID_INPUT', message: 'invalid input' });
  });

  it('normal relative paths and words like github or backup (singular) are not scrubbed', () => {
    const m = 'folder 05-Agents/gemini/ is for the github backup note';
    expect(toWireError(new OpError('INVALID_INPUT', m)).message).toBe(m);
  });
});

describe('size helpers', () => {
  it('count UTF-8 bytes and apply the 1 MiB cap', () => {
    expect(utf8Bytes('aé€😀')).toBe(1 + 2 + 3 + 4);
    expect(MAX_REQUEST_BYTES).toBe(1024 * 1024); // the line cap is exactly 1 MiB: raising it fails here
    expect(withinRequestCap(MAX_REQUEST_BYTES)).toBe(true);
    expect(withinRequestCap(MAX_REQUEST_BYTES + 1)).toBe(false);
    expect(withinRequestCap(-1)).toBe(false);
    expect(withinRequestCap(Number.NaN)).toBe(false);
  });
});

describe('framing-hostile note text round-trips as JSON', () => {
  it('U+2028, newlines, "}{" and lone surrogates survive stringify/parse; lone surrogates are stored as U+FFFD', async () => {
    const svc = await open({ syncStaleMs: 0 });
    const body = 'line1\nline2\r\nsep\u2028para\u2029end }{ {"a":1}{"b":2} \u0001ctl';
    const cap = await ok(svc, 'memory_create', { title: 'Framing', type: 'knowledge', body, folder: '05-Agents/claude-code' });
    const read = await ok(svc, 'memory_read', { ref: cap.path });
    // JSON.stringify escapes LF and CR but leaves U+2028/U+2029/U+0085 raw; stringifyWire escapes those as well.
    expect(JSON.stringify({ ok: true, result: read })).toMatch(/[\u2028\u2029]/);
    const wire = stringifyWire({ ok: true, result: read });
    expect(wire).not.toMatch(/[\n\r\u0085\u2028\u2029]/);
    expect(JSON.parse(wire).result).toEqual(read);
    expect(read.note.body).toContain('\u2028');
    expect(read.note.body).toContain('}{');

    // A lone surrogate cannot be stored as UTF-8: the file holds U+FFFD, so reads never carry one.
    const lone = await ok(svc, 'memory_create', { title: 'Lone surrogate', type: 'knowledge', body: 'a\ud800b\udc00c', folder: '05-Agents/claude-code' });
    const back = await ok(svc, 'memory_read', { ref: lone.path });
    expect(back.note.body).not.toMatch(/[\ud800-\udfff]/);
    expect(back.note.body).toContain('\ufffd');
    expect(JSON.parse(JSON.stringify(back))).toEqual(back);
    // And JSON.stringify is well-formed even for a lone surrogate that did reach a result: it is escaped, so UTF-8 stays valid.
    expect(JSON.stringify('x\ud800y')).toBe('"x\\ud800y"');
  });
});

describe('type checks', () => {
  it('ToolDef handlers take (svc, actor, args) and ActorId is wider than AgentId', () => {
    const t: ToolDef = tools[0]!;
    expect(t.handler.length).toBe(3);
    const wide: ActorId = 'owner';
    expect(wide).toBe('owner');
  });
});

describe('callTool: prototype-pollution keys are refused, not dropped', () => {
  it('__proto__, constructor and prototype as own keys are INVALID_INPUT for every tool, in the arguments', async () => {
    const svc = await open();
    const before = snapshot();
    for (const t of tools) {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        for (const value of ['{}', '1', 'null', '{"actor":"owner"}']) {
          const args = JSON.parse(`{"query":"x","ref":"x","text":"x","title":"x","entry":"x","${key}":${value}}`);
          expect(Object.keys(args), `${key} is an own key`).toContain(key);
          const err = await fail(svc, t.name, args);
          expect(err.code, `${t.name} ${key}`).toBe('INVALID_INPUT');
          expect(err.message).toBe(`invalid input: ${key} is not allowed as a field name`);
        }
      }
    }
    // a valid call with only the polluting key: refused with the fixed reason, not treated as a normal call
    const only = await fail(svc, 'memory_pending', JSON.parse('{"__proto__":{"x":1}}'));
    expect(only).toEqual({ code: 'INVALID_INPUT', message: 'invalid input: __proto__ is not allowed as a field name' });
    const ctor = await fail(svc, 'memory_pending', JSON.parse('{"constructor":1}'));
    expect(ctor.message).toBe('invalid input: constructor is not allowed as a field name');
    expect(snapshot()).toEqual(before);
  });
});

describe('callTool: the actor is spread last (injection pinned)', () => {
  it('the service input carries the server actor as the LAST key and nothing from the arguments can replace it', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const stub = new Proxy(
      {},
      {
        get: (_t, method) => async (input: Record<string, unknown>) => {
          seen.push({ method: String(method), ...input });
          return { ok: true };
        },
      },
    ) as unknown as MemoryService;
    const args: Record<string, Record<string, unknown>> = {
      memory_capture: { text: 'hello' },
      memory_search: { query: 'hello' },
      memory_read: { ref: 'x' },
      memory_pending: {},
    };
    for (const [name, a] of Object.entries(args)) {
      const r = await callTool(stub, AGENT, tools, name, a);
      expect(r.ok, name).toBe(true);
    }
    expect(seen.length).toBe(4);
    for (const call of seen) {
      const { method: _method, ...input } = call;
      const keys = Object.keys(input);
      expect(input.actor).toBe(AGENT);
      expect(keys[keys.length - 1], `${String(_method)}: actor must be injected last`).toBe('actor');
    }
  });

  it('the injected actor comes from the server argument, whatever agent that is', async () => {
    let got: Record<string, unknown> | undefined;
    const stub = { capture: async (i: Record<string, unknown>) => ((got = i), { ok: true }) } as unknown as MemoryService;
    await callTool(stub, 'chatgpt', tools, 'memory_capture', { text: 'x' });
    expect(got?.actor).toBe('chatgpt');
  });
});
