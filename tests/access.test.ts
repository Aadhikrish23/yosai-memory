import { describe, expect, it } from 'vitest';
import { AGENT_IDS, type ActorId } from '../src/agents.js';
import {
  canSee,
  checkCreate,
  checkUpdate,
  defaultClearance,
  FOLDER_POLICY,
  type ClearanceProvider,
} from '../src/ops/access.js';
import { OpError, type OpErrorCode } from '../src/ops/errors.js';
import { VAULT_FOLDERS } from '../src/vault/layout.js';
import {
  NOTE_TYPES,
  parseNoteMeta,
  type NoteMeta,
  type NoteStatus,
  type NoteType,
  type Sensitivity,
  type Tier,
} from '../src/schema/note.js';

const ACTORS: ActorId[] = [...AGENT_IDS, 'owner', 'gateway'];
const AGENTS: ActorId[] = [...AGENT_IDS];

interface Target {
  path: string;
  type: NoteType;
  tier: Tier;
  status: NoteStatus;
  sensitivity: Sensitivity;
}

function target(over: Partial<Target> = {}): Target {
  return {
    path: '03-Knowledge/x.md',
    type: 'knowledge',
    tier: 'auto',
    status: 'draft',
    sensitivity: 'normal',
    ...over,
  };
}

function meta(over: Record<string, unknown> = {}): NoteMeta {
  return parseNoteMeta({
    id: 'mem-11111111-2222-3333-4444-555555555555',
    type: 'knowledge',
    title: 'Secret plans',
    status: 'draft',
    tier: 'auto',
    created: '2026-12-06T10:00:00+00:00',
    updated: '2026-12-06T10:00:00+00:00',
    created_by: 'gemini',
    updated_by: 'gemini',
    source: 'test',
    ...over,
  });
}

function code(fn: () => void): { code: OpErrorCode; hint?: string; message: string } {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OpError);
    const e = error as OpError;
    return { code: e.code, hint: e.hint, message: e.message };
  }
  throw new Error('expected an OpError but nothing was thrown');
}

const dc = defaultClearance;

describe('OpError', () => {
  it('carries code, hint and cause', () => {
    const cause = new Error('inner');
    const e = new OpError('POLICY_DENIED', 'nope', { hint: 'try x', cause });
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('OpError');
    expect(e.code).toBe('POLICY_DENIED');
    expect(e.hint).toBe('try x');
    expect(e.cause).toBe(cause);
    expect(new OpError('NOT_FOUND', 'm').hint).toBeUndefined();
  });
});

describe('clearance', () => {
  it('defaultClearance: agents see normal only, owner sees normal and private, nobody sees secret', () => {
    for (const a of AGENTS) expect(dc(a)).toEqual(['normal']);
    expect(dc('gateway')).toEqual(['normal']);
    expect(dc('owner')).toEqual(['normal', 'private']);
    for (const a of ACTORS) expect(dc(a)).not.toContain('secret');
  });

  it('defaultClearance returns a fresh array each call', () => {
    const first = dc('owner');
    first.push('secret');
    expect(dc('owner')).toEqual(['normal', 'private']);
  });

  it('canSee honours a custom clearance provider but never allows secret', () => {
    const generous: ClearanceProvider = () => ['normal', 'private', 'secret'];
    const none: ClearanceProvider = () => [];
    expect(canSee('gemini', 'private', generous)).toBe(true);
    expect(canSee('gemini', 'normal', generous)).toBe(true);
    expect(canSee('owner', 'secret', generous)).toBe(false);
    expect(canSee('gateway', 'secret', generous)).toBe(false);
    expect(canSee('gemini', 'normal', none)).toBe(false);
    expect(canSee('gemini', 'private', dc)).toBe(false);
    expect(canSee('owner', 'private', dc)).toBe(true);
    expect(canSee('owner', 'secret', dc)).toBe(false);
  });
});

describe('FOLDER_POLICY', () => {
  it('matches the spec table', () => {
    expect(FOLDER_POLICY).toEqual({
      '00-System': 'read-only',
      '01-Identity': 'approval',
      '02-Projects': 'auto',
      '03-Knowledge': 'auto',
      '04-Memory': 'approval',
      '05-Agents': 'own-folder',
      '06-Inbox': 'auto',
      '07-Decisions': 'approval',
      '08-Daily': 'append-only',
      '09-Archive': 'gateway-only',
      '99-Meta': 'read-only',
    });
  });
});

describe('FOLDER_POLICY structure', () => {
  it('has exactly the vault layout folders and is frozen', () => {
    expect(Object.keys(FOLDER_POLICY).sort()).toEqual([...VAULT_FOLDERS].sort());
    expect(Object.isFrozen(FOLDER_POLICY)).toBe(true);
    expect(() => {
      (FOLDER_POLICY as Record<string, string>)['03-Knowledge'] = 'approval';
    }).toThrow();
    expect(() => {
      (FOLDER_POLICY as Record<string, string>)['10-New'] = 'auto';
    }).toThrow();
  });

  it('checks accept an alternative policy map as last parameter', () => {
    const custom = { ...FOLDER_POLICY, '03-Knowledge': 'approval' as const, '01-Identity': 'auto' as const };
    expect(code(() => checkCreate('gemini', target(), dc, custom)).hint).toContain('memory_propose');
    expect(() => checkCreate('gemini', target({ path: '01-Identity/x.md' }), dc, custom)).not.toThrow();
    expect(code(() => checkUpdate('gemini', { path: '03-Knowledge/x.md', meta: meta() }, { body: 'b' }, dc, custom)).code).toBe(
      'POLICY_DENIED',
    );
  });
});

describe('checkCreate', () => {
  const FOLDERS = VAULT_FOLDERS.filter((f) => f !== '05-Agents');

  it('folder x actor table', () => {
    for (const folder of FOLDERS) {
      const policy = FOLDER_POLICY[folder];
      for (const actor of ACTORS) {
        const run = () => checkCreate(actor, target({ path: `${folder}/x.md` }), dc);
        if (actor === 'owner' || actor === 'gateway' || policy === 'auto') {
          expect(run, `${actor} ${folder}`).not.toThrow();
        } else {
          const err = code(run);
          expect(err.code, `${actor} ${folder}`).toBe('POLICY_DENIED');
          expect(err.hint, `${actor} ${folder}`).toBeTruthy();
          if (policy === 'approval') expect(err.hint).toContain('memory_propose');
          if (policy === 'append-only') expect(err.hint).toContain('memory_daily_log');
        }
      }
    }
  });

  it('05-Agents: only the own folder, compared case-insensitively on whole segments', () => {
    for (const actor of AGENTS) {
      const t = (p: string) => target({ path: p, type: 'agent' });
      expect(() => checkCreate(actor, t(`05-Agents/${actor}/x.md`), dc)).not.toThrow();
      expect(() => checkCreate(actor, t(`05-Agents/${actor.toUpperCase()}/sub/x.md`), dc)).not.toThrow();
      expect(() => checkCreate(actor, t(`05-agents/${actor}/x.md`), dc)).not.toThrow();
      for (const other of AGENTS.filter((o) => o !== actor)) {
        expect(code(() => checkCreate(actor, t(`05-Agents/${other}/x.md`), dc)).code).toBe('POLICY_DENIED');
      }
      expect(code(() => checkCreate(actor, t(`05-Agents/${actor}-evil/x.md`), dc)).code).toBe('POLICY_DENIED');
      expect(code(() => checkCreate(actor, t(`05-Agents/${actor}.md`), dc)).code).toBe('POLICY_DENIED');
      expect(code(() => checkCreate(actor, t(`05-Agents/${actor}`), dc)).code).toBe('POLICY_DENIED');
      expect(code(() => checkCreate(actor, t('05-Agents/x.md'), dc)).code).toBe('POLICY_DENIED');
    }
    expect(code(() => checkCreate('gemini', target({ path: '05-Agents/gemini-evil/x.md', type: 'agent' }), dc)).code).toBe(
      'POLICY_DENIED',
    );
    for (const actor of ['owner', 'gateway'] as const) {
      expect(() => checkCreate(actor, target({ path: '05-Agents/gemini/x.md', type: 'agent' }), dc)).not.toThrow();
    }
  });

  it('folder names are matched case-insensitively (NTFS) but only as whole segments', () => {
    expect(() => checkCreate('gemini', target({ path: '03-knowledge/x.md' }), dc)).not.toThrow();
    expect(() => checkCreate('gemini', target({ path: '06-INBOX/x.md' }), dc)).not.toThrow();
    expect(code(() => checkCreate('gemini', target({ path: '01-identity/x.md' }), dc)).hint).toContain('memory_propose');
    expect(code(() => checkCreate('gemini', target({ path: '03-Knowledgebase/x.md' }), dc)).code).toBe('POLICY_DENIED');
    expect(code(() => checkCreate('gemini', target({ path: '03-Knowledge-extra/x.md' }), dc)).code).toBe('POLICY_DENIED');
  });

  it('vault root and unknown folders: agents refused, owner and gateway allowed', () => {
    for (const p of ['x.md', 'Welcome.md', 'Random/x.md', '10-Other/x.md', '03-KNOWL~1/x.md']) {
      const err = code(() => checkCreate('chatgpt', target({ path: p }), dc));
      expect(err.code, p).toBe('POLICY_DENIED');
      expect(err.hint).toContain('allowed folder');
      for (const actor of ['owner', 'gateway'] as const) {
        expect(() => checkCreate(actor, target({ path: p }), dc), p).not.toThrow();
      }
    }
  });

  it('a file whose name equals a folder name is not inside that folder', () => {
    expect(code(() => checkCreate('gemini', target({ path: '03-Knowledge' }), dc)).code).toBe('POLICY_DENIED');
  });

  it('accepts unicode and spaces in an allowed folder', () => {
    expect(() => checkCreate('gemini', target({ path: '03-Knowledge/日本語 ノート/ça va.md' }), dc)).not.toThrow();
  });

  it('an agent cannot create approved, canonical, identity, preference, decision, memory, proposal or daily notes', () => {
    for (const actor of AGENTS) {
      for (const status of ['proposed', 'approved', 'rejected', 'superseded', 'archived'] as const) {
        expect(code(() => checkCreate(actor, target({ status }), dc)).code, status).toBe('POLICY_DENIED');
      }
      expect(code(() => checkCreate(actor, target({ tier: 'canonical' }), dc)).code).toBe('POLICY_DENIED');
      for (const type of ['identity', 'preference', 'decision', 'memory', 'proposal', 'daily'] as const) {
        const err = code(() => checkCreate(actor, target({ type }), dc));
        expect(err.code, type).toBe('POLICY_DENIED');
        expect(err.hint).toBeTruthy();
      }
      for (const type of ['project', 'knowledge', 'inbox', 'agent'] as const) {
        expect(() => checkCreate(actor, target({ type }), dc), type).not.toThrow();
      }
      for (const type of NOTE_TYPES) {
        const allowed = ['project', 'knowledge', 'inbox', 'agent'].includes(type);
        const run = () => checkCreate(actor, target({ type }), dc);
        if (allowed) expect(run, type).not.toThrow();
        else expect(code(run).code, type).toBe('POLICY_DENIED');
      }
      for (const type of ['IDENTITY', 'unknown', '', '__proto__']) {
        expect(code(() => checkCreate(actor, target({ type: type as NoteType }), dc)).code, type).toBe('INVALID_INPUT');
      }
    }
  });

  it('owner and gateway creates validate enum values too', () => {
    for (const actor of ['owner', 'gateway'] as const) {
      const bad: Array<Partial<Record<keyof Target, string>>> = [
        { sensitivity: 'top-secret' },
        { status: 'done' },
        { tier: 'gold' },
        { type: 'IDENTITY' },
        { type: '' },
      ];
      for (const over of bad) {
        expect(code(() => checkCreate(actor, target(over as Partial<Target>), dc)).code, JSON.stringify(over)).toBe('INVALID_INPUT');
      }
    }
  });

  it('owner and gateway may create canonical approved identity notes', () => {
    for (const actor of ['owner', 'gateway'] as const) {
      expect(() =>
        checkCreate(
          actor,
          target({ path: '01-Identity/me.md', type: 'identity', tier: 'canonical', status: 'approved', sensitivity: 'private' }),
          dc,
        ),
      ).not.toThrow();
    }
  });

  it('agents may create normal and private notes but never secret ones', () => {
    expect(() => checkCreate('gemini', target({ sensitivity: 'normal' }), dc)).not.toThrow();
    expect(() => checkCreate('gemini', target({ sensitivity: 'private' }), dc)).not.toThrow();
    const err = code(() => checkCreate('gemini', target({ sensitivity: 'secret' }), dc));
    expect(err.code).toBe('POLICY_DENIED');
    expect(err.hint).toContain('Obsidian');
  });

  it('rejects paths that are not clean vault-relative paths for every actor', () => {
    const bad = [
      '',
      '../x.md',
      '03-Knowledge/../01-Identity/x.md',
      '03-Knowledge/..',
      '03-Knowledge//x.md',
      '/03-Knowledge/x.md',
      '03-Knowledge/x.md/',
      '03-Knowledge\\x.md',
      'C:/Windows/x.md',
      'c:x.md',
      '03-Knowledge/./x.md',
      '03-Knowledge/x\0.md',
      '03-Knowledge. /x.md',
      '03-Knowledge./x.md',
      '03-Knowledge /x.md',
      '.. /x.md',
      '03-Knowledge/.. /x.md',
      '.../x.md',
      '03-Knowledge/x.md:y',
      '03-Knowledge/x.md::$DATA',
      '03-Knowledge/x.md.',
      '03-Knowledge/x.md ',
      '03-Knowledge/a<b.md',
      '03-Knowledge/a>b.md',
      '03-Knowledge/a"b.md',
      '03-Knowledge/a|b.md',
      '03-Knowledge/a?b.md',
      '03-Knowledge/a*b.md',
      '03-Knowledge/a\u0001b.md',
      '03-Knowledge/CON.md',
      '03-Knowledge/nul',
      '03-Knowledge/aux.tar.gz',
      '03-Knowledge/com1.md',
      '03-Knowledge/LPT\u00b2.md',
      '03-Knowledge/conin$',
      '.git/x.md',
      '.obsidian/x.md',
      '03-Knowledge/.Obsidian/x.md',
      '_gateway-state/x.md',
    ];
    for (const actor of ACTORS) {
      for (const p of bad) {
        expect(code(() => checkCreate(actor, target({ path: p }), dc)).code, `${actor} ${JSON.stringify(p)}`).toBe('INVALID_INPUT');
      }
    }
  });

  it('error messages never contain the note title or text', () => {
    const err = code(() => checkCreate('gemini', target({ path: '01-Identity/x.md' }), dc));
    expect(err.message).not.toMatch(/secret plans/i);
  });
});

describe('checkUpdate', () => {
  const cur = (path = '03-Knowledge/x.md', over: Record<string, unknown> = {}) => ({ path, meta: meta(over) });

  it('folder x actor table', () => {
    for (const folder of VAULT_FOLDERS.filter((f) => f !== '05-Agents')) {
      const policy = FOLDER_POLICY[folder];
      for (const actor of ACTORS) {
        const run = () => checkUpdate(actor, cur(`${folder}/x.md`), { set: { title: 'New' } }, dc);
        if (actor === 'owner' || actor === 'gateway' || policy === 'auto') {
          expect(run, `${actor} ${folder}`).not.toThrow();
        } else {
          expect(code(run).code, `${actor} ${folder}`).toBe('POLICY_DENIED');
        }
      }
    }
  });

  it('05-Agents update only in the own folder', () => {
    expect(() => checkUpdate('gemini', cur('05-Agents/gemini/x.md'), { body: 'b' }, dc)).not.toThrow();
    expect(code(() => checkUpdate('gemini', cur('05-Agents/chatgpt/x.md'), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
    expect(code(() => checkUpdate('gemini', cur('05-Agents/gemini-evil/x.md'), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
    expect(() => checkUpdate('owner', cur('05-Agents/chatgpt/x.md'), { body: 'b' }, dc)).not.toThrow();
  });

  it('unknown folder or vault root: agents refused, owner and gateway allowed', () => {
    for (const p of ['Welcome.md', 'Other/x.md']) {
      expect(code(() => checkUpdate('gemini', cur(p), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
      expect(() => checkUpdate('owner', cur(p), { body: 'b' }, dc)).not.toThrow();
      expect(() => checkUpdate('gateway', cur(p), { body: 'b' }, dc)).not.toThrow();
    }
  });

  it('folder name matching is case-insensitive and whole-segment', () => {
    expect(() => checkUpdate('gemini', cur('03-knowledge/x.md'), { body: 'b' }, dc)).not.toThrow();
    expect(code(() => checkUpdate('gemini', cur('03-Knowledgebase/x.md'), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
  });

  it('title, tags, links, body, subject, attribute, confidence, expires, source, extra keys and raised sensitivity are allowed', () => {
    const set = {
      title: 'New',
      tags: ['a'],
      links: ['[[b]]'],
      confidence: 0.5,
      subject: 's',
      attribute: 'a',
      expires: '2027-01-01T00:00:00Z',
      source: 'src',
      custom_field: { nested: 1 },
      sensitivity: 'private',
    };
    for (const actor of AGENTS) {
      expect(() => checkUpdate(actor, cur(), { set, body: 'new body' }, dc)).not.toThrow();
      expect(() => checkUpdate(actor, cur(), { body: 'only body' }, dc)).not.toThrow();
      expect(() => checkUpdate(actor, cur(), {}, dc)).not.toThrow();
    }
  });

  it('an agent patch with status, tier, type, id, created, updated, created_by, updated_by or supersedes is refused', () => {
    const keys = ['status', 'tier', 'type', 'id', 'created', 'updated', 'created_by', 'updated_by', 'supersedes'];
    for (const actor of AGENTS) {
      for (const key of keys) {
        const err = code(() => checkUpdate(actor, cur(), { set: { title: 'ok', [key]: 'x' } }, dc));
        expect(err.code, `${actor} ${key}`).toBe('POLICY_DENIED');
        expect(err.message).toContain(key);
      }
    }
    for (const actor of ['owner', 'gateway'] as const) {
      for (const key of keys) {
        expect(() => checkUpdate(actor, cur(), { set: { [key]: 'x' } }, dc), `${actor} ${key}`).not.toThrow();
      }
    }
  });

  it('lowering sensitivity is refused for agents, raising and keeping are allowed, invalid values are INVALID_INPUT', () => {
    const order: Sensitivity[] = ['normal', 'private', 'secret'];
    for (const from of order) {
      for (const to of order) {
        // a secret note is never visible to anybody, so it cannot even be a starting point for an agent
        if (from === 'secret') continue;
        const run = () => checkUpdate('gemini', cur('03-Knowledge/x.md', { sensitivity: from }), { set: { sensitivity: to } }, (a) =>
          a === 'gemini' ? ['normal', 'private'] : dc(a),
        );
        if (order.indexOf(to) < order.indexOf(from) || to === 'secret') {
          expect(code(run).code, `${from}->${to}`).toBe('POLICY_DENIED');
        } else {
          expect(run, `${from}->${to}`).not.toThrow();
        }
      }
    }
    const wide: ClearanceProvider = () => ['normal', 'private'];
    expect(code(() => checkUpdate('gemini', cur('03-Knowledge/x.md', { sensitivity: 'private' }), { set: { sensitivity: 'normal' } }, wide)).code).toBe(
      'POLICY_DENIED',
    );
    for (const bad of ['top-secret', 1, null, undefined, {}]) {
      for (const actor of ACTORS) {
        expect(code(() => checkUpdate(actor, cur(), { set: { sensitivity: bad } }, dc)).code, `${actor} ${String(bad)}`).toBe('INVALID_INPUT');
      }
    }
    // owner may lower
    expect(() => checkUpdate('owner', cur('03-Knowledge/x.md', { sensitivity: 'private' }), { set: { sensitivity: 'normal' } }, dc)).not.toThrow();
  });

  it('update of an unmanaged note, an approved note, a canonical note or an uncleared note by an agent is refused', () => {
    for (const actor of AGENTS) {
      expect(code(() => checkUpdate(actor, { path: '03-Knowledge/x.md', meta: null }, { body: 'b' }, dc)).code).toBe('ACCESS_DENIED');
      for (const status of ['approved', 'superseded', 'archived', 'rejected'] as const) {
        expect(code(() => checkUpdate(actor, cur('03-Knowledge/x.md', { status }), { body: 'b' }, dc)).code, status).toBe('POLICY_DENIED');
      }
      expect(code(() => checkUpdate(actor, cur('03-Knowledge/x.md', { tier: 'canonical' }), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
      expect(code(() => checkUpdate(actor, cur('03-Knowledge/x.md', { sensitivity: 'private' }), { body: 'b' }, dc)).code).toBe('ACCESS_DENIED');
      expect(code(() => checkUpdate(actor, cur('03-Knowledge/x.md', { sensitivity: 'secret' }), { body: 'b' }, () => ['normal', 'private', 'secret'])).code).toBe(
        'ACCESS_DENIED',
      );
    }
    // draft and proposed are updatable
    expect(() => checkUpdate('gemini', cur('03-Knowledge/x.md', { status: 'proposed' }), { body: 'b' }, dc)).not.toThrow();
    // owner and gateway may update unmanaged / approved / canonical notes
    for (const actor of ['owner', 'gateway'] as const) {
      expect(() => checkUpdate(actor, { path: 'Welcome.md', meta: null }, { body: 'b' }, dc)).not.toThrow();
      expect(() => checkUpdate(actor, cur('03-Knowledge/x.md', { status: 'approved', tier: 'canonical' }), { body: 'b' }, dc)).not.toThrow();
    }
  });

  it('a cleared agent can update a private note', () => {
    const cleared: ClearanceProvider = () => ['normal', 'private'];
    expect(() => checkUpdate('gemini', cur('03-Knowledge/x.md', { sensitivity: 'private' }), { body: 'b' }, cleared)).not.toThrow();
  });

  it('08-Daily and 09-Archive are never updatable by agents', () => {
    expect(code(() => checkUpdate('gemini', cur('08-Daily/2026-12-06.md'), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
    expect(code(() => checkUpdate('gemini', cur('09-Archive/x.md'), { body: 'b' }, dc)).code).toBe('POLICY_DENIED');
  });

  it('prototype-polluting keys in a patch are refused for every actor', () => {
    for (const actor of ACTORS) {
      for (const key of ['__proto__', 'constructor', 'prototype']) {
        const set = JSON.parse(`{"title":"ok","${key}":{"x":1}}`) as Record<string, unknown>;
        expect(code(() => checkUpdate(actor, cur(), { set }, dc)).code, `${actor} ${key}`).toBe('INVALID_INPUT');
      }
      const nested = JSON.parse('{"extra":{"a":[{"__proto__":{"x":1}}]}}') as Record<string, unknown>;
      expect(code(() => checkUpdate(actor, cur(), { set: nested }, dc)).code, actor).toBe('INVALID_INPUT');
    }
  });

  it('rejects unclean paths for every actor', () => {
    for (const actor of ACTORS) {
      for (const p of ['../x.md', '03-Knowledge/../x.md', '03-Knowledge\\x.md', 'C:/x.md', '03-Knowledge//x.md', '']) {
        expect(code(() => checkUpdate(actor, cur(p), { body: 'b' }, dc)).code, `${actor} ${p}`).toBe('INVALID_INPUT');
      }
    }
  });

  it('error messages never contain the note title', () => {
    const errs = [
      code(() => checkUpdate('gemini', cur('03-Knowledge/x.md', { sensitivity: 'private' }), { body: 'b' }, dc)),
      code(() => checkUpdate('gemini', cur('03-Knowledge/x.md', { status: 'approved' }), { body: 'b' }, dc)),
      code(() => checkUpdate('gemini', cur('01-Identity/x.md'), { body: 'b' }, dc)),
      code(() => checkUpdate('gemini', { path: 'x.md', meta: null }, { body: 'b' }, dc)),
    ];
    for (const e of errs) expect(e.message).not.toMatch(/secret plans/i);
  });
});

describe('lookalike folders and ids (NTFS folds ASCII case only here)', () => {
  const fullwidth = (t: string) => t.replace(/[A-Za-z0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
  const lookalikes = [
    '03-\u212anowledge', // KELVIN SIGN lowercases to k
    fullwidth('03-Knowledge'),
    '03-Knowledg\u0435', // cyrillic e
    '06-\u0130nbox', // dotted capital I
    '06-\u0131nbox', // dotless i
    '06-Inbox\u00a0',
    '03-KNOWL~1',
  ];

  it('non-ASCII or 8.3 spellings of a top-level folder are unknown folders for agents (create and update)', () => {
    for (const actor of AGENTS) {
      for (const folder of lookalikes) {
        const p = `${folder}/x.md`;
        expect(code(() => checkCreate(actor, target({ path: p }), dc)).code, `create ${actor} ${folder}`).toBe('POLICY_DENIED');
        expect(code(() => checkUpdate(actor, { path: p, meta: meta() }, { body: 'b' }, dc)).code, `update ${actor} ${folder}`).toBe(
          'POLICY_DENIED',
        );
      }
    }
  });

  it('a Kelvin-sign folder is not 03-Knowledge but the real one still works', () => {
    expect(() => checkCreate('gemini', target({ path: '03-Knowledge/x.md' }), dc)).not.toThrow();
    expect(code(() => checkCreate('gemini', target({ path: '03-\u212Anowledge/x.md' }), dc)).code).toBe('POLICY_DENIED');
  });

  it('own-folder id must match in ASCII case folding only', () => {
    const t = (p: string) => target({ path: p, type: 'agent' });
    for (const actor of AGENTS) {
      const kelvin = actor.replaceAll('k', '\u212A');
      const fw = fullwidth(actor);
      const turkish = actor.replaceAll('i', '\u0131').replaceAll('a', '\u0130');
      for (const id of [kelvin, fw, turkish, `${actor}\u00a0`, `${actor}\u212A`]) {
        if (id === actor) continue;
        expect(code(() => checkCreate(actor, t(`05-Agents/${id}/x.md`), dc)).code, `create ${actor} ${id}`).toBe('POLICY_DENIED');
        expect(code(() => checkUpdate(actor, { path: `05-Agents/${id}/x.md`, meta: meta({ type: 'agent' }) }, { body: 'b' }, dc)).code).toBe(
          'POLICY_DENIED',
        );
      }
    }
    expect(code(() => checkCreate('claude-chat', t('05-Agents/claude-des\u212Atop-a/x.md'), dc)).code).toBe('POLICY_DENIED');
    expect(() => checkCreate('claude-chat', t('05-Agents/CLAUDE-CHAT/x.md'), dc)).not.toThrow();
  });

  it('owner and gateway are not restricted by lookalike folders', () => {
    for (const actor of ['owner', 'gateway'] as const) {
      expect(() => checkCreate(actor, target({ path: '03-\u212Anowledge/x.md' }), dc)).not.toThrow();
    }
  });
});

describe('runtime-invalid arguments', () => {
  const cur = { path: '03-Knowledge/x.md', meta: meta() };

  it('invalid actors are INVALID_INPUT and never treated as an agent with rights', () => {
    for (const actor of [undefined, null, '', 'admin', 'OWNER', 'Owner', 'gemini ', 42, {}, ['owner']]) {
      const a = actor as unknown as ActorId;
      expect(code(() => checkCreate(a, target(), dc)).code, String(actor)).toBe('INVALID_INPUT');
      expect(code(() => checkUpdate(a, cur, { body: 'b' }, dc)).code, String(actor)).toBe('INVALID_INPUT');
    }
  });

  it('patch.set must be a plain object and body a string', () => {
    for (const set of [null, [], ['status'], 'status', 5, true, new Date(), new Map(), Object.create({ status: 'approved' })]) {
      for (const actor of ACTORS) {
        expect(
          code(() => checkUpdate(actor, cur, { set: set as unknown as Record<string, unknown> }, dc)).code,
          `${actor} ${Object.prototype.toString.call(set)}`,
        ).toBe('INVALID_INPUT');
      }
    }
    expect(() => checkUpdate('gemini', cur, { set: Object.create(null) as Record<string, unknown> }, dc)).not.toThrow();
    expect(() => checkUpdate('gemini', cur, { set: { title: 'x' } }, dc)).not.toThrow();
    for (const body of [5, null, {}, ['a']]) {
      for (const actor of ACTORS) {
        expect(code(() => checkUpdate(actor, cur, { body: body as unknown as string }, dc)).code).toBe('INVALID_INPUT');
      }
    }
  });

  it('agents cannot raise sensitivity to secret on update either; private stays allowed; owner unaffected', () => {
    for (const actor of AGENTS) {
      const err = code(() => checkUpdate(actor, cur, { set: { sensitivity: 'secret' } }, dc));
      expect(err.code).toBe('POLICY_DENIED');
      expect(err.hint).toContain('Obsidian');
      expect(() => checkUpdate(actor, cur, { set: { sensitivity: 'private' } }, dc)).not.toThrow();
    }
    expect(() => checkUpdate('owner', cur, { set: { sensitivity: 'secret' } }, dc)).not.toThrow();
    expect(() => checkUpdate('gateway', cur, { set: { sensitivity: 'secret' } }, dc)).not.toThrow();
  });
});

describe('no existence oracle', () => {
  const folder = '03-Knowledge/x.md';

  it('unmanaged and private notes give identical code and message to an uncleared agent', () => {
    for (const actor of AGENTS) {
      const unmanaged = code(() => checkUpdate(actor, { path: folder, meta: null }, { body: 'b' }, dc));
      const priv = code(() => checkUpdate(actor, { path: folder, meta: meta({ sensitivity: 'private' }) }, { body: 'b' }, dc));
      const secret = code(() => checkUpdate(actor, { path: folder, meta: meta({ sensitivity: 'secret' }) }, { body: 'b' }, dc));
      expect(unmanaged.code).toBe('ACCESS_DENIED');
      expect(unmanaged).toEqual(priv);
      expect(unmanaged).toEqual(secret);
      // also identical in forbidden folders and for non-updatable states: visibility is decided first
      for (const p of ['01-Identity/x.md', '08-Daily/x.md', 'Welcome.md']) {
        expect(code(() => checkUpdate(actor, { path: p, meta: null }, { body: 'b' }, dc))).toEqual(unmanaged);
        expect(code(() => checkUpdate(actor, { path: p, meta: meta({ sensitivity: 'private', status: 'approved' }) }, { body: 'b' }, dc))).toEqual(
          unmanaged,
        );
      }
    }
  });

  it('visible but forbidden notes differ from hidden ones, and a cleared actor sees the policy reason for unmanaged notes', () => {
    const hidden = code(() => checkUpdate('gemini', { path: folder, meta: null }, { body: 'b' }, dc));
    const visibleForbidden = code(() => checkUpdate('gemini', { path: folder, meta: meta({ status: 'approved' }) }, { body: 'b' }, dc));
    expect(visibleForbidden.code).toBe('POLICY_DENIED');
    expect(visibleForbidden).not.toEqual(hidden);
    const cleared: ClearanceProvider = () => ['normal', 'private'];
    expect(code(() => checkUpdate('gemini', { path: folder, meta: null }, { body: 'b' }, cleared)).code).toBe('POLICY_DENIED');
  });

  it('no error message contains the title', () => {
    const t = meta({ title: 'Hunter2 Banking Details' });
    const results = [
      () => checkUpdate('gemini', { path: folder, meta: { ...t, sensitivity: 'private' } }, { body: 'b' }, dc),
      () => checkUpdate('gemini', { path: folder, meta: { ...t, status: 'approved' } }, { body: 'b' }, dc),
      () => checkUpdate('gemini', { path: '01-Identity/x.md', meta: t }, { body: 'b' }, dc),
      () => checkUpdate('gemini', { path: folder, meta: t }, { set: { status: 'approved' } }, dc),
    ];
    for (const run of results) {
      const e = code(run);
      expect(e.message).not.toMatch(/hunter2|banking/i);
      expect(e.hint ?? '').not.toMatch(/hunter2|banking/i);
    }
  });
});
