/**
 * Judging the value that follows a credential label. Password labels fail closed: any value that is not an
 * obvious placeholder counts. Vaguer labels (token, secret, cookie, keys) need a value that looks like one.
 * Every quantifier is bounded and every input here is a bounded slice of a line.
 */

export type LabelClass = 'password' | 'key' | 'vague';

export interface Judging {
  /** Words stood between the label and `:`/`=` ("Password for the NAS: x"): only a digit or symbol counts. */
  between?: boolean;
  /** A bare word `pass` inside a sentence: only letters and digits together count. */
  weak?: boolean;
  /** The label was `token`: plain numbers are token counts. */
  token?: boolean;
}

const VALUE_WINDOW = 300;
const DECORATION = '*_`~"\'';
const LEADING = '`"\'*~(';
const TRAILING = '`"\'*~.,;:)';

/** Words that start a sentence about a password rather than being one ("password: never write it down"). */
const PROSE = new Set(
  ('a all an and any are always ask asked at await be been but by can changed check do does don\'t encrypted everything for from ' +
    'get hashed has have he her his how i in is it its kept managed may must my needed never new no not of on one only optional or ' +
    'our rotated saved see set she should stored that the their them then there these they this those to use used was we were what ' +
    'when where which will with you your').split(' '),
);

const PLACEHOLDER_WORDS = new Set(['null', 'none', 'undefined', 'true', 'false', 'redacted', 'changeme', 'required', 'string', 'n/a', '-', '--', '---']);

const all = (s: string, ch: string): boolean => s.length > 0 && [...s].every((c) => c === ch);

/** `<...>`, `${NAME}`, all `x`, all `*`, an environment lookup or a word such as `redacted`. */
export function isPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    (value.startsWith('<') && value.endsWith('>')) ||
    /^\$\{[A-Za-z_][A-Za-z0-9_]{0,60}\}$/.test(value) ||
    all(lower, 'x') ||
    all(value, '*') ||
    all(value, '.') ||
    PLACEHOLDER_WORDS.has(lower) ||
    /^(?:process\.env\b|os\.environ\b|env\.[A-Za-z_])/.test(value)
  );
}

/** `getPassword(...)` or `req.body.password`: code that names a secret without holding it. */
function isCode(value: string, rest: string): boolean {
  if (/^[A-Za-z_][A-Za-z_.]{0,60}\(/.test(value) && rest.includes(')')) return true;
  return /^[A-Za-z_][A-Za-z0-9_]{0,30}(?:\.[A-Za-z_][A-Za-z0-9_]{0,30}){1,6}$/.test(value) && /(?:password|passwd|pwd|token|secret|key|cookie)$/i.test(value);
}

function trimBoth(s: string): string {
  let start = 0;
  let end = s.length;
  while (end > start && TRAILING.includes(s[end - 1]!)) end--;
  while (start < end && LEADING.includes(s[start]!)) start++;
  return s.slice(start, end);
}

const hasSymbol = (s: string): boolean => /[!@#$%^&*+=?~|\\{}[\]<>]/.test(s);
const hasDigit = (s: string): boolean => /[0-9]/.test(s);
const hasMixedCase = (s: string): boolean => /[a-z]/.test(s) && /[A-Z]/.test(s.slice(1));

/** True when the text after a label of this class looks like it holds the secret. `rest` has single spaces. */
export function isSecretValue(rest: string, cls: LabelClass, how: Judging = {}): boolean {
  let text = rest.slice(0, VALUE_WINDOW).trim();
  let space = text.indexOf(' ');
  // A short run of emphasis marks before the value ("Password:** x") is not the value.
  while (space !== -1 && space <= 2 && [...text.slice(0, space)].every((c) => DECORATION.includes(c))) {
    text = text.slice(space + 1);
    space = text.indexOf(' ');
  }
  if (text.startsWith('${{')) return false; // a CI secret reference
  if (text.startsWith('<') && text.slice(0, 100).includes('>')) return false;
  const chunk = space === -1 ? text : text.slice(0, space);
  if (all(chunk, '*') || isPlaceholder(chunk)) return false;
  const value = trimBoth(chunk);
  if (value === '' || isPlaceholder(value) || value.startsWith('//') || isCode(value, text)) return false;

  if (cls !== 'password') {
    if (how.token === true && /^[0-9]{1,300}$/.test(value)) return false;
    return value.length >= 6 && (hasDigit(value) || hasSymbol(value) || hasMixedCase(value));
  }
  if (how.between === true) return hasDigit(value) || hasSymbol(value);
  if (how.weak === true) return hasDigit(value) && /[A-Za-z]/.test(value);
  const isProse = PROSE.has(value.toLowerCase()) && /^[A-Za-z]/.test(text.slice(chunk.length).trimStart());
  return !isProse;
}
