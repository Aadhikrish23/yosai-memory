import { describe, expect, it } from 'vitest';
import { MAX_COMPARE_CHARS } from '../src/ops/limits.js';
import {
  capMarkRuns,
  compareFeatures,
  compareTexts,
  extractNumbers,
  featuresOf,
  jaccard,
  negationCount,
  normaliseText,
  shingles,
} from '../src/ops/similarity.js';

const N = 200_000;

describe('normaliseText', () => {
  const table: Array<[string, string, string]> = [
    ['case', 'Hello WORLD', 'hello world'],
    ['punctuation', 'Hello, world! (really?) -- yes; no: "ok" [x] {y}', 'hello world really yes no ok x y'],
    ['whitespace', '  a\t\tb\r\n\r\nc   d e  ', 'a b c d e'],
    ['fullwidth NFKC', 'ＨＥＬＬＯ　ＷＯＲＬＤ １２３', 'hello world 123'],
    ['ligature NFKC', 'ﬁnal ﬂow', 'final flow'],
    ['accents kept', 'Café Résumé', 'café résumé'],
    ['CJK kept', '你好，世界。', '你好 世界'],
    ['Japanese kept', 'こんにちは、世界', 'こんにちは 世界'],
    ['Cyrillic and Greek', 'ПРИВЕТ Мир ΑΒΓ', 'привет мир αβγ'],
    ['Devanagari with marks', 'हिन्दी भाषा', 'हिन्दी भाषा'],
    ['Tamil with marks', 'தமிழ் மொழி', 'தமிழ் மொழி'],
    ['ZWJ and ZWNJ stay inside words', 'می‌خواهم क्‍ष', 'می‌خواهم क्‍ष'],
    ['emoji are kept as text', 'I like 🍕 and 👨‍👩‍👧!', 'i like 🍕 and 👨‍👩‍👧'],
    ['apostrophes join', "Don't can’t O'Brien", 'dont cant obrien'],
    ['digits and decimals', 'v2.0 costs 3.5 EUR', 'v2 0 costs 3 5 eur'],
    ['only punctuation', '!!! ... ???', ''],
    ['empty', '', ''],
    ['control and format characters', 'a\u0000b\u0007c﻿d', 'a b c d'],
  ];
  for (const [name, input, expected] of table) {
    it(name, () => {
      expect(normaliseText(input)).toBe(expected);
    });
  }

  it('is idempotent', () => {
    for (const [, input] of table) {
      const once = normaliseText(input);
      expect(normaliseText(once)).toBe(once);
    }
  });

  it('a lone surrogate does not throw and is dropped', () => {
    expect(normaliseText('a\ud800b')).toBe('a b');
  });

  const hostile: Record<string, string> = {
    spaces: `head${' '.repeat(N)}tail`,
    tabs: `head${'\t'.repeat(N)}tail`,
    newlines: `head${'\n'.repeat(N)}tail`,
    crlf: `head${'\r\n'.repeat(N / 2)}tail`,
    'space-newline pairs': `head${' \n'.repeat(N / 2)}x`,
    punctuation: `head${'.'.repeat(N)}tail`,
    'punctuation and spaces': `head${'. '.repeat(N / 2)}tail`,
    'dashes and spaces': `head${'- '.repeat(N / 2)}tail`,
    'apostrophes': `head${"'".repeat(N)}tail`,
    'zero width joiners': `head${'‍'.repeat(N)}tail`,
    'one-letter words': 'a '.repeat(N / 2),
    'digits and commas': `${'1,'.repeat(N / 2)}x`,
    'digits and dots': `${'1.'.repeat(N / 2)}x`,
  };
  for (const [name, text] of Object.entries(hostile)) {
    it(`linear time on ${N} characters of ${name}`, () => {
      const t0 = performance.now();
      const norm = normaliseText(text);
      const sh = shingles(text);
      const cmp = compareTexts(text, text);
      extractNumbers(text);
      negationCount(text);
      const ms = performance.now() - t0;
      expect(ms, `${name} took ${ms.toFixed(0)} ms`).toBeLessThan(2_000);
      expect(typeof norm).toBe('string');
      expect(sh).toBeInstanceOf(Set);
      expect(cmp.similarity).toBeGreaterThanOrEqual(0);
    });
  }

  it('a 200 000 character whitespace run alone normalises in under one second', () => {
    const t0 = performance.now();
    expect(normaliseText(' '.repeat(N))).toBe('');
    expect(normaliseText('\n'.repeat(N))).toBe('');
    expect(performance.now() - t0).toBeLessThan(1_000);
  });
});

describe('shingles', () => {
  it('are word triples of the normalised text', () => {
    expect([...shingles('The quick brown fox jumps')].sort()).toEqual(['quick brown fox', 'the quick brown', 'brown fox jumps'].sort());
  });

  it('ignores case, punctuation and spacing', () => {
    expect(shingles('A, b; C!  d')).toEqual(shingles('a b c d'));
  });

  it('a text with fewer words than the size is one shingle of all its words; nothing is the empty set', () => {
    expect([...shingles('hello')]).toEqual(['hello']);
    expect([...shingles('Hello, World')]).toEqual(['hello world']);
    expect(shingles('').size).toBe(0);
    expect(shingles('!!! ???').size).toBe(0);
  });

  it('takes an explicit size', () => {
    expect([...shingles('a b c d', 2)].sort()).toEqual(['a b', 'b c', 'c d']);
    expect([...shingles('a b c d', 1)].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('CJK text is split per character so a sentence has shingles', () => {
    const s = shingles('今日は天気がいい');
    expect(s.size).toBe(6);
    expect(s.has('今 日 は')).toBe(true);
  });

  it('mixed CJK and words', () => {
    expect(shingles('hello 世界 world').size).toBe(2);
  });

  it('Indic text is split on spaces like any other', () => {
    expect(shingles('यह एक परीक्षण वाक्य है').size).toBe(3);
  });

  it('emoji-only text is not empty', () => {
    expect(shingles('🍕 🍕 🍔 🍟').size).toBeGreaterThan(0);
  });
});

describe('jaccard', () => {
  it('identical sets are 1, disjoint 0, partial the overlap ratio', () => {
    expect(jaccard(new Set(['a', 'b']), new Set(['a', 'b']))).toBe(1);
    expect(jaccard(new Set(['a', 'b']), new Set(['c', 'd']))).toBe(0);
    expect(jaccard(new Set(['a', 'b', 'c']), new Set(['b', 'c', 'd']))).toBeCloseTo(0.5, 10);
    expect(jaccard(new Set(['a']), new Set(['a', 'b', 'c', 'd']))).toBeCloseTo(0.25, 10);
  });

  it('is symmetric and an empty set never matches anything (not even another empty set)', () => {
    const a = new Set(['a', 'b', 'c']);
    const b = new Set(['b']);
    expect(jaccard(a, b)).toBe(jaccard(b, a));
    expect(jaccard(new Set(), a)).toBe(0);
    expect(jaccard(a, new Set())).toBe(0);
    expect(jaccard(new Set(), new Set())).toBe(0);
  });
});

describe('extractNumbers', () => {
  it('finds integers and decimals', () => {
    expect(extractNumbers('meeting at 5 pm, 3.14 and 42')).toEqual(['5', '3.14', '42']);
  });

  it('reads full-width and other digits through NFKC; thousands separators are dropped; leading zeros trimmed', () => {
    expect(extractNumbers('１２３')).toEqual(['123']);
    expect(extractNumbers('1,000 and 12,345,678')).toEqual(['1000', '12345678']);
    expect(extractNumbers('007 and 0.5')).toEqual(['7', '0.5']);
  });

  it('a trailing dot or comma is punctuation, not part of the number', () => {
    expect(extractNumbers('It is 5. Then 6, 7!')).toEqual(['5', '6', '7']);
  });

  it('digits inside words count as their own numbers', () => {
    expect(extractNumbers('v2 and abc123def')).toEqual(['2', '123']);
  });

  it('no digits, empty', () => {
    expect(extractNumbers('')).toEqual([]);
    expect(extractNumbers('no numbers here')).toEqual([]);
  });
});

describe('negationCount', () => {
  it('counts not, no, never, none, cannot, without (any case, whole words only)', () => {
    expect(negationCount('likes horror')).toBe(0);
    expect(negationCount('does not like horror')).toBe(1);
    expect(negationCount('No, never, none. Cannot, without; NOT')).toBe(6);
    expect(negationCount('nothing notable known snow')).toBe(0);
  });

  it("counts n't forms with either apostrophe", () => {
    expect(negationCount("can't")).toBe(1);
    expect(negationCount("doesn't, won’t and isn't")).toBe(3);
    expect(negationCount('dont')).toBe(0);
  });

  it('full-width input is read as ASCII', () => {
    expect(negationCount('ｎｏｔ')).toBe(1);
  });
});

describe('compareTexts', () => {
  it('identical text is similarity 1 with no differences', () => {
    expect(compareTexts('The cat sat on the mat', 'the CAT sat on the mat!')).toEqual({
      similarity: 1,
      numbersDiffer: false,
      negationDiffers: false,
    });
  });

  it('flags numbersDiffer for "meeting at 5 pm" vs "meeting at 6 pm"', () => {
    const r = compareTexts('The weekly team meeting is at 5 pm in the main room', 'The weekly team meeting is at 6 pm in the main room');
    expect(r.numbersDiffer).toBe(true);
    expect(r.negationDiffers).toBe(false);
    expect(r.similarity).toBeGreaterThanOrEqual(0.5);
  });

  it('the same numbers in another order or formatting do not differ', () => {
    expect(compareTexts('costs 1,000 and 5', 'costs 5 and 1000').numbersDiffer).toBe(false);
  });

  it('a note with numbers against one without does not count as differing numbers', () => {
    expect(compareTexts('the meeting is at 5 pm', 'the meeting is at noon').numbersDiffer).toBe(false);
  });

  it('flags negationDiffers for "likes horror" vs "does not like horror" and for n\'t forms', () => {
    expect(compareTexts('Alice likes horror movies', 'Alice does not like horror movies').negationDiffers).toBe(true);
    expect(compareTexts('Bob can swim well', "Bob can't swim well").negationDiffers).toBe(true);
    expect(compareTexts("Bob doesn't swim well", 'Bob does not swim well').negationDiffers).toBe(false);
  });

  it('unrelated texts have a low similarity', () => {
    expect(compareTexts('apples and oranges are fruit', 'quantum chromodynamics describes quarks').similarity).toBe(0);
  });

  it('empty or punctuation-only text has similarity 0 against anything, itself included', () => {
    expect(compareTexts('', '').similarity).toBe(0);
    expect(compareTexts('!!!', '???').similarity).toBe(0);
    expect(compareTexts('', 'something here').similarity).toBe(0);
  });

  it('very short texts: equal ones are 1, different ones 0', () => {
    expect(compareTexts('Yes', 'yes!').similarity).toBe(1);
    expect(compareTexts('yes', 'no').similarity).toBe(0);
  });

  it('CJK and Indic texts compare by shingles too', () => {
    expect(compareTexts('今日は天気がいいですね', '今日は天気がいいですね').similarity).toBe(1);
    const part = compareTexts('今日は天気がいいですね散歩に行きましょう', '今日は天気がいいですね買い物に行きましょう').similarity;
    expect(part).toBeGreaterThan(0.2);
    expect(part).toBeLessThan(1);
    expect(compareTexts('यह एक परीक्षण वाक्य है जो काफी लंबा है', 'यह एक परीक्षण वाक्य है जो काफी लंबा है').similarity).toBe(1);
  });

  it('compares only the first MAX_COMPARE_CHARS characters of each text', () => {
    const head = 'shared words repeated for the head of the text '.repeat(Math.ceil(MAX_COMPARE_CHARS / 46)).slice(0, MAX_COMPARE_CHARS);
    const a = `${head} tail one not 5`;
    const b = `${head} tail two never 6`;
    expect(compareTexts(a, b)).toEqual({ similarity: 1, numbersDiffer: false, negationDiffers: false });
  });

  it('two 200 000 character texts compare in time', () => {
    const a = 'alpha beta gamma delta '.repeat(N / 23);
    const b = 'alpha beta gamma epsilon '.repeat(N / 25);
    const t0 = performance.now();
    compareTexts(a, b);
    expect(performance.now() - t0).toBeLessThan(2_000);
  });
});

/** a + 10 000 x U+0301 + 9 999 x U+0323: NFKC of this alone cost about 470 ms (canonical reordering is quadratic). */
const ZALGO = `a${'\u0301'.repeat(10_000)}${'\u0323'.repeat(9_999)}`;

describe('combining-mark runs (event-loop freeze, review I1)', () => {
  it('capMarkRuns keeps runs of up to 8 marks and cuts longer runs to 8; other characters are untouched', () => {
    expect(capMarkRuns('')).toBe('');
    expect(capMarkRuns('plain text 123')).toBe('plain text 123');
    const m = '\u0301';
    expect(capMarkRuns(`a${m.repeat(8)}b`)).toBe(`a${m.repeat(8)}b`);
    expect(capMarkRuns(`a${m.repeat(9)}b`)).toBe(`a${m.repeat(8)}b`);
    expect(capMarkRuns(`a${m.repeat(500)}b${m.repeat(3)}c${m.repeat(20)}`)).toBe(`a${m.repeat(8)}b${m.repeat(3)}c${m.repeat(8)}`);
    // Mixed mark kinds count together; a base character starts a new run; a surrogate pair is never split.
    expect(capMarkRuns(`a${'\u0301\u0323'.repeat(10)}`)).toBe(`a${'\u0301\u0323'.repeat(4)}`);
    expect(capMarkRuns(`😀${m.repeat(12)}`)).toBe(`😀${m.repeat(8)}`);
    expect(capMarkRuns('हिन्दी भाषा')).toBe('हिन्दी भाषा');
  });

  it('a 20 000 character run of combining marks is handled in well under a second by every function', () => {
    for (const [name, fn] of [
      ['normaliseText', () => normaliseText(ZALGO)],
      ['extractNumbers', () => extractNumbers(ZALGO)],
      ['negationCount', () => negationCount(ZALGO)],
      ['shingles', () => shingles(ZALGO)],
      ['featuresOf', () => featuresOf(ZALGO)],
      ['compareTexts', () => compareTexts(ZALGO, 'hello there world')],
    ] as const) {
      const t0 = performance.now();
      fn();
      const ms = performance.now() - t0;
      expect(ms, `${name} took ${ms.toFixed(0)} ms`).toBeLessThan(150);
    }
  });

  it('ten compares of the hostile text take well under a second in total', () => {
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) compareTexts(ZALGO, `${ZALGO}${i}`);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it('texts without long mark runs give exactly the results they gave before the cap', () => {
    const a = 'Alice prefers green tea in the morning, not coffee. Version 2.5 costs 1,000 EUR.';
    const b = 'Alice prefers green tea in the morning, never coffee. Version 3.5 costs 1,000 EUR.';
    expect(compareTexts(a, b)).toEqual({ similarity: 0.4, numbersDiffer: true, negationDiffers: false });
    expect(normaliseText(a)).toBe('alice prefers green tea in the morning not coffee version 2 5 costs 1 000 eur');
    expect(extractNumbers(a)).toEqual(['2.5', '1000']);
    expect(negationCount(a)).toBe(1);
    const h1 = 'हिन्दी भाषा बहुत सुंदर है और मुझे पसंद है';
    const h2 = 'हिन्दी भाषा बहुत सुंदर है और हमें पसंद है';
    expect(compareTexts(h1, h2)).toEqual({ similarity: 0.4, numbersDiffer: false, negationDiffers: false });
    expect(normaliseText(h1)).toBe(h1);
    expect(compareTexts('Crème brûlée à la façon de Zoë, déjà vu', 'creme brulee a la facon de zoe deja vu').similarity).toBe(0);
    expect(normaliseText('Crème brûlée à la façon de Zoë, déjà vu')).toBe('crème brûlée à la façon de zoë déjà vu');
  });

  it('compareFeatures(featuresOf(a), featuresOf(b)) equals compareTexts(a, b), and featuresOf reports words', () => {
    const a = 'The server is not ready, 3 retries left';
    const b = 'The server is ready, 4 retries left';
    expect(compareFeatures(featuresOf(a), featuresOf(b))).toEqual(compareTexts(a, b));
    expect(featuresOf(a).hasWords).toBe(true);
    expect(featuresOf('!!! ...').hasWords).toBe(false);
    expect(featuresOf('').hasWords).toBe(false);
  });

  it('a mark run longer than 8 is the same word as the run cut to 8', () => {
    expect(normaliseText(`a${'\u0301'.repeat(40)} b`)).toBe(normaliseText(`a${'\u0301'.repeat(8)} b`));
  });
});
