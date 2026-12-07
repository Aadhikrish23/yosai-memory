/**
 * Regex denial of service: text that a caller controls (note bodies up to 200 000 characters) must never take
 * quadratic time. Every case here used to freeze the gateway for seconds (`[ ]+\n` in cleanText, `(?:\r?\n)+$` in
 * addLinkLine). Bounds are generous (2 s for work that takes milliseconds) so a slow machine does not flake.
 */
import { describe, expect, it } from 'vitest';
import { addLinkLine } from '../src/ops/update-ops.js';
import { cleanLine, cleanText } from '../src/security/clean-text.js';
import { trimEndChars } from '../src/security/trim.js';
import { caught, managed, open, useServiceFixture, write } from './helpers/service-fixture.js';

useServiceFixture();

const N = 200_000;
const LIMIT_MS = 2_000;
const SLOW_TEST_MS = 60_000;

/** The bodies that are quadratic for a backtracking trailing-whitespace regex. */
function hostile(N: number): Record<string, string> {
  return {
    spaces: `head${' '.repeat(N)}tail`,
    tabs: `head${'\t'.repeat(N)}tail`,
    newlines: `head${'\n'.repeat(N)}tail`,
    crlf: `head${'\r\n'.repeat(N / 2)}tail`,
    'spaces then CRLF runs': `head${' '.repeat(N / 2)}${'\r\n'.repeat(N / 4)}x`,
    'space-newline pairs': `head${' \n'.repeat(N / 2)}x`,
  };
}
const HOSTILE = hostile(N);
/** Bodies that still fit the 200 000 character limit, for the operations. */
const HOSTILE_FITTING = hostile(190_000);

async function within(label: string, fn: () => unknown): Promise<void> {
  const t0 = performance.now();
  await fn();
  const ms = performance.now() - t0;
  expect(ms, `${label} took ${ms.toFixed(0)} ms`).toBeLessThan(LIMIT_MS);
}

describe('pure helpers are linear', () => {
  for (const [name, body] of Object.entries(HOSTILE)) {
    it(`cleanText, cleanLine and addLinkLine: ${name}`, { timeout: SLOW_TEST_MS }, async () => {
      await within('cleanText', () => cleanText(body));
      await within('cleanLine', () => cleanLine(body, 200));
      await within('addLinkLine lf', () => addLinkLine(body, '- related: [[x]]', '\n'));
      await within('addLinkLine crlf', () => addLinkLine(body, '- related: [[x]]', '\r\n'));
      await within('trimEndChars', () => trimEndChars(body, '. \n'));
    });
  }
  it('trailing newlines at the very end of a long body', { timeout: SLOW_TEST_MS }, async () => {
    const body = `head\n${'\n'.repeat(N)}`;
    await within('addLinkLine', () => addLinkLine(body, '- related: [[x]]', '\n'));
  });
});

describe('equivalence with the former regex implementations', () => {
  // The same class as clean-text.ts, written with escapes.
  const CONTROLS = new RegExp('[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u180e\u200b\u200e-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]', 'gu');
  const oldCleanText = (s: string): string =>
    s
      .replace(/\r\n?/g, '\n')
      .replace(/\t/g, ' ')
      .replace(CONTROLS, '')
      .replace(/[ ]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  // A small deterministic generator: the same corpus on every run.
  function corpus(count: number, alphabet: string[], maxLen: number): string[] {
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const len = next() % (maxLen + 1);
      let s = '';
      for (let j = 0; j < len; j++) s += alphabet[next() % alphabet.length]!;
      out.push(s);
    }
    return out;
  }

  it('cleanText gives the old output on random and ordinary text', () => {
    const alphabet = [' ', ' ', '\t', '\r', '\n', '\n', '\r\n', 'a', 'b', '​', '\u0001', ' ', ' ', '#', '-'];
    const samples = [
      ...corpus(4000, alphabet, 30),
      '',
      '   ',
      '\n\n\n\n',
      'one  \ntwo   \n\n\n\nthree \t \n  four  ',
      '# Title\r\n\r\nBody line   \r\nnext\r\n\r\n\r\n\r\nend\r\n',
      'trailing spaces at the end   ',
      'a ​\n b',
    ];
    for (const s of samples) expect(cleanText(s), JSON.stringify(s)).toBe(oldCleanText(s));
  });

  it('addLinkLine gives the old output when there is no Links section', () => {
    const oldBase = (body: string): string => body.replace(/(?:\r?\n)+$/, '');
    const alphabet = ['\n', '\r', '\r\n', 'a', ' ', 'b'];
    for (const s of [...corpus(3000, alphabet, 20), '', '\n', '\r\n\r\n', 'x\r', 'x\r\r\n', 'x\n\r\n']) {
      for (const eol of ['\n', '\r\n'] as const) {
        const out = addLinkLine(s, '- related: [[t]]', eol);
        // Without a Links section the result is the old base plus the new section; with one it is a different path.
        if (!/(^|\n|\r)## Links/.test(s)) {
          const base = oldBase(s);
          expect(out, JSON.stringify([s, eol])).toBe(`${base === '' ? '' : base + eol + eol}## Links${eol}${eol}- related: [[t]]${eol}`);
        }
      }
    }
  });

  it('trimEndChars matches the old trailing-class regexes', () => {
    const alphabet = ['.', ' ', 'a', '/', '\n'];
    for (const s of corpus(2000, alphabet, 12)) {
      expect(trimEndChars(s, '. '), JSON.stringify(s)).toBe(s.replace(/[. ]+$/, ''));
      expect(trimEndChars(s, ' '), JSON.stringify(s)).toBe(s.replace(/ +$/, ''));
      expect(trimEndChars(s, '/'), JSON.stringify(s)).toBe(s.replace(/\/+$/, ''));
    }
  });
});

describe('operations stay fast on hostile bodies', () => {
  const AGENT = 'claude-code' as const;

  for (const [name, body] of Object.entries(HOSTILE_FITTING)) {
    it(`create, capture, update, link, context, search, read and reindex: ${name}`, { timeout: SLOW_TEST_MS }, async () => {
      const svc = await open();
      const hostileId = 'mem-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      // A note that is already in the vault with the hostile body (written by hand, as Obsidian would).
      write('03-Knowledge/hostile.md', managed({ id: hostileId, title: 'Hostile whitespace', body: `${body} hostileword` }));
      await within('reindex', () => svc.reindex({ actor: 'owner' }));
      await within('search', () => svc.search({ actor: AGENT, query: 'hostileword' }));
      await within('context', () => svc.context({ actor: AGENT, topic: 'hostile', budget: 20_000 }));
      await within('context owner', () => svc.context({ actor: 'owner', topic: 'hostile', budget: 20_000 }));
      await within('read', () => svc.read({ actor: AGENT, ref: hostileId }));

      await within('create', async () => {
        await svc.create({ actor: AGENT, title: 'Created hostile', type: 'knowledge', body });
      });
      await within('capture', async () => {
        await svc.capture({ actor: AGENT, text: `Captured hostile\n${body}` });
      });

      const read = await svc.read({ actor: 'owner', ref: hostileId });
      await within('link', async () => {
        await svc.link({ actor: 'owner', from: hostileId, to: '03-Knowledge/private.md', relation: 'related' });
      });
      const again = await svc.read({ actor: 'owner', ref: hostileId });
      expect(again.note.hash).not.toBe(read.note.hash);
      await within('update body', async () => {
        await svc.update({ actor: 'owner', ref: hostileId, baseHash: again.note.hash, body });
      });
    });
  }

  it('a daily entry is capped at 2 000 characters, so it cannot be hostile', async () => {
    const svc = await open();
    const err = await caught(svc.dailyLog({ actor: AGENT, entry: ' '.repeat(2_001) + 'x' }));
    expect(err.code).toBe('INVALID_INPUT');
    await within('dailyLog', () => svc.dailyLog({ actor: AGENT, entry: `a${' '.repeat(1_990)}\nb` }));
  });

});
