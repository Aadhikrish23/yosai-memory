import { describe, expect, it } from 'vitest';
import { cleanLine, cleanText, codePointLength, cutAtGrapheme, cutAtWord } from '../src/security/clean-text.js';

const cp = (...codes: number[]): string => String.fromCodePoint(...codes);
const ELLIPSIS = cp(0x2026);
const SMILE = cp(0x1f600);
const ACUTE = cp(0x0301);
const ZWJ = cp(0x200d);
const FAMILY = [0x1f468, 0x1f469, 0x1f467].map((c) => cp(c)).join(ZWJ);
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('codePointLength', () => {
  it('counts a surrogate pair once', () => {
    expect(codePointLength('abc')).toBe(3);
    expect(codePointLength(SMILE + SMILE)).toBe(2);
    expect(codePointLength('')).toBe(0);
  });
});

describe('cutAtWord', () => {
  it('returns text that fits unchanged', () => {
    expect(cutAtWord('hello world', 11)).toEqual({ text: 'hello world', cut: false });
    expect(cutAtWord('', 5)).toEqual({ text: '', cut: false });
  });

  it('cuts at a word boundary and adds one ellipsis', () => {
    expect(cutAtWord('hello wonderful world', 14)).toEqual({ text: `hello${ELLIPSIS}`, cut: true });
    expect(cutAtWord('hello wonderful world', 16)).toEqual({ text: `hello wonderful${ELLIPSIS}`, cut: true });
  });

  it('never ends inside a word and never exceeds the maximum', () => {
    const text = 'The quick brown fox jumps over the lazy dog while counting numbers 12345 and symbols ok';
    const words = new Set(text.split(' '));
    for (let max = 4; max < text.length; max++) {
      const { text: out, cut } = cutAtWord(text, max);
      expect(codePointLength(out)).toBeLessThanOrEqual(max);
      expect(cut).toBe(true);
      expect(out.endsWith(ELLIPSIS)).toBe(true);
      const head = out.slice(0, -1);
      if (head !== '') {
        // Every word of the head, the last one included, is a whole word of the original.
        for (const w of head.split(' ')) expect(words.has(w), `max=${max} word=${w}`).toBe(true);
      }
    }
  });

  it('never cuts a surrogate pair', () => {
    const text = SMILE.repeat(50);
    for (let max = 2; max < 20; max++) {
      const { text: out } = cutAtWord(text, max);
      expect(LONE_SURROGATE.test(out)).toBe(false);
      expect(codePointLength(out)).toBe(max);
      expect(out).toBe(SMILE.repeat(max - 1) + ELLIPSIS);
    }
    const mixed = `ab ${SMILE}${SMILE}${SMILE} cd`;
    for (let max = 2; max < 12; max++) expect(LONE_SURROGATE.test(cutAtWord(mixed, max).text)).toBe(false);
  });

  it('never separates a combining mark from its base, or the parts of an emoji sequence', () => {
    const accented = `e${ACUTE}`.repeat(30);
    for (let max = 2; max < 25; max++) {
      const head = cutAtWord(accented, max).text.slice(0, -1);
      expect(head).toMatch(new RegExp(`^(e${ACUTE})*$`, 'u'));
    }
    const families = `${FAMILY} `.repeat(10);
    for (let max = 2; max < 25; max++) {
      const head = cutAtWord(families, max).text.slice(0, -1).trimEnd();
      expect(head.split(' ').every((w) => w === '' || w === FAMILY)).toBe(true);
    }
    const family = FAMILY.repeat(8);
    for (let max = 2; max < 30; max++) {
      const head = cutAtWord(family, max).text.slice(0, -1);
      expect(head.length % FAMILY.length).toBe(0);
    }
  });

  it('copes with tiny maxima and huge text', () => {
    expect(cutAtWord('abc def', 0)).toEqual({ text: '', cut: true });
    expect(cutAtWord('abc def', 1)).toEqual({ text: ELLIPSIS, cut: true });
    const big = 'word '.repeat(200_000);
    const t0 = Date.now();
    const { text } = cutAtWord(big, 1000);
    expect(codePointLength(text)).toBeLessThanOrEqual(1000);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('cleanLine', () => {
  it('removes control and bidi characters, joins lines and collapses spaces', () => {
    const dirty = `a${cp(7)}b\tc\r\nd${cp(0x202e)}e${cp(0x2066)}f${cp(0x2028)}g${cp(0xfeff)}h${cp(0x85)}i   j`;
    expect(cleanLine(dirty, 200)).toBe('ab c defghi j');
  });

  it('removes zero-width, soft-hyphen and tag characters', () => {
    const hidden = [0x200b, 0x200e, 0x200f, 0x2060, 0x2062, 0x2064, 0xfeff, 0x00ad, 0x180e, 0xe0001, 0xe0041, 0xe007f].map((c) => cp(c)).join('');
    expect(cleanLine(`a${hidden}b`, 200)).toBe('ab');
    expect(cleanText(`a${hidden}b\n${hidden}c`)).toBe('ab\nc');
    expect(cleanLine(`caf${cp(0xe9)} ${cp(0x4e2d)}${cp(0x6587)}`, 200)).toBe(`caf${cp(0xe9)} ${cp(0x4e2d)}${cp(0x6587)}`);
  });

  it('keeps ZWJ, ZWNJ, variation selectors and combining marks (Indic, Persian, emoji)', () => {
    const ZWNJ = cp(0x200c);
    const samples = [
      cp(0x0d15, 0x0d4d) + ZWJ, // Malayalam chillu: KA + VIRAMA + ZWJ
      cp(0x0d15, 0x0d4d) + ZWNJ + cp(0x0d37), // Malayalam with ZWNJ
      cp(0x0915, 0x094d) + ZWJ + cp(0x0937), // Devanagari KA + VIRAMA + ZWJ + SSA
      cp(0x0915, 0x094d) + ZWNJ + cp(0x0937), // Devanagari with ZWNJ
      cp(0x0645, 0x06cc) + ZWNJ + cp(0x062e, 0x0648, 0x0627, 0x0647, 0x0645), // Persian: mi-khaham
      FAMILY,
      `${cp(0x2764, 0xfe0f)} ${cp(0x1f469, 0x1f3fd)}${ZWJ}${cp(0x1f4bb)}`,
      `e${ACUTE}`,
    ];
    for (const sample of samples) {
      expect(cleanLine(sample, 200)).toBe(sample);
      expect(cleanText(`${sample}
${sample}`)).toBe(`${sample}
${sample}`);
    }
  });

  it('caps by code points without splitting a character', () => {
    const long = SMILE.repeat(300);
    const out = cleanLine(long, 200);
    expect(codePointLength(out)).toBe(200);
    expect(LONE_SURROGATE.test(out)).toBe(false);
    expect(cutAtGrapheme(`e${ACUTE}`.repeat(5), 5)).toBe(`e${ACUTE}`.repeat(2));
  });
});

describe('cleanText', () => {
  it('normalises line endings, removes controls and collapses blank runs', () => {
    expect(cleanText(`a\r\nb\rc${cp(0)}${cp(7)}\n\n\n\nd\te  \nf`)).toBe('a\nb\nc\n\nd e\nf');
    expect(cleanText(`  ${FAMILY}  `)).toBe(FAMILY);
  });
});
