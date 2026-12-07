import { describe, expect, it } from 'vitest';
import { stringifyWire } from '../src/adapters/wire.js';

const BS = String.fromCharCode(92);
const cp = (...c: number[]): string => String.fromCodePoint(...c);

/** True when `s` holds a character that must not leave raw: any C0/C1 control, DEL, line/bidi marks, tag characters. */
function hasRaw(s: string): boolean {
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029 || c === 0x200e || c === 0x200f || c === 0x61c) return true;
    if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || (c >= 0xe0000 && c <= 0xe007f)) return true;
  }
  return false;
}

describe('stringifyWire', () => {
  it('escapes DEL, C1, bidi, marks and tag characters as unicode escapes and the result parses back to the same value', () => {
    const risky = [0x7f, 0x80, 0x85, 0x9b, 0x9f, 0x200e, 0x200f, 0x061c, 0x202a, 0x202e, 0x2066, 0x2069, 0x2028, 0x2029, 0xe0000, 0xe0041, 0xe007f];
    for (const c of risky) {
      const value = { text: `a${cp(c)}b`, [`k${cp(c)}`]: [cp(c)] };
      const out = stringifyWire(value);
      expect(hasRaw(out), `U+${c.toString(16)}`).toBe(false);
      expect(JSON.parse(out)).toEqual(value);
    }
    expect(stringifyWire({ x: cp(0x9b) })).toBe(`{"x":"${BS}u009b"}`);
    expect(stringifyWire({ x: cp(0x202e) })).toBe(`{"x":"${BS}u202e"}`);
    expect(stringifyWire({ x: cp(0xe0041) })).toBe(`{"x":"${BS}udb40${BS}udc41"}`);
  });

  it('C0 controls stay escaped (JSON does it) and ordinary text is untouched', () => {
    const out = stringifyWire({ x: `l1\nl2\r${cp(0x1b)}[2J\t${cp(0, 8, 0x1f)}` });
    expect(out).not.toMatch(/[\u0000-\u001f]/);
    expect(JSON.parse(out).x).toBe(`l1\nl2\r${cp(0x1b)}[2J\t${cp(0, 8, 0x1f)}`);
    const plain = { a: 'héllo 中文 😀', n: 1, l: [true, null] };
    expect(stringifyWire(plain)).toBe(JSON.stringify(plain));
    expect(stringifyWire(undefined)).toBe('null');
  });

  it('is linear on a large payload', () => {
    const big = { t: `${cp(0x9b)}x`.repeat(200_000) };
    const t0 = Date.now();
    const out = stringifyWire(big);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(hasRaw(out)).toBe(false);
  });
});
