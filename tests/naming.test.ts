import { describe, expect, it } from 'vitest';
import { slugifyTitle, uniquePath } from '../src/ops/naming.js';
import { FolderSchema } from '../src/ops/schemas.js';

describe('slugifyTitle', () => {
  it.each([
    ['Rust ownership', 'Rust ownership'],
    ['a/b\\c', 'a b c'],
    ['../../.obsidian/evil', 'obsidian evil'],
    ['..', 'untitled'],
    ['CON', 'CON note'],
    ['con', 'con note'],
    ['con.txt', 'con txt'],
    ['NUL ', 'NUL note'],
    ['COM1', 'COM1 note'],
    ['lpt9', 'lpt9 note'],
    ['COM¹', 'COM¹ note'],
    ['conin$', 'conin'],
    ['a:b', 'a b'],
    ['a::$DATA', 'a DATA'],
    ['trailing dots...', 'trailing dots'],
    ['trailing spaces   ', 'trailing spaces'],
    ['  .leading', 'leading'],
    ['', 'untitled'],
    ['   ', 'untitled'],
    ['<>:"/\\|?*', 'untitled'],
    ['!!!###', 'untitled'],
    ['rocket \u{1F680} launch', 'rocket launch'],
    ['\u{1F680}', 'untitled'],
    ['tab\there\nnewline', 'tab here newline'],
    ['PROGRA~1', 'PROGRA 1'],
    ['Résumé (draft) 2026_v-2', 'Résumé (draft) 2026_v-2'],
    ['日本語のノート', '日本語のノート'],
    ['हिन्दी नोट', 'हिन्दी नोट'],
    ['many     spaces', 'many spaces'],
    ['_gateway-state', '_gateway-state'],
  ])('%j -> %j', (input, expected) => {
    expect(slugifyTitle(input)).toBe(expected);
  });

  it('caps the slug at 80 characters without a trailing space or a split surrogate pair', () => {
    const long = 'x'.repeat(200);
    expect(slugifyTitle(long)).toBe('x'.repeat(80));
    const spaced = `${'a'.repeat(79)} bcd`;
    expect(slugifyTitle(spaced)).toBe('a'.repeat(79));
    const astral = '\u{1D538}'.repeat(100); // mathematical double-struck A: a letter outside the BMP
    const slug = slugifyTitle(astral);
    expect(Array.from(slug)).toHaveLength(80);
    expect(slug).toBe('\u{1D538}'.repeat(80));
  });

  it('never produces a name Windows or the vault refuses', () => {
    const inputs = ['CON', 'aux.md', 'nul.', ' prn ', 'com9.tar.gz', '.git', '.obsidian', 'a.', 'x '.repeat(100), '..\\..\\x'];
    for (const input of inputs) {
      const slug = slugifyTitle(input);
      expect(slug, input).not.toMatch(/[<>:"/\\|?*\u0000-\u001f.]/);
      expect(slug, input).not.toMatch(/^\s|\s$/);
      expect(slug.toLowerCase(), input).not.toMatch(/^(con|prn|aux|nul|com\d|lpt\d)$/);
      expect(slug.length, input).toBeGreaterThan(0);
    }
  });
});

describe('uniquePath', () => {
  it('returns the plain name when free, else appends (2), (3) before .md', async () => {
    const taken = new Set<string>();
    const exists = async (p: string): Promise<boolean> => taken.has(p);
    expect(await uniquePath(exists, '03-Knowledge', 'Note')).toBe('03-Knowledge/Note.md');
    taken.add('03-Knowledge/Note.md');
    expect(await uniquePath(exists, '03-Knowledge', 'Note')).toBe('03-Knowledge/Note (2).md');
    taken.add('03-Knowledge/Note (2).md');
    expect(await uniquePath(exists, '03-Knowledge', 'Note')).toBe('03-Knowledge/Note (3).md');
  });

  it('works with a nested folder and a trailing slash on the folder', async () => {
    const exists = async (): Promise<boolean> => false;
    expect(await uniquePath(exists, '05-Agents/chatgpt/', 'x')).toBe('05-Agents/chatgpt/x.md');
  });

  it('gives up after a bounded number of tries', async () => {
    const exists = async (): Promise<boolean> => true;
    await expect(uniquePath(exists, 'f', 'x')).rejects.toThrow(/free file name/);
  });
});

describe('slugifyTitle invisible input', () => {
  it.each([
    ['\u3164', 'untitled'],
    ['\u0301\u0301', 'untitled'],
    ['\u200b\u200d', 'untitled'],
    ['a\u3164b', 'a b'],
    ['zero\u200bwidth', 'zero width'],
    ['  \u0301 x', 'x'],
  ])('%j -> %j', (input, expected) => {
    expect(slugifyTitle(input)).toBe(expected);
  });
});

describe('ZWJ and ZWNJ in names', () => {
  const cp = (...c: number[]): string => String.fromCodePoint(...c);
  const ZWJ = cp(0x200d);
  const ZWNJ = cp(0x200c);
  const malayalam = cp(0x0d15, 0x0d4d) + ZWJ;
  const persian = cp(0x0645, 0x06cc) + ZWNJ + cp(0x062e, 0x0648, 0x0627, 0x0647, 0x0645);
  const devanagari = cp(0x0915, 0x094d) + ZWJ + cp(0x0937);

  it('keeps them after a letter or mark in a file name', () => {
    expect(slugifyTitle(malayalam)).toBe(malayalam);
    expect(slugifyTitle(persian)).toBe(persian);
    expect(slugifyTitle(`${devanagari} notes`)).toBe(`${devanagari} notes`);
  });

  it('drops them where they would only be invisible, and a name of nothing else stays untitled', () => {
    expect(slugifyTitle(`${ZWJ}${ZWNJ}`)).toBe('untitled');
    expect(slugifyTitle(`a ${ZWJ}b`)).toBe('a b');
    expect(slugifyTitle(`a${ZWJ}${ZWNJ}${ZWJ}b`)).toBe(`a${ZWJ}b`);
  });

  it('is accepted in a folder name after a letter, refused when it stands alone', () => {
    expect(FolderSchema.safeParse(`03-Knowledge/${persian}`).success).toBe(true);
    expect(FolderSchema.safeParse(`03-Knowledge/${devanagari}`).success).toBe(true);
    expect(FolderSchema.safeParse(`03-Knowledge/${ZWJ}`).success).toBe(false);
    expect(FolderSchema.safeParse(`03-Knowledge/a ${ZWNJ}`).success).toBe(false);
    expect(FolderSchema.safeParse(`03-Knowledge/a${cp(0x200b)}b`).success).toBe(false);
  });
});
