import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_IDS } from '../src/agents.js';
import { FOLDER_POLICY, HARD_FLOOR, type FolderPolicyKind } from '../src/ops/access.js';
import { createPolicyProvider, MAX_POLICY_BYTES, MAX_POLICY_LINES, parsePolicy, POLICY_KIND_ORDER } from '../src/ops/policy.js';
import { createAuditLog } from '../src/storage/audit.js';
import { VAULT_FOLDERS } from '../src/vault/layout.js';
import {
  auditEntries,
  auditText,
  caught,
  created,
  ID,
  managed,
  open,
  read,
  snapshot,
  state,
  tmp,
  useServiceFixture,
  vault,
  write,
} from './helpers/service-fixture.js';

useServiceFixture();

const POLICY_REL = '00-System/policy.yaml';
const linkType = process.platform === 'win32' ? 'junction' : 'dir';
const rank = (k: FolderPolicyKind): number => POLICY_KIND_ORDER.indexOf(k);
const MARKER = 'ZZSECRETMARKER';

function policyText(folders: Record<string, string>, extra = ''): string {
  const lines = ['version: 1', 'folders:', ...Object.entries(folders).map(([k, v]) => `  ${k}: ${v}`)];
  return lines.join('\n') + '\n' + extra;
}

function policyEntries(): Array<Record<string, unknown>> {
  return auditEntries().filter((e) => e.detail === 'policy-invalid');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// parsePolicy: pure
// ---------------------------------------------------------------------------------------------
describe('parsePolicy', () => {
  it('a valid override tightens 03-Knowledge to approval and leaves every other folder at its default', () => {
    const r = parsePolicy(policyText({ '03-Knowledge': 'approval' }));
    expect(r.invalid).toBeNull();
    expect(r.policy['03-Knowledge']).toBe('approval');
    for (const f of VAULT_FOLDERS) if (f !== '03-Knowledge') expect(r.policy[f]).toBe(FOLDER_POLICY[f]);
    expect(Object.isFrozen(r.policy)).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('HARD_FLOOR holds the six protected folders and the code default is never looser than it', () => {
    expect(HARD_FLOOR['00-System']).toBe('read-only');
    expect(HARD_FLOOR['01-Identity']).toBe('approval');
    expect(HARD_FLOOR['04-Memory']).toBe('approval');
    expect(HARD_FLOOR['07-Decisions']).toBe('approval');
    expect(HARD_FLOOR['09-Archive']).toBe('gateway-only');
    expect(HARD_FLOOR['99-Meta']).toBe('read-only');
    expect(Object.isFrozen(HARD_FLOOR)).toBe(true);
    for (const f of VAULT_FOLDERS) expect(rank(FOLDER_POLICY[f])).toBeGreaterThanOrEqual(rank(HARD_FLOOR[f]));
  });

  it('for every folder and every kind the effective kind is never looser than the default or the hard floor', () => {
    for (const folder of VAULT_FOLDERS) {
      for (const kind of POLICY_KIND_ORDER) {
        const r = parsePolicy(policyText({ [folder]: kind }));
        expect(r.invalid).toBeNull();
        const eff = r.policy[folder]!;
        const floor = Math.max(rank(FOLDER_POLICY[folder]), rank(HARD_FLOOR[folder]));
        expect(rank(eff)).toBeGreaterThanOrEqual(floor);
        expect(eff).toBe(rank(kind) >= floor ? kind : POLICY_KIND_ORDER[floor]);
        // A looser value is ignored with a warning; an equal or stricter one is taken silently.
        expect(r.warnings.length).toBe(rank(kind) < floor ? 1 : 0);
      }
    }
  });

  it.each(['00-System', '01-Identity', '04-Memory', '07-Decisions', '09-Archive', '99-Meta'] as const)(
    'loosening %s to auto, own-folder or append-only is ignored and warned about',
    (folder) => {
      for (const kind of ['auto', 'own-folder', 'append-only'] as const) {
        const r = parsePolicy(policyText({ [folder]: kind }));
        expect(r.policy[folder]).toBe(FOLDER_POLICY[folder]);
        if (rank(kind) < rank(FOLDER_POLICY[folder])) expect(r.warnings.join('\n')).toContain(folder);
      }
    },
  );

  it('08-Daily and 05-Agents cannot be loosened either, but can be tightened', () => {
    expect(parsePolicy(policyText({ '08-Daily': 'auto' })).policy['08-Daily']).toBe('append-only');
    expect(parsePolicy(policyText({ '05-Agents': 'auto' })).policy['05-Agents']).toBe('own-folder');
    expect(parsePolicy(policyText({ '08-Daily': 'read-only' })).policy['08-Daily']).toBe('read-only');
    expect(parsePolicy(policyText({ '05-Agents': 'approval' })).policy['05-Agents']).toBe('approval');
  });

  it('accepts CRLF, a UTF-8 BOM, comments, quotes, blank lines and a missing final newline', () => {
    const text = [
      '﻿# my rules',
      '',
      'version: 1   # always 1',
      'folders:',
      '  # tighten the knowledge base',
      '  "03-Knowledge": "approval"',
      "  02-Projects: 'read-only'",
      '  06-Inbox: gateway-only',
    ].join('\r\n');
    const r = parsePolicy(text);
    expect(r.invalid).toBeNull();
    expect(r.policy['03-Knowledge']).toBe('approval');
    expect(r.policy['02-Projects']).toBe('read-only');
    expect(r.policy['06-Inbox']).toBe('gateway-only');
  });

  it('accepts a file at exactly the line limit', () => {
    const lines = ['version: 1', 'folders:', '  03-Knowledge: approval'];
    while (lines.length < MAX_POLICY_LINES) lines.push('# padding');
    expect(parsePolicy(lines.join('\n')).invalid).toBeNull();
    lines.push('# one too many');
    expect(parsePolicy(lines.join('\n')).invalid).toBe('too-many-lines');
  });

  const hostile: Array<[string, string]> = [
    ['unknown folder', policyText({ '10-Nothing': 'approval' })],
    ['unknown kind', policyText({ '03-Knowledge': 'wide-open' })],
    ['non-string kind', policyText({ '03-Knowledge': '5' })],
    ['null kind', policyText({ '03-Knowledge': '~' })],
    ['extra top-level key', policyText({ '03-Knowledge': 'approval' }, 'extra: 1\n')],
    ['version 2', 'version: 2\nfolders:\n  03-Knowledge: approval\n'],
    ['version as text', 'version: "1"\nfolders:\n  03-Knowledge: approval\n'],
    ['no version', 'folders:\n  03-Knowledge: approval\n'],
    ['no folders', 'version: 1\n'],
    ['folders null', 'version: 1\nfolders:\n'],
    ['folders a list', 'version: 1\nfolders:\n  - 03-Knowledge\n'],
    ['case-variant folder', policyText({ '03-knowledge': 'approval' })],
    ['upper-case folder', policyText({ '03-KNOWLEDGE': 'approval' })],
    ['folder with path', policyText({ '03-Knowledge/sub': 'approval' })],
    ['anchor', 'version: 1\nfolders: &a\n  03-Knowledge: approval\n'],
    ['alias', 'version: 1\nfolders:\n  03-Knowledge: &k approval\n  02-Projects: *k\n'],
    ['merge key', 'version: 1\nbase: &b\n  03-Knowledge: approval\nfolders:\n  <<: *b\n'],
    ['merge key alone', 'version: 1\nfolders:\n  <<: approval\n'],
    ['js function tag', 'version: 1\nfolders:\n  03-Knowledge: !!js/function "function(){}"\n'],
    ['custom tag', 'version: 1\nfolders:\n  03-Knowledge: !custom approval\n'],
    ['tag on key', 'version: 1\nfolders:\n  !!str 03-Knowledge: approval\n'],
    ['str tag', 'version: 1\nfolders:\n  03-Knowledge: !!str approval\n'],
    ['explicit key', 'version: 1\nfolders:\n  ? 03-Knowledge\n  : approval\n'],
    ['flow map', 'version: 1\nfolders: {03-Knowledge: approval}\n'],
    ['flow seq', 'version: 1\nfolders: [03-Knowledge]\n'],
    ['block scalar', 'version: 1\nfolders: |\n  03-Knowledge: approval\n'],
    ['duplicate keys', 'version: 1\nfolders:\n  03-Knowledge: approval\n  03-Knowledge: read-only\n'],
    ['duplicate version', 'version: 1\nversion: 1\nfolders:\n  03-Knowledge: approval\n'],
    ['tab indentation', 'version: 1\nfolders:\n\t03-Knowledge: approval\n'],
    ['two documents', 'version: 1\nfolders:\n  03-Knowledge: approval\n---\nversion: 1\nfolders:\n  02-Projects: approval\n'],
    ['directive', '%YAML 1.2\n---\nversion: 1\nfolders:\n  03-Knowledge: approval\n'],
    ['scalar document', 'approval\n'],
    ['list document', '- a\n- b\n'],
    ['empty file', ''],
    ['only comments', '# nothing\n'],
    ['NUL byte', 'version: 1\nfolders:\n  03-Knowledge: approval\0\n'],
    ['control character', 'version: 1\nfolders:\n  03-Knowledge: approval\u0007\n'],
    ['lone surrogate', 'version: 1\n# \ud800\nfolders:\n  03-Knowledge: approval\n'],
    ['unicode line separator', 'version: 1\nfolders:\n  03-Knowledge: approval   02-Projects: approval\n'],
    ['UTF-16 BOM read as text', '￾\u0000v\u0000e\u0000r\u0000s\u0000i\u0000o\u0000n\u0000'],
    ['deeply nested flow', 'version: 1\nfolders: ' + '['.repeat(4000) + '\n'],
    ['deeply nested flow maps', 'version: 1\nfolders: ' + '{a: '.repeat(1500) + '\n'],
    ['deeply nested flow, no spaces', '['.repeat(8000)],
    ['deeply nested block', Array.from({ length: 99 }, (_, i) => ' '.repeat(i) + `k${i}:`).join('\n') + '\n'],
    ['huge number of keys', 'version: 1\nfolders:\n' + Array.from({ length: 2000 }, (_, i) => `  k${i}: approval`).join('\n') + '\n'],
    ['too many lines', 'version: 1\nfolders:\n' + '\n'.repeat(150) + '  03-Knowledge: approval\n'],
    ['8 KB plus', policyText({ '03-Knowledge': 'approval' }, '#' + 'x'.repeat(MAX_POLICY_BYTES) + '\n')],
    ['1M blank lines', '\n'.repeat(1_000_000)],
    ['1M CR lines', '\r'.repeat(1_000_000)],
    ['8 KB of anchors', 'a: ' + '&x '.repeat(2700) + '\n'],
    ['8 KB of explicit keys', '? a\n'.repeat(90)],
  ];

  it.each(hostile)('%s => code defaults, a fixed reason, no echo of the text', (_name, text) => {
    const started = Date.now();
    const r = parsePolicy(text);
    expect(Date.now() - started).toBeLessThan(500);
    expect(r.invalid).not.toBeNull();
    for (const f of VAULT_FOLDERS) expect(r.policy[f]).toBe(FOLDER_POLICY[f]);
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.warnings.join('\n').length).toBeLessThan(200);
  });

  it('never echoes file text in its warnings or reason', () => {
    const r = parsePolicy(`version: 1\nfolders:\n  ${MARKER}: approval\n`);
    expect(r.invalid).not.toBeNull();
    expect(JSON.stringify(r)).not.toContain(MARKER);
    const r2 = parsePolicy(`version: 1\nfolders:\n  03-Knowledge: ${MARKER}\n`);
    expect(JSON.stringify(r2)).not.toContain(MARKER);
    const r3 = parsePolicy(`version: 1\nfolders:\n  03-Knowledge: !${MARKER} approval\n`);
    expect(JSON.stringify(r3)).not.toContain(MARKER);
  });

  it('the worst inputs under the size gate stay fast (all of them together under one second)', () => {
    const started = Date.now();
    for (const [, text] of hostile) parsePolicy(text);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('is not fooled by a comment marker inside a quoted value hiding flow syntax', () => {
    const r = parsePolicy('version: 1\nfolders:\n  03-Knowledge: "a # b"' + '['.repeat(3000) + '\n');
    expect(r.invalid).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// createPolicyProvider: files, caching, audit
// ---------------------------------------------------------------------------------------------
function provider(opts: { intervalMs?: number } = {}): ReturnType<typeof createPolicyProvider> {
  return createPolicyProvider(vault, { audit: createAuditLog(state), ...opts });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createPolicyProvider', () => {
  it('a missing file gives the code defaults and is not an error (nothing audited)', async () => {
    const p = provider();
    const m = await p.current();
    for (const f of VAULT_FOLDERS) expect(m[f]).toBe(FOLDER_POLICY[f]);
    expect(policyEntries()).toEqual([]);
    expect(auditText()).toBe('');
  });

  it('reads 00-System/policy.yaml and applies it; 200 calls re-check at most once and never re-parse', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider();
    const started = performance.now();
    for (let i = 0; i < 200; i++) expect((await p.current())['03-Knowledge']).toBe('approval');
    const perCall = (performance.now() - started) / 200;
    expect(perCall).toBeLessThan(5);
    expect(p.stats().parses).toBe(1);
    expect(p.stats().checks).toBe(1);
  });

  it('parallel first calls share one check', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider();
    const all = await Promise.all(Array.from({ length: 50 }, () => p.current()));
    expect(all.every((m) => m['03-Knowledge'] === 'approval')).toBe(true);
    expect(p.stats().checks).toBe(1);
    expect(p.stats().parses).toBe(1);
  });

  it('within the interval a replaced file is not noticed; after it, it is, and an unchanged file is not re-parsed', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider({ intervalMs: 300 });
    expect((await p.current())['03-Knowledge']).toBe('approval');
    write(POLICY_REL, policyText({ '03-Knowledge': 'read-only' }));
    expect((await p.current())['03-Knowledge']).toBe('approval');
    await sleep(350);
    expect((await p.current())['03-Knowledge']).toBe('read-only');
    expect(p.stats().parses).toBe(2);
    await sleep(350);
    expect((await p.current())['03-Knowledge']).toBe('read-only');
    expect(p.stats().checks).toBe(3);
    expect(p.stats().parses).toBe(2);
  });

  it('with the default interval a replaced file is picked up within about a second', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider();
    expect((await p.current())['03-Knowledge']).toBe('approval');
    write(POLICY_REL, policyText({ '03-Knowledge': 'read-only', '02-Projects': 'approval' }));
    await sleep(1100);
    const m = await p.current();
    expect(m['03-Knowledge']).toBe('read-only');
    expect(m['02-Projects']).toBe('approval');
  });

  it('a same-size rewrite is noticed too (the check uses mtime as well as size)', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'read-only' }));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('read-only');
    await sleep(30);
    // Same length, different folder: only the mtime (and ctime) tell the two files apart.
    const swapped = policyText({ '07-Decisions': 'read-only' });
    expect(swapped.length).toBe(policyText({ '03-Knowledge': 'read-only' }).length);
    write(POLICY_REL, swapped);
    const m = await p.current();
    expect(m['07-Decisions']).toBe('read-only');
    expect(m['03-Knowledge']).toBe('auto');
  });

  it('a file deleted while running returns to the defaults without an audit entry', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('approval');
    fs.rmSync(path.join(vault, '00-System', 'policy.yaml'));
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toEqual([]);
  });

  it('an invalid file gives the defaults and exactly one policy-invalid audit entry, however many calls', async () => {
    write(POLICY_REL, `version: 1\nfolders:\n  ${MARKER}: approval\n`);
    const p = provider({ intervalMs: 0 });
    for (let i = 0; i < 30; i++) expect((await p.current())['03-Knowledge']).toBe('auto');
    const entries = policyEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.result).not.toBe('ok');
    expect(auditText()).not.toContain(MARKER);
    expect(p.stats().parses).toBe(1);
  });

  it('a different invalid file is a distinct failure and is audited again; a fixed file is not audited', async () => {
    write(POLICY_REL, 'garbage: [');
    const p = provider({ intervalMs: 0 });
    await p.current();
    expect(policyEntries()).toHaveLength(1);
    await sleep(20);
    write(POLICY_REL, 'version: 3\nfolders:\n  03-Knowledge: approval\n');
    await p.current();
    expect(policyEntries()).toHaveLength(2);
    await sleep(20);
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    expect((await p.current())['03-Knowledge']).toBe('approval');
    expect(policyEntries()).toHaveLength(2);
    await sleep(20);
    write(POLICY_REL, 'broken: [again');
    expect((await p.current())['03-Knowledge']).toBe('approval'); // the last good file stays in force
    expect(policyEntries()).toHaveLength(3);
  });

  it('a valid file that gets broken keeps the last good rules (an invalid edit never loosens), audited once', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval', '02-Projects': 'read-only' }));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('approval');
    await sleep(20);
    write(POLICY_REL, 'version: 1\nfolders: {');
    for (let i = 0; i < 3; i++) {
      const m = await p.current();
      expect(m['03-Knowledge']).toBe('approval');
      expect(m['02-Projects']).toBe('read-only');
    }
    expect(policyEntries()).toHaveLength(1);
    expect(p.warnings().join(' ')).toContain('previous');
    expect(p.warnings().join(' ')).not.toContain('{');
  });

  it('a typo in one line, a half-saved line, an oversized file and a UTF-16 file all keep the last good rules', async () => {
    const good = policyText({ '03-Knowledge': 'approval', '02-Projects': 'read-only' });
    const edits: Array<[string, string | Buffer]> = [
      ['unknown folder', good + '  05-agents: approval\n'],
      ['half-saved value', policyText({ '03-Knowledge': 'appr', '02-Projects': 'read-only' })],
      ['oversized', good + '# ' + 'x'.repeat(MAX_POLICY_BYTES) + '\n'],
      ['too many lines', good + '#\n'.repeat(MAX_POLICY_LINES)],
      ['utf-16', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(good, 'utf16le')])],
    ];
    write(POLICY_REL, good);
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('approval');
    for (const [name, content] of edits) {
      await sleep(20);
      fs.writeFileSync(path.join(vault, POLICY_REL), content);
      const m = await p.current();
      expect(m['03-Knowledge'], name).toBe('approval');
      expect(m['02-Projects'], name).toBe('read-only');
    }
  });

  it('after an invalid edit a fixed file applies again, and a deleted file returns to the defaults (then an invalid one stays on the defaults)', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('approval');
    await sleep(20);
    write(POLICY_REL, 'broken: [');
    expect((await p.current())['03-Knowledge']).toBe('approval');
    await sleep(20);
    write(POLICY_REL, policyText({ '03-Knowledge': 'read-only' }));
    expect((await p.current())['03-Knowledge']).toBe('read-only');
    fs.rmSync(path.join(vault, '00-System', 'policy.yaml'));
    expect((await p.current())['03-Knowledge']).toBe('auto');
    await sleep(20);
    write(POLICY_REL, 'broken: [');
    expect((await p.current())['03-Knowledge']).toBe('auto'); // nothing good to keep any more
  });

  it('a read error that is not "missing" keeps the last good rules (EBUSY while an editor holds the file)', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('approval');
    await sleep(20);
    write(POLICY_REL, policyText({ '03-Knowledge': 'read-only' }));
    vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    expect((await p.current())['03-Knowledge']).toBe('approval');
    vi.restoreAllMocks();
    expect((await p.current())['03-Knowledge']).toBe('read-only');
  });

  it('at startup a read error that is not "missing" is retried on the next call, not cached for the interval', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = provider(); // default interval of 1 s
    vi.spyOn(fs.promises, 'open').mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'EBUSY' }));
    const first = await p.current();
    expect(first['03-Knowledge']).toBe('auto'); // nothing known yet: the defaults, for this call only
    expect((await p.current())['03-Knowledge']).toBe('approval');
    expect(p.stats().checks).toBe(2);
    expect((await p.current())['03-Knowledge']).toBe('approval');
    expect(p.stats().checks).toBe(2); // now the interval applies again
  });

  it('an invalid file at startup (nothing good to keep) gives the defaults', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }) + '  05-agents: approval\n');
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
  });

  it('a UTF-16 file (with BOM) is invalid: defaults and one audit entry', async () => {
    const text = policyText({ '03-Knowledge': 'approval' });
    fs.mkdirSync(path.join(vault, '00-System'), { recursive: true });
    fs.writeFileSync(path.join(vault, POLICY_REL), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
  });

  it('a UTF-16 BE file and binary garbage are invalid too', async () => {
    fs.mkdirSync(path.join(vault, '00-System'), { recursive: true });
    fs.writeFileSync(path.join(vault, POLICY_REL), Buffer.from([0xfe, 0xff, 0, 118, 0, 101]));
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
    await sleep(20);
    fs.writeFileSync(path.join(vault, POLICY_REL), Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 37 + 11) % 256)));
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(2);
  });

  it('a UTF-8 file with a BOM and CRLF works', async () => {
    fs.mkdirSync(path.join(vault, '00-System'), { recursive: true });
    fs.writeFileSync(path.join(vault, POLICY_REL), '﻿' + policyText({ '03-Knowledge': 'approval' }).replace(/\n/g, '\r\n'));
    const p = provider();
    expect((await p.current())['03-Knowledge']).toBe('approval');
    expect(policyEntries()).toEqual([]);
  });

  it('an oversized file (8 KB + 1, and 1M blank lines) is refused without reading it all: defaults and one audit entry', async () => {
    fs.mkdirSync(path.join(vault, '00-System'), { recursive: true });
    const big = policyText({ '03-Knowledge': 'approval' }, '#' + 'y'.repeat(MAX_POLICY_BYTES) + '\n');
    fs.writeFileSync(path.join(vault, POLICY_REL), big);
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
    await sleep(20);
    fs.writeFileSync(path.join(vault, POLICY_REL), '\n'.repeat(1_000_000));
    const started = Date.now();
    expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(Date.now() - started).toBeLessThan(500);
    expect(policyEntries()).toHaveLength(2);
  });

  it('a file of exactly 8 KB that is valid works', async () => {
    const base = policyText({ '03-Knowledge': 'approval' });
    const pad = '#'.repeat(MAX_POLICY_BYTES - Buffer.byteLength(base) - 1) + '\n';
    const text = base + pad;
    expect(Buffer.byteLength(text)).toBe(MAX_POLICY_BYTES);
    write(POLICY_REL, text);
    const p = provider();
    expect((await p.current())['03-Knowledge']).toBe('approval');
  });

  it('policy.yaml as a directory gives the defaults and one audit entry', async () => {
    fs.mkdirSync(path.join(vault, '00-System', 'policy.yaml'), { recursive: true });
    write('00-System/policy.yaml/inner.yaml', policyText({ '03-Knowledge': 'approval' }));
    const p = provider({ intervalMs: 0 });
    for (let i = 0; i < 3; i++) expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
  });

  it('a 00-System junction pointing outside the vault is ignored: defaults and one audit entry', async () => {
    const outside = path.join(tmp, 'outside-system');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'policy.yaml'), policyText({ '03-Knowledge': 'approval' }));
    fs.symlinkSync(outside, path.join(vault, '00-System'), linkType);
    const p = provider({ intervalMs: 0 });
    for (let i = 0; i < 3; i++) expect((await p.current())['03-Knowledge']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
  });

  it('a 00-System junction pointing at another folder INSIDE the vault is ignored too', async () => {
    write('03-Knowledge/policy.yaml', policyText({ '02-Projects': 'read-only' }));
    fs.symlinkSync(path.join(vault, '03-Knowledge'), path.join(vault, '00-System'), linkType);
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['02-Projects']).toBe('auto');
    expect(policyEntries()).toHaveLength(1);
  });

  it('a symlinked policy.yaml (outside or inside the vault) is ignored', async () => {
    const outside = path.join(tmp, 'elsewhere.yaml');
    fs.writeFileSync(outside, policyText({ '03-Knowledge': 'approval' }));
    write('02-Projects/real.yaml', policyText({ '02-Projects': 'read-only' }));
    fs.mkdirSync(path.join(vault, '00-System'), { recursive: true });
    for (const target of [outside, path.join(vault, '02-Projects', 'real.yaml')]) {
      const link = path.join(vault, POLICY_REL);
      fs.rmSync(link, { force: true });
      try {
        fs.symlinkSync(target, link, 'file');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EPERM') return; // no symlink right on this machine
        throw err;
      }
      const p = provider({ intervalMs: 0 });
      const m = await p.current();
      expect(m['03-Knowledge']).toBe('auto');
      expect(m['02-Projects']).toBe('auto');
    }
  });

  it('a dangling junction as 00-System is ignored', async () => {
    const gone = path.join(tmp, 'gone');
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, path.join(vault, '00-System'), linkType);
    fs.rmdirSync(gone);
    const p = provider({ intervalMs: 0 });
    expect((await p.current())['03-Knowledge']).toBe('auto');
  });

  it('a hostile file does not make the provider throw or stall, and warnings never carry file text', async () => {
    write(POLICY_REL, `version: 1\nfolders:\n  ${MARKER}: approval\n`);
    const p = provider({ intervalMs: 0 });
    await p.current();
    expect(JSON.stringify(p.warnings())).not.toContain(MARKER);
  });

  it('exposes warnings for ignored loosening attempts (and does not audit them as invalid)', async () => {
    write(POLICY_REL, policyText({ '01-Identity': 'auto', '03-Knowledge': 'approval' }));
    const p = provider();
    const m = await p.current();
    expect(m['01-Identity']).toBe('approval');
    expect(m['03-Knowledge']).toBe('approval');
    expect(p.warnings().join(' ')).toContain('01-Identity');
    expect(policyEntries()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// The service uses the effective policy everywhere
// ---------------------------------------------------------------------------------------------
describe('MemoryService with a policy file', () => {
  const AGENT = 'chatgpt';

  function seedKnowledge(): void {
    write('03-Knowledge/alpha.md', managed({ id: ID.crlf, title: 'Alpha', body: 'alpha body text' }));
    write('03-Knowledge/beta.md', managed({ id: 'mem-44444444-4444-4444-8444-444444444444', title: 'Beta', body: 'beta body text' }));
  }

  it('tightening 03-Knowledge to approval refuses agent create there, keeps everything else as before, owner unaffected', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const s = await open({ policyCheckMs: 0 });
    const denied = await caught(s.create({ actor: AGENT, title: 'Fact', type: 'knowledge', body: 'x' }));
    expect(denied.code).toBe('POLICY_DENIED');
    expect(denied.message).toContain('requires approval');
    expect((await caught(s.create({ actor: AGENT, title: 'Fact', type: 'knowledge', body: 'x', folder: '03-knowledge/sub' }))).code).toBe(
      'POLICY_DENIED',
    );
    // Unchanged elsewhere.
    created(await s.create({ actor: AGENT, title: 'Proj', type: 'project', body: 'project text' }));
    created(await s.capture({ actor: AGENT, text: 'captured thought' }));
    expect((await s.dailyLog({ actor: AGENT, entry: 'hello' })).created).toBe(true);
    // Owner and gateway are not restricted by the folder table.
    created(await s.create({ actor: 'owner', title: 'Owner fact', type: 'knowledge', body: 'owner text' }));
    created(await s.create({ actor: 'gateway', title: 'Gateway fact', type: 'knowledge', body: 'gateway text' }));
    expect(auditEntries().filter((e) => e.operation === 'memory_create' && e.result === 'denied' && e.detail === 'policy-denied')).toHaveLength(2);
  });

  it('agent update and link in a tightened folder are refused, and the owner can still do both', async () => {
    seedKnowledge();
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const s = await open({ policyCheckMs: 0 });
    const a = await s.read({ actor: AGENT, ref: '03-Knowledge/alpha.md' });
    const before = snapshot();
    expect((await caught(s.update({ actor: AGENT, ref: '03-Knowledge/alpha.md', baseHash: a.note.hash, set: { title: 'New' } }))).code).toBe(
      'POLICY_DENIED',
    );
    expect(
      (await caught(s.link({ actor: AGENT, from: '03-Knowledge/alpha.md', to: '03-Knowledge/beta.md', relation: 'related' }))).code,
    ).toBe('POLICY_DENIED');
    expect(snapshot()).toEqual(before);
    await s.update({ actor: 'owner', ref: '03-Knowledge/alpha.md', baseHash: a.note.hash, set: { title: 'New' } });
    await s.link({ actor: 'owner', from: '03-Knowledge/alpha.md', to: '03-Knowledge/beta.md', relation: 'related' });
  });

  it('without the file, or with an invalid one, the code defaults apply (and an invalid file is audited once across many operations)', async () => {
    write(POLICY_REL, `version: 1\nfolders:\n  ${MARKER}: approval\n`);
    const s = await open({ policyCheckMs: 0 });
    for (let i = 0; i < 5; i++) created(await s.create({ actor: AGENT, title: `Fact ${i}`, type: 'knowledge', body: `text ${i}` }));
    created(await s.create({ actor: 'owner', title: 'Owner', type: 'knowledge', body: 'owner text' }));
    expect(policyEntries()).toHaveLength(1);
    expect(auditText()).not.toContain(MARKER);
  });

  it('a case-variant folder key (03-knowledge) is invalid: defaults and one audit entry', async () => {
    write(POLICY_REL, policyText({ '03-knowledge': 'approval' }));
    const s = await open({ policyCheckMs: 0 });
    created(await s.create({ actor: AGENT, title: 'Still fine', type: 'knowledge', body: 'text' }));
    expect(policyEntries()).toHaveLength(1);
  });

  it('every attempt to loosen a protected folder is ignored: agents stay refused there', async () => {
    write(POLICY_REL, policyText({
      '00-System': 'auto',
      '01-Identity': 'auto',
      '04-Memory': 'own-folder',
      '07-Decisions': 'append-only',
      '09-Archive': 'auto',
      '99-Meta': 'auto',
      '08-Daily': 'auto',
      '05-Agents': 'auto',
    }));
    const s = await open({ policyCheckMs: 0 });
    for (const folder of ['00-System', '01-Identity', '04-Memory', '07-Decisions', '09-Archive', '99-Meta']) {
      const err = await caught(s.create({ actor: AGENT, title: 'Sneaky', type: 'knowledge', body: 'x', folder }));
      expect(err.code).toBe('POLICY_DENIED');
    }
    expect((await caught(s.create({ actor: AGENT, title: 'Sneaky', type: 'knowledge', body: 'x', folder: '05-Agents/gemini' }))).code).toBe(
      'POLICY_DENIED',
    );
    expect((await caught(s.create({ actor: AGENT, title: 'Sneaky', type: 'knowledge', body: 'x', folder: '08-Daily' }))).code).toBe('POLICY_DENIED');
    expect(policyEntries()).toEqual([]);
  });

  it('tightening 08-Daily to read-only stops the agents dailyLog (owner can still log)', async () => {
    write(POLICY_REL, policyText({ '08-Daily': 'read-only' }));
    const s = await open({ policyCheckMs: 0 });
    const err = await caught(s.dailyLog({ actor: AGENT, entry: 'hello' }));
    expect(err.code).toBe('POLICY_DENIED');
    expect(auditEntries().some((e) => e.operation === 'memory_daily_log' && e.result === 'denied')).toBe(true);
    expect((await s.dailyLog({ actor: 'owner', entry: 'owner hello' })).created).toBe(true);
  });

  it('tightening 05-Agents to approval stops an agent writing its own folder', async () => {
    write(POLICY_REL, policyText({ '05-Agents': 'approval' }));
    const s = await open({ policyCheckMs: 0 });
    expect((await caught(s.create({ actor: AGENT, title: 'Mine', type: 'agent', body: 'x' }))).code).toBe('POLICY_DENIED');
  });

  it('an agent cannot create, update, link or dailyLog its way into 00-System (and so cannot edit policy.yaml)', async () => {
    const policy = policyText({ '03-Knowledge': 'approval' });
    write(POLICY_REL, policy);
    write('00-System/rules.md', managed({ id: 'mem-55555555-5555-4555-8555-555555555555', title: 'Rules', body: 'house rules text' }));
    seedKnowledge();
    const s = await open({ policyCheckMs: 0 });
    const before = snapshot();

    for (const folder of ['00-System', '00-system', '00-SYSTEM', '00-System/sub', '03-Knowledge/../00-System']) {
      const err = await caught(s.create({ actor: AGENT, title: 'policy', type: 'project', body: 'x', folder }));
      expect(['POLICY_DENIED', 'INVALID_INPUT']).toContain(err.code);
    }
    const rules = await s.read({ actor: AGENT, ref: '00-System/rules.md' });
    expect((await caught(s.update({ actor: AGENT, ref: '00-System/rules.md', baseHash: rules.note.hash, body: 'changed' }))).code).toBe(
      'POLICY_DENIED',
    );
    expect(
      (await caught(s.link({ actor: AGENT, from: '00-System/rules.md', to: '03-Knowledge/alpha.md', relation: 'related' }))).code,
    ).toBe('POLICY_DENIED');
    // policy.yaml is not a note: by path it does not exist for an agent, so it cannot be updated either.
    expect(['NOT_FOUND', 'INVALID_INPUT']).toContain(
      (await caught(s.update({ actor: AGENT, ref: POLICY_REL, baseHash: 'a'.repeat(64), body: 'version: 1' }))).code,
    );
    expect(['NOT_FOUND', 'INVALID_INPUT']).toContain((await caught(s.read({ actor: AGENT, ref: POLICY_REL }))).code);
    expect(['NOT_FOUND', 'INVALID_INPUT']).toContain(
      (await caught(s.link({ actor: AGENT, from: POLICY_REL, to: '03-Knowledge/alpha.md', relation: 'related' }))).code,
    );

    // dailyLog only ever writes 08-Daily; a junction 08-Daily -> 00-System must not redirect it.
    fs.rmSync(path.join(vault, '08-Daily'), { recursive: true, force: true });
    fs.symlinkSync(path.join(vault, '00-System'), path.join(vault, '08-Daily'), linkType);
    expect((await caught(s.dailyLog({ actor: AGENT, entry: 'redirect me' }))).code).toBe('POLICY_DENIED');

    expect(read(POLICY_REL)).toBe(policy);
    expect(read('00-System/rules.md')).toBe(before['00-System/rules.md'] === undefined ? '' : Buffer.from(before['00-System/rules.md'], 'base64').toString('utf8'));
    expect(fs.readdirSync(path.join(vault, '00-System')).sort()).toEqual(['policy.yaml', 'rules.md']);
  });

  it('a policy file replaced while the service runs is picked up within about a second; a deleted one returns to the defaults', async () => {
    const s = await open();
    created(await s.create({ actor: AGENT, title: 'Before', type: 'knowledge', body: 'before text' }));
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    await sleep(1100);
    expect((await caught(s.create({ actor: AGENT, title: 'After', type: 'knowledge', body: 'after text' }))).code).toBe('POLICY_DENIED');
    write(POLICY_REL, policyText({ '03-Knowledge': 'auto', '02-Projects': 'approval' }));
    await sleep(1100);
    created(await s.create({ actor: AGENT, title: 'Again', type: 'knowledge', body: 'again text' }));
    expect((await caught(s.create({ actor: AGENT, title: 'Proj', type: 'project', body: 'proj text' }))).code).toBe('POLICY_DENIED');
    fs.rmSync(path.join(vault, '00-System', 'policy.yaml'));
    await sleep(1100);
    created(await s.create({ actor: AGENT, title: 'Proj', type: 'project', body: 'proj text two' }));
    expect(policyEntries()).toEqual([]);
  }, 20_000);

  it('the policy check adds less than 5 ms per operation over 200 operations (no re-parse without a change)', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'approval' }));
    const p = createPolicyProvider(vault, { audit: createAuditLog(state) });
    const started = performance.now();
    for (let i = 0; i < 200; i++) await p.current();
    expect((performance.now() - started) / 200).toBeLessThan(5);
    expect(p.stats().parses).toBe(1);
    // And through the service: 200 refused creates (policy applied each time) stay fast.
    const s = await open();
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) expect((await caught(s.create({ actor: AGENT, title: `T${i}`, type: 'knowledge', body: 'x' }))).code).toBe('POLICY_DENIED');
    expect((performance.now() - t0) / 200).toBeLessThan(50);
  }, 30_000);

  it('the agents list is not special: every agent id gets the same tightened rule', async () => {
    write(POLICY_REL, policyText({ '03-Knowledge': 'read-only' }));
    const s = await open({ policyCheckMs: 0 });
    for (const a of AGENT_IDS) {
      const err = await caught(s.create({ actor: a, title: 'X', type: 'knowledge', body: 'x' }));
      expect(err.code).toBe('POLICY_DENIED');
      expect(err.message).toContain('read-only');
    }
  });
});

describe('the built-in tables', () => {
  it('FOLDER_POLICY is at least as strict as HARD_FLOOR for every folder (the floor only matters if FOLDER_POLICY drifts)', () => {
    for (const f of VAULT_FOLDERS) {
      expect(rank(FOLDER_POLICY[f]), `${f}: ${FOLDER_POLICY[f]} vs floor ${HARD_FLOOR[f]}`).toBeGreaterThanOrEqual(rank(HARD_FLOOR[f]));
    }
  });
});
