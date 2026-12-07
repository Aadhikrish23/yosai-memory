import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { parseNote, renderNewNote, rewriteNote } from '../src/note/frontmatter.js';
import { StorageError } from '../src/storage/errors.js';
import { MetadataError } from '../src/schema/note.js';

const ID = 'mem-0123abcd-0123-4abc-8abc-0123456789ab';

function metaLines(overrides: Record<string, string> = {}): string[] {
  const base: Record<string, string> = {
    id: ID,
    type: 'knowledge',
    title: 'A title',
    status: 'draft',
    tier: 'auto',
    created: '2026-12-05T10:20:30Z',
    updated: '2026-12-05T10:20:30Z',
    created_by: 'owner',
    updated_by: 'owner',
    source: 'test',
    ...overrides,
  };
  return Object.entries(base).map(([k, v]) => `${k}: ${v}`);
}

function note(eol: string, opts: { bom?: boolean; body?: string; yamlLines?: string[] } = {}): string {
  const lines = opts.yamlLines ?? metaLines();
  return (opts.bom ? '﻿' : '') + ['---', ...lines, '---'].join(eol) + eol + (opts.body ?? 'Body\n');
}

describe('parseNote', () => {
  it('parseNote reads meta and returns the body byte for byte', () => {
    const body = 'First line\n---\nafter a fence-looking line\n\n  indented  \nno trailing newline';
    const parsed = parseNote(note('\n', { body }));
    expect(parsed.meta.id).toBe(ID);
    expect(parsed.meta.title).toBe('A title');
    expect(parsed.body).toBe(body);
    expect(parsed.eol).toBe('\n');
    expect(parsed.bom).toBe(false);
  });

  it('parseNote detects CRLF and a BOM', () => {
    const body = 'line one\r\nline two\r\n';
    const parsed = parseNote(note('\r\n', { bom: true, body }));
    expect(parsed.eol).toBe('\r\n');
    expect(parsed.bom).toBe(true);
    expect(parsed.body).toBe(body);
    expect(parsed.meta.id).toBe(ID);
  });

  it('parseNote throws INVALID_NOTE for no fence and for an unterminated fence', () => {
    for (const raw of ['Just text\n', '', '---', `---\n${metaLines().join('\n')}\n`, `---\n${metaLines().join('\n')}\n--- \nbody`]) {
      let caught: unknown;
      try {
        parseNote(raw);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StorageError);
      expect((caught as StorageError).code).toBe('INVALID_NOTE');
    }
  });

  it('parseNote lets MetadataError through for a bad id', () => {
    const raw = note('\n', { yamlLines: metaLines({ id: 'not-an-id' }) });
    expect(() => parseNote(raw)).toThrow(MetadataError);
  });
});

describe('renderNewNote', () => {
  it('renderNewNote output parses back to the same meta and ends front matter with a fence line', () => {
    const meta = {
      source: 'test',
      title: 'Colon: in title',
      id: ID,
      extra: ['a', 'b'],
      type: 'knowledge',
      status: 'draft',
      tier: 'auto',
      created: '2026-12-05T10:20:30Z',
      updated: '2026-12-05T10:20:30Z',
      created_by: 'owner',
      updated_by: 'owner',
      sensitivity: undefined,
    };
    const body = '# Heading\n\ntext';
    const out = renderNewNote(meta, body);
    expect(out.startsWith('---\n')).toBe(true);
    expect(out.endsWith(`\n---\n${body}`)).toBe(true);
    const keys = Object.keys(parseYaml(out.split('\n---\n')[0]!.slice(4)) as object);
    expect(keys).toEqual([
      'id', 'type', 'title', 'status', 'tier', 'created', 'updated', 'created_by', 'updated_by', 'source', 'extra',
    ]);
    const parsed = parseNote(out);
    expect(parsed.body).toBe(body);
    expect(parsed.meta.title).toBe('Colon: in title');
    expect((parsed.meta as Record<string, unknown>)['extra']).toEqual(['a', 'b']);
    expect(parsed.meta.id).toBe(ID);
  });

  it('renderNewNote uses CRLF for every emitted line when asked', () => {
    const out = renderNewNote(
      { id: ID, type: 'knowledge', title: 'T', status: 'draft', tier: 'auto', created: '2026-12-05T10:20:30Z', updated: '2026-12-05T10:20:30Z', created_by: 'owner', updated_by: 'owner', source: 'test' },
      'body',
      { eol: '\r\n' },
    );
    expect(out.replace(/\r\n/g, '')).not.toContain('\n');
    expect(parseNote(out).eol).toBe('\r\n');
  });
});

function handWritten(eol: '\n' | '\r\n', opts: { bom?: boolean; body?: string } = {}): string {
  const yamlLines = [
    '# managed by hand',
    `id: ${ID}`,
    'type: knowledge',
    'title: T',
    'status: draft  # keep me',
    'tier: auto',
    'created: 2026-12-05T10:20:30Z',
    'updated: 2026-12-05T10:20:30Z',
    'created_by: owner',
    'updated_by: owner',
    'source: test',
    'tags: [a, b]',
    'g: [1,  2,   3]',
    'hex: 0x1F',
    'i:    spaced',
    'k: v   ',
    'c: v  # t',
    'q: "multi',
    '  line \\u00e9\\t"',
    'f: >-',
    '  folded',
    '  text',
    '',
    'l:',
    '- a',
    '- b',
    '# a comment between keys',
    'unknown: {a: 1,   b: 2}',
  ];
  return (opts.bom ? '﻿' : '') + ['---', ...yamlLines, '---'].join(eol) + eol + (opts.body ?? 'Body\n---\nmore\n');
}

const EOLS = ['\n', '\r\n'] as const;

describe('rewriteNote byte exactness', () => {
  it.each(EOLS)('changing one single-line value changes only that value token (eol %j)', (eol) => {
    const raw = handWritten(eol);
    expect(rewriteNote(raw, { set: { title: 'New' } })).toBe(raw.replace('title: T', 'title: New'));
    expect(rewriteNote(raw, { set: { status: 'approved' } })).toBe(
      raw.replace('status: draft  # keep me', 'status: approved  # keep me'),
    );
    expect(rewriteNote(raw, { set: { i: 'x' } })).toBe(raw.replace('i:    spaced', 'i:    x'));
    expect(rewriteNote(raw, { set: { k: 'w' } })).toBe(raw.replace('k: v   ', 'k: w   '));
    expect(rewriteNote(raw, { set: { c: 'w' } })).toBe(raw.replace('c: v  # t', 'c: w  # t'));
    expect(rewriteNote(raw, { set: { hex: 7 } })).toBe(raw.replace('hex: 0x1F', 'hex: 7'));
  });

  it.each(EOLS)('changing several keys at once leaves everything else identical (eol %j)', (eol) => {
    const raw = handWritten(eol);
    const out = rewriteNote(raw, { set: { title: 'New', updated: '2027-01-01T00:00:00Z', updated_by: 'gateway' } });
    expect(out).toBe(
      raw
        .replace('title: T', 'title: New')
        .replace('updated: 2026-12-05T10:20:30Z', 'updated: "2027-01-01T00:00:00Z"')
        .replace('updated_by: owner', 'updated_by: gateway'),
    );
    expect(parseNote(out).meta.updated_by).toBe('gateway');
  });

  it.each(EOLS)('replacing a multi-line quoted scalar or a folded block rewrites only its own lines (eol %j)', (eol) => {
    const raw = handWritten(eol);
    expect(rewriteNote(raw, { set: { q: 'short' } })).toBe(
      raw.replace(`q: "multi${eol}  line \\u00e9\\t"${eol}`, `q: short${eol}`),
    );
    expect(rewriteNote(raw, { set: { f: 'plain' } })).toBe(
      raw.replace(`f: >-${eol}  folded${eol}  text${eol}`, `f: plain${eol}`),
    );
  });

  it.each(EOLS)('setting a collection writes a single-line flow collection (eol %j)', (eol) => {
    const raw = handWritten(eol);
    expect(rewriteNote(raw, { set: { tags: ['a', 'b', 'c d'] } })).toBe(
      raw.replace('tags: [a, b]', 'tags: [a, b, c d]'),
    );
    expect(rewriteNote(raw, { set: { l: ['p', 'q'] } })).toBe(
      raw.replace(`l:${eol}- a${eol}- b${eol}`, `l: [p, q]${eol}`),
    );
    expect(rewriteNote(raw, { set: { g: [] } })).toBe(raw.replace('g: [1,  2,   3]', 'g: []'));
    expect(rewriteNote(raw, { set: { unknown: { a: 2 } } })).toBe(raw.replace('unknown: {a: 1,   b: 2}', 'unknown: {a: 2}'));
    expect(rewriteNote(raw, { set: { title: ['p'] } })).toBe(raw.replace('title: T', 'title: [p]'));
  });

  it.each(EOLS)('a collection replaced by a scalar becomes one key line (eol %j)', (eol) => {
    const raw = handWritten(eol);
    expect(rewriteNote(raw, { set: { tags: 'solo' } })).toBe(raw.replace('tags: [a, b]', 'tags: solo'));
  });

  it.each(EOLS)('deleting a key removes exactly its own lines, deleting a missing key is a no-op (eol %j)', (eol) => {
    const raw = handWritten(eol);
    expect(rewriteNote(raw, { set: { c: undefined } })).toBe(raw.replace(`c: v  # t${eol}`, ''));
    expect(rewriteNote(raw, { set: { q: undefined } })).toBe(raw.replace(`q: "multi${eol}  line \\u00e9\\t"${eol}`, ''));
    expect(rewriteNote(raw, { set: { f: undefined } })).toBe(raw.replace(`f: >-${eol}  folded${eol}  text${eol}`, ''));
    expect(rewriteNote(raw, { set: { l: undefined } })).toBe(raw.replace(`l:${eol}- a${eol}- b${eol}`, ''));
    expect(rewriteNote(raw, { set: { missing: undefined } })).toBe(raw);
  });

  it.each(EOLS)('a new key is appended right before the closing fence (eol %j)', (eol) => {
    const raw = handWritten(eol);
    const closing = `${eol}---${eol}Body`;
    expect(rewriteNote(raw, { set: { extra: 'value', num: 3, list: ['a'] } })).toBe(
      raw.replace(closing, `${eol}extra: value${eol}num: 3${eol}list: [a]${closing}`),
    );
    expect(rewriteNote(raw, { set: { 'weird key: x': 'val' } })).toBe(
      raw.replace(closing, `${eol}"weird key: x": val${closing}`),
    );
  });

  it('strings that need quoting are quoted by the yaml library', () => {
    const raw = '---\ntitle: T\n---\n';
    const cases: [string, string][] = [
      ['yes', '"yes"'],
      ['2026-12-05', '"2026-12-05"'],
      ['a: b', '"a: b"'],
      ['x #y', '"x #y"'],
      [' lead', '" lead"'],
      ['trail ', '"trail "'],
      ['', '""'],
      ['- dash', '"- dash"'],
      ['@at', '"@at"'],
      ['line1\nline2', '"line1\\nline2"'],
      ['plain text', 'plain text'],
    ];
    for (const [value, rendered] of cases) {
      const out = rewriteNote(raw, { set: { title: value } });
      expect(out).toBe(`---\ntitle: ${rendered}\n---\n`);
      expect(parseNoteTitle(out)).toBe(value);
    }
  });

  it('works without a final EOL after the closing fence and with an empty body', () => {
    const noEol = '---\nid: x\ntitle: T\n---';
    expect(rewriteNote(noEol, { set: { title: 'New' } })).toBe('---\nid: x\ntitle: New\n---');
    expect(rewriteNote(noEol, { set: { add: '1' } })).toBe('---\nid: x\ntitle: T\nadd: "1"\n---');
    expect(rewriteNote(noEol, { set: { title: undefined } })).toBe('---\nid: x\n---');
    const crlfEmptyBody = '---\r\nid: x\r\ntitle: T\r\n---\r\n';
    expect(rewriteNote(crlfEmptyBody, { set: { title: 'New' } })).toBe('---\r\nid: x\r\ntitle: New\r\n---\r\n');
    expect(rewriteNote(crlfEmptyBody, { body: 'B' })).toBe('---\r\nid: x\r\ntitle: T\r\n---\r\nB');
  });

  it('keeps a BOM with CRLF and replaces only the body when asked', () => {
    const raw = handWritten('\r\n', { bom: true });
    expect(rewriteNote(raw, { set: { title: 'New' } })).toBe(raw.replace('title: T', 'title: New'));
    expect(rewriteNote(raw, { body: 'new\r\nbody' })).toBe(raw.replace('Body\n---\nmore\n', 'new\r\nbody'));
    expect(rewriteNote(raw, { set: { title: 'New' }, body: '' })).toBe(
      raw.replace('title: T', 'title: New').replace('Body\n---\nmore\n', ''),
    );
  });

  it('setting an unchanged value, or an empty change, returns the input byte for byte', () => {
    const raw = handWritten('\n');
    expect(rewriteNote(raw, { set: { title: 'T', tags: ['a', 'b'] } })).toBe(raw);
    expect(rewriteNote(raw, {})).toBe(raw);
    expect(rewriteNote(raw, { set: {} })).toBe(raw);
  });

  it('appends to an empty or comment-only front matter', () => {
    expect(rewriteNote('---\n---\nB', { set: { a: 1 } })).toBe('---\na: 1\n---\nB');
    expect(rewriteNote('---\r\n---\r\nB', { set: { a: 1 } })).toBe('---\r\na: 1\r\n---\r\nB');
    expect(rewriteNote('---\n# only a comment\n---\n', { set: { a: 1 } })).toBe('---\n# only a comment\na: 1\n---\n');
    expect(rewriteNote('---\n---\nB', { set: { a: undefined } })).toBe('---\n---\nB');
  });

  it('survives anchors and aliases that are not touched, and refuses edits that would break them', () => {
    const raw = '---\nanchors: &anc\n  - one\ncopy: *anc\ntitle: T\n---\nB';
    expect(rewriteNote(raw, { set: { title: 'New' } })).toBe(raw.replace('title: T', 'title: New'));
    expect(() => rewriteNote(raw, { set: { anchors: ['two'] } })).toThrow(StorageError);
  });
});

function parseNoteTitle(raw: string): unknown {
  const m = /^---\n([\s\S]*?)\n---\n$/.exec(raw);
  return (parseYaml(m![1]!) as { title: unknown }).title;
}

function expectInvalid(fn: () => unknown): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(StorageError);
  expect((caught as StorageError).code).toBe('INVALID_NOTE');
}

function aliasBomb(): string {
  const lines = ['a0: &a0 [x, x, x, x, x, x, x, x, x, x]'];
  for (let i = 1; i < 6; i++) {
    const prev = `*a${i - 1}`;
    lines.push(`a${i}: &a${i} [${Array(10).fill(prev).join(', ')}]`);
  }
  return `---\n${lines.join('\n')}\n---\nBody`;
}

describe('only StorageError or MetadataError leave the front-matter functions', () => {
  it('invalid YAML syntax is INVALID_NOTE for parseNote and rewriteNote', () => {
    const raw = '---\ntitle: [unclosed\nother: : :\n---\nB';
    expectInvalid(() => parseNote(raw));
    expectInvalid(() => rewriteNote(raw, { set: { title: 'x' } }));
  });

  it('set on non-mapping front matter is INVALID_NOTE', () => {
    for (const yaml of ['- a\n- b\n', 'hello\n', '{a: 1}\n', '{}\n', '[1, 2]\n']) {
      expectInvalid(() => rewriteNote(`---\n${yaml}---\nB`, { set: { title: 'x' } }));
    }
  });

  it('an alias bomb is INVALID_NOTE for parseNote and rewriteNote', () => {
    const raw = aliasBomb();
    expectInvalid(() => parseNote(raw));
    expectInvalid(() => rewriteNote(raw, { set: { title: 'x' } }));
  });

  it('a value that cannot be serialised is INVALID_NOTE', () => {
    expectInvalid(() => rewriteNote('---\na: 1\n---\n', { set: { a: () => 1 } }));
    expectInvalid(() => renderNewNote({ a: () => 1 }, ''));
  });

  it('rewriteNote throws INVALID_NOTE without a fence or with an unterminated one', () => {
    expectInvalid(() => rewriteNote('no fence', { set: { a: 1 } }));
    expectInvalid(() => rewriteNote('---\na: 1\n', { body: 'x' }));
    expectInvalid(() => rewriteNote('---\na: 1\n--- \nbody', { set: { a: 2 } }));
  });
});

describe('final review fixes', () => {
  it('strings with line breaks inside a collection stay on one line, also in a CRLF note', () => {
    const raw = '---\r\ntitle: T\r\ntags: [a]\r\n---\r\nBody\r\n';
    const out = rewriteNote(raw, { set: { tags: ['a\n---\nb', 'c\r\nd'] } });
    expect(out).toBe('---\r\ntitle: T\r\ntags: ["a\\n---\\nb", "c\\r\\nd"]\r\n---\r\nBody\r\n');
    expect(parseYaml(out.split('\r\n')[2]!)).toEqual({ tags: ['a\n---\nb', 'c\r\nd'] });
    // A new key holding such a collection is written on one line as well.
    const added = rewriteNote(raw, { set: { links: { k: 'x\ny' } } });
    expect(added).toBe('---\r\ntitle: T\r\ntags: [a]\r\nlinks: {k: "x\\ny"}\r\n---\r\nBody\r\n');
  });

  it('a body set on a note whose closing fence has no line ending starts on its own line', () => {
    expect(rewriteNote('---\nid: x\n---', { body: 'hello\n' })).toBe('---\nid: x\n---\nhello\n');
    expect(rewriteNote('---\r\nid: x\r\n---', { body: 'hello' })).toBe('---\r\nid: x\r\n---\r\nhello');
    // An empty body adds nothing.
    expect(rewriteNote('---\nid: x\n---', { body: '' })).toBe('---\nid: x\n---');
  });
});
