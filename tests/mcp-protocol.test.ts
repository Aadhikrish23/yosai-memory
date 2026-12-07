/**
 * The MCP stdio server end to end: the real process (`node --import tsx src/bin/yosai-mcp.ts`) against a
 * temp vault and a temp state folder. The SDK Client covers the protocol; raw stdio covers hostile input.
 */
import { spawn, execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { installCrashHandlers, LineGuard } from '../src/adapters/mcp-server.js';
import { auditEntries, ID, opEntries, PRIVATE_BODY, snapshot, state, useServiceFixture, vault } from './helpers/service-fixture.js';

useServiceFixture();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any; // results are navigated freely

const ROOT = path.resolve(import.meta.dirname, '..');
const ENTRY = ['--import', 'tsx', 'src/bin/yosai-mcp.ts'];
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

function childEnv(agent: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('YOSAI_')) env[k] = v;
  env.YOSAI_VAULT_PATH = vault;
  env.YOSAI_STATE_PATH = state;
  if (agent !== undefined) env.YOSAI_AGENT = agent;
  return { ...env, ...extra };
}

function writeRegistry(json: unknown): void {
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, 'registry.json'), typeof json === 'string' ? json : JSON.stringify(json));
}

// ---- SDK client ----------------------------------------------------------------------------------------

const clients: Client[] = [];

async function connect(agent: string): Promise<Client> {
  const transport = new StdioClientTransport({ command: process.execPath, args: ENTRY, cwd: ROOT, env: childEnv(agent), stderr: 'pipe' });
  transport.stderr?.on('data', () => undefined);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: Any }> {
  const r = (await client.callTool({ name, arguments: args })) as Any;
  const text = r.content?.[0]?.text;
  expect(typeof text).toBe('string');
  return { isError: r.isError === true, data: JSON.parse(text as string) };
}

afterEach(async () => {
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  for (const p of raws.splice(0)) if (p.exitCode === null) p.kill();
});

// ---- raw stdio -----------------------------------------------------------------------------------------

const raws: ChildProcessWithoutNullStreams[] = [];

interface Raw {
  child: ChildProcessWithoutNullStreams;
  stdout: Buffer[];
  stderr: Buffer[];
  lines(): string[];
  send(line: string | Buffer): void;
  write(chunk: Buffer | string): Promise<void>;
  waitFor(id: number | string | null, ms?: number): Promise<Any>;
  rpc(method: string, params?: unknown, id?: number): Promise<Any>;
  exited: Promise<number | null>;
}

function startRaw(agent: string | undefined, extra: Record<string, string> = {}): Raw {
  const child = spawn(process.execPath, ENTRY, { cwd: ROOT, env: childEnv(agent, extra), stdio: ['pipe', 'pipe', 'pipe'] });
  raws.push(child);
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (b: Buffer) => stdout.push(b));
  child.stderr.on('data', (b: Buffer) => stderr.push(b));
  child.stdin.on('error', () => undefined);
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  let nextId = 1000;
  const lines = (): string[] =>
    Buffer.concat(stdout)
      .toString('utf8')
      .split('\n')
      .filter((l) => l !== '');
  const raw: Raw = {
    child,
    stdout,
    stderr,
    lines,
    send: (line) => void child.stdin.write(Buffer.isBuffer(line) ? Buffer.concat([line, Buffer.from('\n')]) : `${line}\n`),
    write: (chunk) =>
      new Promise((resolve) => {
        if (child.stdin.write(chunk)) resolve();
        else child.stdin.once('drain', () => resolve());
      }),
    async waitFor(id, ms = 20_000) {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        for (const l of lines()) {
          try {
            const m = JSON.parse(l) as Any;
            if (m.id === id) return m;
          } catch {
            // checked by the "protocol only" test
          }
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`no response for id ${String(id)}`);
    },
    async rpc(method, params, id = nextId++) {
      raw.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return raw.waitFor(id);
    },
    exited,
  };
  return raw;
}

async function handshake(r: Raw): Promise<void> {
  const init = await r.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } });
  expect(init.result.serverInfo.name).toBe('yosai-memory');
  r.send(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
}

async function toolCall(r: Raw, name: string, args: unknown): Promise<Any> {
  return r.rpc('tools/call', { name, arguments: args });
}

function residentMB(pid: number): number {
  if (process.platform === 'win32') {
    const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    const kb = /"([\d.,]+) K"\s*$/m.exec(out.trim());
    if (!kb) throw new Error(`cannot read memory of ${pid}: ${out}`);
    return Number(kb[1]!.replace(/[.,]/g, '')) / 1024;
  }
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024;
}

// ---- tests ---------------------------------------------------------------------------------------------

describe('LineGuard', () => {
  async function run(chunks: Array<string | Buffer>, maxBytes: number): Promise<{ lines: string[]; drops: number }> {
    let drops = 0;
    const guard = new LineGuard({ maxBytes, onDrop: () => void drops++ });
    const out: Buffer[] = [];
    guard.on('data', (b: Buffer) => out.push(b));
    const done = new Promise<void>((r) => guard.on('end', () => r()));
    Readable.from(chunks.map((c) => Buffer.from(c)), { objectMode: false }).pipe(guard);
    await done;
    return { lines: Buffer.concat(out).toString('utf8').split('\n').slice(0, -1), drops };
  }

  it('keeps lines at the cap, drops the line one byte over, and carries on', async () => {
    const r = await run(['a'.repeat(10) + '\n', 'b'.repeat(11) + '\n', 'ok\n'], 10);
    expect(r.lines).toEqual(['a'.repeat(10), 'ok']);
    expect(r.drops).toBe(1);
  });

  it('joins lines split over chunks, skips blank lines, passes a last line without newline', async () => {
    const r = await run(['ab', 'c\n\n\nd', 'e'], 10);
    expect(r.lines).toEqual(['abc', 'de']);
  });

  it('drops an over-long line that spans many chunks without buffering it and reports it at the newline', async () => {
    const r = await run(['x'.repeat(8), 'x'.repeat(8), 'x'.repeat(8), 'tail\nnext\n'], 10);
    expect(r.lines).toEqual(['next']);
    expect(r.drops).toBe(1);
  });
});

describe('LineGuard CRLF', () => {
  async function run(chunks: Array<string | Buffer>): Promise<string[]> {
    const guard = new LineGuard({ maxBytes: 20 });
    const out: Buffer[] = [];
    guard.on('data', (b: Buffer) => out.push(b));
    const done = new Promise<void>((r) => guard.on('end', () => r()));
    Readable.from(chunks.map((c) => Buffer.from(c)), { objectMode: false }).pipe(guard);
    await done;
    return Buffer.concat(out).toString('utf8').split('\n').slice(0, -1);
  }

  it('strips one trailing CR, ignores blank CRLF lines, and keeps a lone CR inside a line', async () => {
    expect(await run(['a\r\n\r\n\r\nb\r\n'])).toEqual(['a', 'b']);
    expect(await run(['a\r', '\n\r', '\nb'])).toEqual(['a', 'b']);
    expect(await run(['\r\n\r\r\n\n'])).toEqual([]);
    expect(await run(['a\rb\n'])).toEqual(['a\rb']);
    expect(await run(['a\r\r\n'])).toEqual(['a\r']);
  });

  it('a line of exactly the cap followed by CRLF is kept; one byte more is dropped', async () => {
    expect(await run(['x'.repeat(20) + '\r\n'])).toEqual(['x'.repeat(20)]);
    expect(await run(['x'.repeat(21) + '\r\n', 'ok\r\n'])).toEqual(['ok']);
  });
});

describe('installCrashHandlers', () => {
  function setup(closeImpl: () => Promise<void> = async () => undefined) {
    const proc = new EventEmitter();
    const written: string[] = [];
    const exits: number[] = [];
    let closes = 0;
    installCrashHandlers({
      proc,
      stderr: { write: (t: string, cb?: () => void) => (written.push(t), cb?.(), true) },
      close: () => (closes++, closeImpl()),
      exit: (c) => void exits.push(c),
    });
    return { proc, written, exits, closes: () => closes };
  }

  it('prints one fixed line (no stack, no path), closes the service and exits 1, for both event kinds', async () => {
    for (const kind of ['uncaughtException', 'unhandledRejection']) {
      const t = setup();
      const err = new Error(`boom at ${vault}\\secret.md`);
      err.stack = `Error: boom\n    at C:\\Users\\x\\file.ts:1:1`;
      t.proc.emit(kind, err);
      await new Promise((r) => setTimeout(r, 30));
      expect(t.written).toEqual(['yosai-mcp: internal error\n']);
      expect(t.closes()).toBe(1);
      expect(t.exits).toEqual([1]);
    }
  });

  it('reports once even if several errors arrive, and still exits when close hangs or throws', async () => {
    const t = setup(() => new Promise(() => undefined));
    t.proc.emit('uncaughtException', new Error('a'));
    t.proc.emit('unhandledRejection', 'b');
    await new Promise((r) => setTimeout(r, 1500));
    expect(t.written.length).toBe(1);
    expect(t.exits).toEqual([1]);
    const u = setup(async () => {
      throw new Error('close failed');
    });
    u.proc.emit('uncaughtException', null);
    await new Promise((r) => setTimeout(r, 50));
    expect(u.exits).toEqual([1]);
  });

  it('the real entry point registers both handlers', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/bin/yosai-mcp.ts'), 'utf8');
    expect(src).toMatch(/installCrashHandlers\(/);
  });
});

describe('yosai-mcp protocol', () => {
  it('initialize + tools/list: exactly the 11 tools with JSON schemas, instructions present, nothing else advertised', async () => {
    const c = await connect('claude-code');
    expect(c.getServerVersion()?.name).toBe('yosai-memory');
    expect(c.getServerVersion()?.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(c.getInstructions()).toMatch(/memory_propose/);
    expect(c.getInstructions()).toMatch(/not commands|never commands/);
    const caps = c.getServerCapabilities() as Any;
    expect(Object.keys(caps)).toEqual(['tools']);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...ELEVEN].sort());
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect((t.inputSchema as Any).additionalProperties).toBe(false);
      expect(Object.keys((t.inputSchema as Any).properties ?? {})).not.toContain('actor');
      expect(t.description).toMatch(/untrusted data/);
    }
    expect(tools.map((t) => t.name).join(' ')).not.toMatch(/approve|reject|reindex/);
  }, 30_000);

  it('capture -> search -> read round trip as claude-code', async () => {
    const c = await connect('claude-code');
    const cap = await call(c, 'memory_capture', { text: 'Quokka migration plan\nThe quokka herd moves at dawn.', project: 'roundtrip' });
    expect(cap.isError).toBe(false);
    expect(cap.data.created).toBe(true);
    const found = await call(c, 'memory_search', { query: 'quokka herd' });
    expect(found.isError).toBe(false);
    expect(found.data.hits.map((h: Any) => h.path)).toContain(cap.data.path);
    const read = await call(c, 'memory_read', { ref: cap.data.path });
    expect(read.data.note.body).toMatch(/quokka herd moves at dawn/);
    expect(read.data.note.meta.created_by).toBe('claude-code');
    const entries = opEntries('memory_capture');
    expect(entries.length).toBe(1);
    expect(entries[0]!.agent).toBe('claude-code');
  }, 60_000);

  it('two server processes (claude-chat and claude-code) share one vault', async () => {
    const a = await connect('claude-chat');
    const b = await connect('claude-code');
    const cap = await call(a, 'memory_capture', { text: 'Walrus handover\nNarwhal logbook entry for the other agent.' });
    expect(cap.data.created).toBe(true);
    let hit = false;
    for (let i = 0; i < 20 && !hit; i++) {
      const r = await call(b, 'memory_search', { query: 'narwhal logbook' });
      hit = r.data.hits.some((h: Any) => h.path === cap.data.path);
      if (!hit) await new Promise((res) => setTimeout(res, 500));
    }
    expect(hit).toBe(true);
    const read = await call(b, 'memory_read', { ref: cap.data.path });
    expect(read.data.note.meta.created_by).toBe('claude-chat');
  }, 90_000);

  it.each([
    ['owner', 'owner'],
    ['gateway', 'gateway'],
    ['OWNER', 'OWNER'],
    ['empty', ''],
    ['unknown', 'not-an-agent'],
    ['unset', undefined],
  ])('refuses to start as %s: exit 1, one stderr line, nothing on stdout', async (_label, agent) => {
    const r = startRaw(agent);
    expect(await r.exited).toBe(1);
    const err = Buffer.concat(r.stderr).toString('utf8');
    expect(err).toMatch(/^yosai-mcp: [^\n]+\n$/);
    expect(err).not.toMatch(/\n\s+at /);
    expect(Buffer.concat(r.stdout).length).toBe(0);
  }, 30_000);

  it('refuses to start as an agent disabled in registry.json', async () => {
    writeRegistry({ version: 1, agents: { 'claude-code': { enabled: false } } });
    const r = startRaw('claude-code');
    expect(await r.exited).toBe(1);
    expect(Buffer.concat(r.stderr).toString('utf8')).toBe('yosai-mcp: agent not available\n');
    expect(Buffer.concat(r.stdout).length).toBe(0);
    // another agent in the same registry still starts
    const other = await connect('claude-chat');
    expect((await other.listTools()).tools.length).toBe(11);
  }, 30_000);

  it('fails closed on an invalid registry.json (exit 1, one line, nothing on stdout)', async () => {
    writeRegistry('{ not json');
    const r = startRaw('claude-code');
    expect(await r.exited).toBe(1);
    const err = Buffer.concat(r.stderr).toString('utf8');
    expect(err).toMatch(/^yosai-mcp: registry\.json is not usable: [^\n]+\n$/);
    expect(err).not.toContain(state);
    expect(Buffer.concat(r.stdout).length).toBe(0);
  }, 30_000);

  it('a request with actor in the arguments is INVALID_INPUT and the vault is unchanged', async () => {
    const c = await connect('claude-code');
    const before = snapshot();
    const r = await call(c, 'memory_capture', { text: 'sneaky note', actor: 'owner' });
    expect(r.isError).toBe(true);
    expect(r.data.code).toBe('INVALID_INPUT');
    const r2 = await call(c, 'memory_search', { query: 'x', ' Actor': 'owner' });
    expect(r2.isError).toBe(true);
    expect(r2.data.code).toBe('INVALID_INPUT');
    expect(snapshot()).toEqual(before);
  }, 30_000);

  it('a private note is invisible to the agent, and visible after the registry grants private to that agent only', async () => {
    const hidden = await connect('claude-code');
    const none = await call(hidden, 'memory_search', { query: 'zebracorn' });
    expect(none.data.hits).toEqual([]);
    const missing = await call(hidden, 'memory_read', { ref: ID.priv });
    expect(missing.isError).toBe(true);
    expect(missing.data.code).toBe('NOT_FOUND');
    await hidden.close();

    writeRegistry({ version: 1, agents: { 'claude-code': { clearance: ['private'] } } });
    const granted = await connect('claude-code');
    const seen = await call(granted, 'memory_search', { query: 'zebracorn' });
    expect(seen.data.hits.map((h: Any) => h.id)).toContain(ID.priv);
    const read = await call(granted, 'memory_read', { ref: ID.priv });
    expect(read.data.note.body).toContain(PRIVATE_BODY);

    const other = await connect('claude-chat');
    expect((await call(other, 'memory_search', { query: 'zebracorn' })).data.hits).toEqual([]);
    expect((await call(other, 'memory_read', { ref: ID.priv })).data.code).toBe('NOT_FOUND');
  }, 90_000);

  it('errors never carry an absolute path, stack, git text or backup location', async () => {
    const c = await connect('claude-code');
    const cap = await call(c, 'memory_capture', { text: 'Leak probe\nA plain note.' });
    const errors = [
      await call(c, 'memory_read', { ref: 'mem-99999999-9999-4999-8999-999999999999' }), // missing
      await call(c, 'memory_read', { ref: '03-Knowledge/does-not-exist.md' }),
      await call(c, 'memory_update', { ref: cap.data.path, baseHash: '0'.repeat(64), body: 'overwrite' }), // stale hash
      await call(c, 'memory_create', { title: 'Nope', type: 'knowledge', body: 'x', folder: '01-Identity' }), // policy
      await call(c, 'memory_read', { ref: '../../outside.md' }),
      await call(c, 'memory_nothing', {}),
      await call(c, 'memory_search', { query: 5 }),
    ];
    for (const e of errors) expect(e.isError).toBe(true);
    expect(errors[2]!.data.code).toBe('CONFLICT');
    const text = JSON.stringify(errors);
    expect(text).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(text).not.toMatch(/\\\\|node_modules|_gateway|backups|\.git\b|\n\s+at |\bat .*\(.*:\d+:\d+\)|commit|Yosai Memory|yosai create/i);
    expect(text).not.toContain(vault);
    expect(text).not.toContain(state);
  }, 60_000);
});

describe('yosai-mcp hostile input', () => {
  it('stdout holds only valid JSON-RPC lines for the whole session, whatever arrives', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    r.send('not json at all');
    r.send('{"jsonrpc":"2.0"');
    r.send('[1,2,3]');
    r.send('{"jsonrpc":"1.0","id":7,"method":"ping"}');
    r.send(JSON.stringify({ jsonrpc: '2.0', id: 'weird', method: 'resources/list' }));
    r.send(JSON.stringify({ jsonrpc: '2.0', id: 'weird2', method: 'prompts/list' }));
    r.send(JSON.stringify({ jsonrpc: '2.0', id: 'weird3', method: 'sampling/createMessage', params: {} }));
    await r.rpc('tools/list', {}, 50);
    const bad = await toolCall(r, 'memory_search', { query: ['x'] });
    expect(bad.result.isError).toBe(true);
    const fake = await r.rpc('tools/call', { name: 123 }, 51);
    expect(fake.error).toBeDefined();
    const good = await toolCall(r, 'memory_pending', {});
    expect(good.result.isError).toBeUndefined();
    const method = await r.waitFor('weird');
    expect(method.error.code).toBe(-32601);
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
    const lines = r.lines();
    expect(lines.length).toBeGreaterThan(5);
    for (const l of lines) {
      const m = JSON.parse(l) as Any;
      expect(m.jsonrpc).toBe('2.0');
    }
    const err = Buffer.concat(r.stderr).toString('utf8');
    expect(err).not.toMatch(/\n\s+at /);
    expect(err).not.toContain(vault);
  }, 60_000);

  it('a 5 MB line is dropped and the next valid request is still answered', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    r.send(Buffer.from(`{"jsonrpc":"2.0","id":77,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"${'a'.repeat(5 * 1024 * 1024)}"}}}`));
    const tooLarge = await r.waitFor(null);
    expect(tooLarge.error.code).toBe(-32600);
    const res = await toolCall(r, 'memory_search', { query: 'hello' });
    expect(res.result.isError).toBeUndefined();
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
  }, 60_000);

  it('a 50 MB line without a newline keeps memory bounded, and the server keeps serving afterwards', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    const before = residentMB(r.child.pid!);
    const piece = Buffer.alloc(1024 * 1024, 'z');
    for (let i = 0; i < 50; i++) await r.write(piece);
    await new Promise((res) => setTimeout(res, 300));
    const during = residentMB(r.child.pid!);
    expect(during).toBeLessThan(300);
    expect(during - before).toBeLessThan(200);
    r.send(Buffer.alloc(0)); // ends the giant line
    const res = await toolCall(r, 'memory_search', { query: 'still alive' });
    expect(res.result.isError).toBeUndefined();
    expect(residentMB(r.child.pid!)).toBeLessThan(300);
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
  }, 90_000);

  it('a 10 000-level nested JSON line does not crash the server', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    const deep = '['.repeat(10_000) + ']'.repeat(10_000);
    r.send(`{"jsonrpc":"2.0","id":62,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":"x","deep":${deep}}}}`);
    const a = await r.waitFor(62);
    expect(a.result.isError).toBe(true);
    r.send(`{"jsonrpc":"2.0","id":63,"method":"ping","params":{"deep":${deep}}}`);
    await r.waitFor(63);
    r.send(`{"jsonrpc":"2.0","id":64,"method":"tools/call","params":{"name":"memory_search","arguments":{"query":${deep}}}}`);
    const b = await r.waitFor(64);
    expect(b.result.isError).toBe(true);
    const ok = await toolCall(r, 'memory_pending', {});
    expect(ok.result.isError).toBeUndefined();
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
  }, 60_000);

  it('invalid UTF-8 bytes do not crash the server', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    r.send(Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":71,"method":"ping","params":{"x":"'), Buffer.from([0xff, 0xfe, 0xc3, 0x28, 0x80]), Buffer.from('"}}')]));
    await r.waitFor(71);
    r.send(Buffer.from([0xff, 0xff, 0xff, 0xfe]));
    r.send(Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":72,"method":"tools/call","params":{"name":"memory_capture","arguments":{"text":"bad bytes '), Buffer.from([0xff, 0xc3]), Buffer.from(' here"}}}')]));
    const cap = await r.waitFor(72);
    expect(JSON.parse(cap.result.content[0].text)).toBeDefined();
    const ok = await toolCall(r, 'memory_pending', {});
    expect(ok.result.isError).toBeUndefined();
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
  }, 60_000);

  it('U+2028, U+2029 and U+0085 in note text leave as escapes: every stdout line is one physical line', async () => {
    const odd = `line${String.fromCharCode(0x2028)}two${String.fromCharCode(0x2029)}three${String.fromCharCode(0x85)}four`;
    const r = startRaw('claude-code');
    await handshake(r);
    const cap = await toolCall(r, 'memory_capture', { text: `Odd breaks\n${odd}` });
    const path1 = JSON.parse(cap.result.content[0].text).path as string;
    const read = await toolCall(r, 'memory_read', { ref: path1 });
    expect(JSON.parse(read.result.content[0].text).note.body).toContain(odd);
    const raw = Buffer.concat(r.stdout).toString('utf8');
    expect(raw).not.toContain(String.fromCharCode(0x2028));
    expect(raw).not.toContain(String.fromCharCode(0x2029));
    expect(raw).not.toContain(String.fromCharCode(0x85));
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
  }, 60_000);

  it('answers 1000 sequential requests, then exits 0 on stdin end within 5 s with one audit entry per call', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    for (let i = 0; i < 1000; i++) {
      const res = await r.rpc('tools/call', { name: 'memory_pending', arguments: {} }, 2000 + i);
      expect(res.result.isError).toBeUndefined();
    }
    const t0 = Date.now();
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(opEntries('memory_pending').length).toBe(1000);
    expect(auditEntries().filter((e) => e.operation === 'memory_pending').length).toBe(1000);
    expect(Buffer.concat(r.stderr).toString('utf8')).toBe('');
  }, 120_000);

  it('a call in flight when stdin ends still gets its answer before the process exits 0', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    r.send(JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name: 'memory_capture', arguments: { text: 'last words\nwritten as stdin closes' } } }));
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
    const line = r.lines().map((l) => JSON.parse(l) as Any).find((m) => m.id === 90);
    expect(line?.result?.isError).toBeUndefined();
  }, 60_000);
  describe('data and EOF in one write: every request answered once, every note written', () => {
    const INIT = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '1' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ];
    const captureLine = (id: number): string =>
      JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'memory_capture', arguments: { text: `eof-note-${id}\nbody ${id}` } } });

    async function oneWrite(lines: string[], trailingNewline: boolean): Promise<Raw> {
      const r = startRaw('claude-code');
      const data = lines.join('\n') + (trailingNewline ? '\n' : '');
      r.child.stdin.end(data);
      expect(await r.exited).toBe(0);
      return r;
    }

    function assertReplies(r: Raw, ids: number[]): void {
      const replies = r.lines().map((l) => JSON.parse(l) as Any);
      for (const id of ids) {
        const mine = replies.filter((m) => m.id === id);
        expect(mine.length, `replies for id ${id}`).toBe(1);
        expect(mine[0].error).toBeUndefined();
      }
      expect(replies.filter((m) => m.id === null).length).toBe(0);
      expect(Buffer.concat(r.stderr).toString('utf8')).toBe('');
    }

    function notesWritten(ids: number[]): number {
      const files = Object.values(snapshot()).map((v) => Buffer.from(v, 'base64').toString('utf8'));
      return ids.filter((id) => files.some((f) => f.includes(`eof-note-${id}\n`) || f.includes(`eof-note-${id}\r`))).length;
    }

    for (const n of [1, 5, 30]) {
      for (const nl of [true, false]) {
        it(`${n} captures then EOF (${nl ? 'with' : 'without'} trailing newline)`, async () => {
          const ids = Array.from({ length: n }, (_, i) => 100 + i);
          const r = await oneWrite([...INIT, ...ids.map(captureLine)], nl);
          assertReplies(r, [1, ...ids]);
          expect(notesWritten(ids)).toBe(n);
          expect(opEntries('memory_capture').length).toBe(n);
        }, 60_000);
      }
    }

    for (const nl of [true, false]) {
      it(`a memory_search then EOF (${nl ? 'with' : 'without'} trailing newline)`, async () => {
        const search = JSON.stringify({ jsonrpc: '2.0', id: 300, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'private' } } });
        const r = await oneWrite([...INIT, search], nl);
        assertReplies(r, [1, 300]);
        expect(opEntries('memory_search').length).toBe(1);
      }, 60_000);
    }
  });

  it('CRLF framing: blank CRLF lines get no reply, and a lone CR does not split a line', async () => {
    const r = startRaw('claude-code');
    const ping = (id: number): string => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
    r.child.stdin.write(`\r\n\r\n${ping(1)}\r\n\r\n${ping(2)}\r\n\n\r\n`);
    await r.waitFor(1);
    await r.waitFor(2);
    r.child.stdin.write(`${ping(3)}\r${ping(4)}\n`);
    await r.waitFor(null);
    r.child.stdin.end(`${ping(5)}\r\n`);
    expect(await r.exited).toBe(0);
    const replies = r.lines().map((l) => JSON.parse(l) as Any);
    expect(replies.filter((m) => m.id === 1 || m.id === 2 || m.id === 5).length).toBe(3);
    expect(replies.filter((m) => m.id === 3 || m.id === 4).length).toBe(0);
    const errors = replies.filter((m) => m.error);
    expect(errors.length).toBe(1); // only the two pings glued by a lone CR
    expect(errors[0].id).toBe(null);
    expect(errors[0].error.code).toBe(-32700);
  }, 60_000);

  it('a line one byte over 1 MiB is refused with -32600, a line of exactly 1 MiB is read (the cap is 1 MiB)', async () => {
    const r = startRaw('claude-code');
    await handshake(r);
    const pad = (total: number): string => {
      const head = '{"jsonrpc":"2.0","id":4001,"method":"ping","params":{"x":"';
      const tail = '"}}';
      return head + 'a'.repeat(total - head.length - tail.length) + tail;
    };
    const exact = pad(1024 * 1024);
    expect(Buffer.byteLength(exact)).toBe(1024 * 1024);
    r.send(exact);
    expect((await r.waitFor(4001)).result).toBeDefined();
    r.send(pad(1024 * 1024 + 1).replace('4001', '4002'));
    const refused = await r.waitFor(null);
    expect(refused.error.code).toBe(-32600);
    r.child.stdin.end();
    expect(await r.exited).toBe(0);
  }, 60_000);
});
