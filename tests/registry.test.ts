import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_IDS } from '../src/agents.js';
import { OpError } from '../src/ops/errors.js';
import { defaultClearance } from '../src/ops/access.js';
import {
  assertActorAllowed,
  defaultRegistryJson,
  hasDuplicateKeys,
  loadRegistry,
  RegistryError,
  type Registry,
} from '../src/registry/registry.js';

let state: string;
let tmpRoot: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai-registry-'));
  state = path.join(tmpRoot, 'state dir');
  fs.mkdirSync(state);
});
afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const file = (): string => path.join(state, 'registry.json');
const write = (content: string | Buffer): void => fs.writeFileSync(file(), content);
const writeJson = (value: unknown): void => write(JSON.stringify(value));

function expectDenied(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(OpError);
  const e = caught as OpError;
  expect(e.code).toBe('POLICY_DENIED');
  expect(e.message).toBe('agent not available');
  expect(e.hint).toBeUndefined();
}

function expectRegistryError(): RegistryError {
  let caught: unknown;
  try {
    loadRegistry(state);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(RegistryError);
  return caught as RegistryError;
}

describe('loadRegistry defaults and grants', () => {
  it('missing file => defaults (five agents enabled, clearance normal)', () => {
    const reg = loadRegistry(state);
    expect(reg.agents()).toEqual(AGENT_IDS.map((id) => ({ id, enabled: true, clearance: ['normal'] })));
    for (const id of AGENT_IDS) {
      expect(reg.isEnabled(id)).toBe(true);
      expect(reg.clearance(id)).toEqual(['normal']);
    }
  });

  it('missing state folder is also the defaults', () => {
    expect(loadRegistry(path.join(tmpRoot, 'nope')).isEnabled('chatgpt')).toBe(true);
  });

  it('the default JSON round-trips through the loader', () => {
    write(defaultRegistryJson());
    expect(loadRegistry(state).agents()).toEqual(loadRegistry(path.join(tmpRoot, 'nope')).agents());
    expect(JSON.parse(defaultRegistryJson())).toMatchObject({ version: 1 });
  });

  it('private for chatgpt only: chatgpt sees private, others do not, owner unchanged', () => {
    writeJson({ version: 1, agents: { chatgpt: { clearance: ['normal', 'private'] } } });
    const reg = loadRegistry(state);
    expect(reg.clearance('chatgpt')).toEqual(['normal', 'private']);
    for (const id of AGENT_IDS.filter((a) => a !== 'chatgpt')) expect(reg.clearance(id)).toEqual(['normal']);
    expect(reg.clearance('owner')).toEqual(['normal', 'private']);
    expect(reg.clearance('gateway')).toEqual(['normal']);
  });

  it('clearance always includes normal even if the file lists only private', () => {
    writeJson({ version: 1, agents: { gemini: { clearance: ['private'] }, 'opencode': { clearance: [] } } });
    const reg = loadRegistry(state);
    expect(reg.clearance('gemini')).toEqual(['normal', 'private']);
    expect(reg.clearance('opencode')).toEqual(['normal']);
  });

  it('disabled agent: isEnabled false, clearance [] and assertActorAllowed refuses', () => {
    writeJson({ version: 1, agents: { gemini: { enabled: false, clearance: ['private'] } } });
    const reg = loadRegistry(state);
    expect(reg.isEnabled('gemini')).toBe(false);
    expect(reg.clearance('gemini')).toEqual([]);
    expect(reg.agents().find((a) => a.id === 'gemini')?.enabled).toBe(false);
    expectDenied(() => assertActorAllowed(reg, 'gemini'));
    expect(assertActorAllowed(reg, 'chatgpt')).toBe('chatgpt');
  });

  it('unknown actors and prototype names get no clearance and are not enabled', () => {
    const reg = loadRegistry(state);
    for (const name of ['nobody', 'constructor', '__proto__', 'toString', '']) {
      expect(reg.isEnabled(name)).toBe(false);
      expect(reg.clearance(name as never)).toEqual([]);
    }
  });

  it('returned lists are copies: mutating them changes nothing', () => {
    const reg = loadRegistry(state);
    reg.agents()[0]!.clearance.push('private');
    reg.clearance('chatgpt').push('private');
    expect(reg.clearance('chatgpt')).toEqual(['normal']);
    expect(reg.agents()[0]!.clearance).toEqual(['normal']);
  });

  it('is read when loadRegistry is called only: a later edit changes nothing (restart needed)', () => {
    writeJson({ version: 1, agents: { chatgpt: { clearance: ['private'] } } });
    const reg = loadRegistry(state);
    writeJson({ version: 1, agents: { chatgpt: { enabled: false } } });
    expect(reg.isEnabled('chatgpt')).toBe(true);
    expect(reg.clearance('chatgpt')).toEqual(['normal', 'private']);
    expect(loadRegistry(state).isEnabled('chatgpt')).toBe(false);
  });
});

describe('assertActorAllowed', () => {
  it('owner/gateway/empty/wrong case/padded/unknown => the identical error', () => {
    const reg = loadRegistry(state);
    const bad = ['owner', 'gateway', '', 'OWNER', 'CHATGPT', ' claude-code', 'claude-code ', 'chatgpt\n', 'nobody', '__proto__'];
    const errors: OpError[] = [];
    for (const actor of bad) {
      try {
        assertActorAllowed(reg, actor);
      } catch (err) {
        errors.push(err as OpError);
      }
    }
    expect(errors).toHaveLength(bad.length);
    for (const e of errors) {
      expect(e).toBeInstanceOf(OpError);
      expect(e.code).toBe('POLICY_DENIED');
      expect(e.message).toBe('agent not available');
      expect(e.hint).toBeUndefined();
    }
    expect(new Set(errors.map((e) => `${e.name}|${e.code}|${e.message}|${String(e.hint)}`)).size).toBe(1);
  });

  it('non-string actors are refused the same way', () => {
    const reg = loadRegistry(state);
    expectDenied(() => assertActorAllowed(reg, undefined as unknown as string));
    expectDenied(() => assertActorAllowed(reg, null as unknown as string));
  });

  it('every enabled agent id is returned as is', () => {
    const reg: Registry = loadRegistry(state);
    for (const id of AGENT_IDS) expect(assertActorAllowed(reg, id)).toBe(id);
  });
});

describe('fail closed: an invalid file is RegistryError, never the defaults', () => {
  const bad: Array<[string, () => void]> = [
    ['bad JSON', () => write('{ not json')],
    ['empty file', () => write('')],
    ['array root', () => write('[]')],
    ['null root', () => write('null')],
    ['string root', () => write('"x"')],
    ['wrong version', () => writeJson({ version: 2, agents: {} })],
    ['missing version', () => writeJson({ agents: {} })],
    ['unknown agent id', () => writeJson({ version: 1, agents: { owner: {} } })],
    ['wrong-case agent id', () => writeJson({ version: 1, agents: { ChatGPT: {} } })],
    ['unknown top-level key', () => writeJson({ version: 1, agents: {}, extra: 1 })],
    ['unknown agent key', () => writeJson({ version: 1, agents: { chatgpt: { admin: true } } })],
    ['__proto__ key', () => write('{"version":1,"agents":{"__proto__":{"enabled":false}}}')],
    ['agents is an array', () => writeJson({ version: 1, agents: [] })],
    ['agent entry is null', () => writeJson({ version: 1, agents: { chatgpt: null } })],
    ['enabled is a string', () => writeJson({ version: 1, agents: { chatgpt: { enabled: 'false' } } })],
    ['clearance secret', () => writeJson({ version: 1, agents: { chatgpt: { clearance: ['secret'] } } })],
    ['clearance unknown word', () => writeJson({ version: 1, agents: { chatgpt: { clearance: ['public'] } } })],
    ['clearance wrong case', () => writeJson({ version: 1, agents: { chatgpt: { clearance: ['Private'] } } })],
    ['clearance not an array', () => writeJson({ version: 1, agents: { chatgpt: { clearance: 'private' } } })],
    ['duplicate clearance entries', () => writeJson({ version: 1, agents: { chatgpt: { clearance: ['private', 'private'] } } })],
    ['17 KB file', () => write(JSON.stringify({ version: 1, agents: {}, pad: 'x'.repeat(17 * 1024) }))],
    ['17 KB of whitespace around valid JSON', () => write(`${' '.repeat(17 * 1024)}{"version":1}`)],
    ['BOM', () => write(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"version":1}')]))],
    ['UTF-16 LE with BOM', () => write(Buffer.from('﻿{"version":1}', 'utf16le'))],
    ['UTF-16 LE without BOM', () => write(Buffer.from('{"version":1}', 'utf16le'))],
    ['invalid UTF-8 bytes', () => write(Buffer.concat([Buffer.from('{"version":1,"x":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]))],
    ['a directory named registry.json', () => fs.mkdirSync(file())],
    [
      'a junction registry.json',
      () => {
        const target = path.join(tmpRoot, 'target-dir');
        fs.mkdirSync(target);
        fs.symlinkSync(target, file(), 'junction');
      },
    ],
    [
      'a junction to a directory holding a valid registry',
      () => {
        const target = path.join(tmpRoot, 'elsewhere');
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'registry.json'), defaultRegistryJson());
        fs.symlinkSync(target, file(), 'junction');
      },
    ],
  ];

  for (const [name, setup] of bad) {
    it(name, () => {
      setup();
      const err = expectRegistryError();
      expect(err.message).toContain('registry.json');
    });
  }

  it('a file symlink is refused too (skipped where Windows denies creating one)', () => {
    const real = path.join(tmpRoot, 'real.json');
    fs.writeFileSync(real, defaultRegistryJson());
    try {
      fs.symlinkSync(real, file(), 'file');
    } catch {
      return;
    }
    expectRegistryError();
  });

  it('exactly 16 KB of valid JSON is accepted; one byte more is not', () => {
    const base = '{"version":1,"agents":{}}';
    write(base + ' '.repeat(16 * 1024 - base.length));
    expect(loadRegistry(state).isEnabled('chatgpt')).toBe(true);
    write(base + ' '.repeat(16 * 1024 - base.length + 1));
    expectRegistryError();
  });

  it('error messages contain no absolute path, no state dir and no value from the file', () => {
    const secretWord = 'ZZ-hostile-value-ZZ';
    const cases: Array<() => void> = [
      () => write(`{ ${secretWord}`),
      () => writeJson({ version: 1, agents: { [secretWord]: {} } }),
      () => writeJson({ version: 1, agents: { chatgpt: { clearance: [secretWord] } } }),
      () => writeJson({ version: 1, [secretWord]: 1 }),
      () => {
        fs.rmSync(file(), { force: true });
        fs.mkdirSync(file());
      },
    ];
    for (const setup of cases) {
      fs.rmSync(file(), { recursive: true, force: true });
      setup();
      const err = expectRegistryError();
      const text = `${err.message}\n${err.stack ?? ''}`.split('\n')[0]!;
      expect(text).not.toContain(tmpRoot);
      expect(text).not.toContain(os.tmpdir());
      expect(text).not.toContain(secretWord);
      expect(text).not.toMatch(/[A-Za-z]:[\\/]/);
      expect(err.message).not.toContain('\\');
      expect(err.cause).toBeUndefined();
    }
  });
});

describe('registry clearance agrees with defaultClearance for owner and gateway', () => {
  it('owner sees normal+private, gateway only normal, whatever the agents entries say', () => {
    const variants: unknown[] = [
      undefined,
      { version: 1 },
      { version: 1, agents: {} },
      { version: 1, agents: Object.fromEntries(AGENT_IDS.map((id) => [id, { enabled: false, clearance: ['private'] }])) },
    ];
    for (const v of variants) {
      if (v !== undefined) writeJson(v);
      const reg = loadRegistry(state);
      for (const actor of ['owner', 'gateway'] as const) {
        expect(reg.clearance(actor), actor).toEqual(defaultClearance(actor));
      }
      expect(reg.clearance('gateway')).toEqual(['normal']);
      expect(reg.clearance('owner')).toEqual(['normal', 'private']);
    }
  });

  it('with no grants, every agent equals its defaultClearance', () => {
    const reg = loadRegistry(state);
    for (const id of AGENT_IDS) expect(reg.clearance(id)).toEqual(defaultClearance(id));
  });
});

describe('duplicate JSON keys fail closed at any level', () => {
  const cases: Array<[string, string]> = [
    ['agent key twice (second enables)', '{"version":1,"agents":{"chatgpt":{"enabled":false},"chatgpt":{"enabled":true}}}'],
    ['enabled twice in one entry', '{"version":1,"agents":{"chatgpt":{"enabled":false,"enabled":true}}}'],
    ['clearance twice in one entry', '{"version":1,"agents":{"chatgpt":{"clearance":["private"],"clearance":["normal"]}}}'],
    ['agents twice', '{"version":1,"agents":{"chatgpt":{"enabled":false}},"agents":{}}'],
    ['version twice', '{"version":1,"version":1}'],
    ['escaped spelling of the same key', '{"version":1,"agents":{"chatgpt":{"enabled":false,"enabled":true}}}'],
    ['duplicate inside an unknown nested value', '{"version":1,"agents":{"chatgpt":{"clearance":["normal"],"x":{"a":1,"a":2}}}}'],
    ['duplicate after a string holding braces and quotes', '{"version":1,"agents":{"gemini":{"enabled":true}},"a\"}{":1,"a\"}{":2}'],
  ];
  for (const [name, text] of cases) {
    it(name, () => {
      write(text);
      const err = expectRegistryError();
      expect(err.message).not.toContain('chatgpt');
    });
  }

  it('the same key in different objects is fine, and strings holding braces or key-like text do not confuse it', () => {
    write('{"version":1,"agents":{"chatgpt":{"enabled":false},"gemini":{"enabled":false}}}');
    expect(loadRegistry(state).isEnabled('chatgpt')).toBe(false);
    writeJson({ version: 1, agents: { chatgpt: { enabled: true, clearance: ['normal', 'private'] }, gemini: { clearance: ['normal'] } } });
    expect(loadRegistry(state).clearance('chatgpt')).toEqual(['normal', 'private']);
  });

  it('a 16 KB hostile file (deep nesting, long strings, many quotes) is checked in linear time', () => {
    const budget = 16 * 1024;
    const inputs = [
      '['.repeat(budget),
      `{"version":1,"a":"${String.raw`\\`.repeat(budget / 4 - 10)}"}`,
      '{"a":'.repeat(budget / 5),
      `{${'"k":1,'.repeat(budget / 8)}`,
      '"'.repeat(budget),
    ];
    for (const text of inputs) {
      write(text.slice(0, budget));
      const t0 = Date.now();
      expectRegistryError();
      expect(Date.now() - t0).toBeLessThan(500);
    }
  });
});

describe('hasDuplicateKeys (the raw-text scan)', () => {
  it.each([
    ['{"a":1,"a":2}', true],
    ['{"a":1,"b":{"a":2}}', false],
    ['{"a":{"b":1},"c":{"b":2}}', false],
    ['{"a":{"b":1,"b":2}}', true],
    ['[{"a":1},{"a":2}]', false],
    ['[{"a":1,"a":2}]', true],
    ['{"a":"a","b":"a"}', false],
    ['{"a":["a","a"],"b":1}', false],
    ['{"a":1,"\u0061":2}', true],
    ['{"a\\"":1,"a\\"":2}', true],
    ['{"}{":1,"a":{"}{":2}}', false],
    ['{"x":"}{\\"","a":1,"a":2}', true],
    ['{"x":"\\\\","x":1}', true],
    ['{"":1,"":2}', true],
    ['{"__proto__":1,"__proto__":2}', true],
    ['{"a":1,"b":2,"c":3}', false],
    ['{"a":[1,2,{"b":1}],"b":2}', false],
    ['', false],
  ])('%s => %s', (text, expected) => {
    expect(hasDuplicateKeys(text)).toBe(expected);
  });
});
