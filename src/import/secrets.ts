/**
 * Does a text look like it holds a secret? Used by `import` to leave such a file or section out. It only ever
 * answers with a fixed phrase, never with the text it matched.
 *
 * It fails closed: a skipped file costs the owner a manual look, an imported key would sit in the vault and its
 * git history. Every quantifier is bounded (no `+` or `*`), so the cost is linear in the length of the text.
 */
import { labelledSecret } from './secret-labels.js';
import { isPlaceholder, isSecretValue } from './secret-values.js';

const FORMATS: Array<[string, RegExp]> = [
  ['private key', /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY/],
  ['API key', /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20}/],
  ['API key', /(?<![A-Za-z0-9])(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16}/],
  ['API key', /(?<![A-Za-z0-9])(?:gsk_|rnd_|hf_|whsec_|npm_)[A-Za-z0-9]{20}/],
  ['API key', /AIza[0-9A-Za-z_-]{30}/],
  ['API key', /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16}/],
  ['access token', /(?<![A-Za-z0-9])(?:gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_-]{20}/],
  ['access token', /(?<![A-Za-z0-9])xox[abeoprs]-[A-Za-z0-9-]{10}/],
  ['access token', /(?<![A-Za-z0-9])ya29\.[A-Za-z0-9_-]{20}/],
  ['access token', /eyJ[A-Za-z0-9_-]{8,2000}\.eyJ[A-Za-z0-9_-]{8}/],
  ['bot token', /(?<![0-9])[0-9]{8,12}:AA[A-Za-z0-9_-]{30}/],
  ['access key id', /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/],
  ['account key', /(?:AccountKey|SharedAccessKey|SharedAccessSignature)=[A-Za-z0-9+/%]{20}/i],
  ['webhook address', /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{20}/i],
  ['webhook address', /discord(?:app)?\.com\/api\/(?:v[0-9]{1,2}\/)?webhooks\/[0-9]{5,30}\/[A-Za-z0-9_-]{20}/i],
];

/** `scheme://user:password@`; a `:port/` is not a password. */
const URL_PASSWORD = /:\/\/[^\s/@:"'<>]{0,100}:(?![0-9]{1,5}[/?#])([^\s@"'<>]{1,200})@/g;
/** `https://<token>@host`: a long user name with a digit is a token. */
const URL_TOKEN = /:\/\/([^\s/@:"'<>?#]{16,200})@/g;
const AUTH_HEADER = /\b(?:Bearer|Basic)[ \t]{1,4}([A-Za-z0-9+/_=.~-]{16,200})/gi;
const AWS_CONTEXT = /\baws\b|secret access key/i;
const AWS_SECRET = /(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;
const XML_ELEMENT =
  /<[A-Za-z0-9_.:-]{0,30}?(?:password|passwd|pwd|secret|token|api_?key)[A-Za-z0-9_.-]{0,30}(?: [^<>]{0,100})?>([^<>]{1,200})<\//gi;
const FLAG = /(?:^| )--[A-Za-z0-9-]{0,30}?(password|passwd|pwd|pass|token|secret|api-?key)(?:[ ]|=)([^ ]{1,200})/gi;
const DB_CLIENT = /\b(?:mysql|mysqldump|mysqladmin|mariadb|sshpass)\b/;
const ATTACHED_PASSWORD = / -p([^ -][^ ]{0,200})/g;
const CURL_USER = / (?:-u|--user)[ =]?["']?[^ :"']{1,100}:([^ "']{1,200})/g;

const mixedAndDigit = (s: string): boolean => /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);

/** Zero-width characters and the soft hyphen (numeric on purpose). */
const isInvisible = (cp: number): boolean => cp === 0xad || (cp >= 0x200b && cp <= 0x200d) || cp === 0x2060 || cp === 0xfeff;

/** Lines with every run of white space (non-breaking too) as one space and invisible characters removed. */
function squeeze(text: string): string[] {
  return text.split('\n').map((line) => {
    let out = '';
    let gap = false;
    for (const ch of line) {
      if (isInvisible(ch.codePointAt(0)!)) continue;
      if (/\s/.test(ch)) {
        gap = true;
        continue;
      }
      if (gap && out !== '') out += ' ';
      gap = false;
      out += ch;
    }
    return out;
  });
}

const unquoted = (s: string): string => s.replace(/^["']/, '').replace(/["']$/, '');

/** Passwords given to a command, in a URL, in a header or in an XML element. */
function usedSecret(line: string): string | undefined {
  for (const m of line.matchAll(URL_PASSWORD)) if (!isPlaceholder(m[1]!)) return 'URL with a password';
  for (const m of line.matchAll(URL_TOKEN)) if (/[0-9]/.test(m[1]!) && !isPlaceholder(m[1]!)) return 'URL with a token';
  for (const m of line.matchAll(AUTH_HEADER)) if (/[0-9]/.test(m[1]!)) return 'authorization header';
  if (AWS_CONTEXT.test(line)) {
    for (const m of line.matchAll(AWS_SECRET)) if (mixedAndDigit(m[0])) return 'cloud secret key';
  }
  for (const m of line.matchAll(XML_ELEMENT)) if (!isPlaceholder(m[1]!.trim())) return 'password or key element';
  for (const m of line.matchAll(FLAG)) {
    const password = m[1]!.toLowerCase().startsWith('p');
    if (!m[2]!.startsWith('-') && isSecretValue(m[2]!, password ? 'password' : 'vague')) return 'password or key option';
  }
  if (DB_CLIENT.test(line)) {
    for (const m of line.matchAll(ATTACHED_PASSWORD)) if (!isPlaceholder(unquoted(m[1]!))) return 'password option';
  }
  if (/\bcurl\b/.test(line)) {
    for (const m of line.matchAll(CURL_USER)) if (!isPlaceholder(m[1]!)) return 'password option';
  }
  return undefined;
}

/** Characters that end a word when looking for random-looking tokens (`.` and `/` are handled separately). */
const TOKEN_BREAKS = new Set(' "\'`()<>[]{},;:|?&#=*!@');

/** 24 or more characters with upper case, lower case and digits that are not a path, a UUID or a hex hash. */
function randomToken(line: string): boolean {
  let start = 0;
  for (let i = 0; i <= line.length; i++) {
    if (i < line.length && !TOKEN_BREAKS.has(line[i]!)) continue;
    const chunk = line.slice(start, i);
    start = i + 1;
    if (chunk.length < 24 || chunk.includes('/') || chunk.includes('\\')) continue;
    for (const part of chunk.split('.')) {
      if (part.length >= 24 && mixedAndDigit(part) && !/^[0-9A-Fa-f-]{1,100000}$/.test(part)) return true;
    }
  }
  return false;
}

/** A fixed phrase for the first kind of secret found, or undefined. */
export function findSecret(text: string): string | undefined {
  for (const [label, pattern] of FORMATS) if (pattern.test(text)) return label;
  const lines = squeeze(text);
  for (const line of lines) {
    const used = usedSecret(line);
    if (used !== undefined) return used;
    if (randomToken(line)) return 'long random token';
  }
  return labelledSecret(lines) ? 'password or key' : undefined;
}

/**
 * The same for a file or folder name. Names are words joined by `-`, `_` or spaces (`D--code-MyApp2`), so the
 * random-token test looks at each of those parts rather than at the whole name.
 */
export function isSecretName(name: string): boolean {
  if (FORMATS.some(([, pattern]) => pattern.test(name))) return true;
  const lines = squeeze(name);
  if (lines.some((l) => usedSecret(l) !== undefined) || labelledSecret(lines)) return true;
  return name.split(/[-_ .]/).some((part) => randomToken(part));
}
