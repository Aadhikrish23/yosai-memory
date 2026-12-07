/**
 * Linear-time trimming. A regex such as `/[. ]+$/` is quadratic on a long run of the characters followed by
 * something else (the engine retries from every start of the run), so anything that can see text a caller
 * controls trims with these loops instead.
 */

/** `s` without the trailing characters that are in `chars` (a string of single UTF-16 units, e.g. '. '). */
export function trimEndChars(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** `s` without trailing line breaks (`\n` or `\r\n`, any number): a linear `/(?:\r?\n)+$/`. */
export function trimEndLineBreaks(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x0a) {
    end--;
    if (end > 0 && s.charCodeAt(end - 1) === 0x0d) end--;
  }
  return end === s.length ? s : s.slice(0, end);
}

/** Removes the spaces before every line feed (a linear `/ +\n/g` to `\n`); the last line is left as it is. */
export function stripSpacesBeforeLineFeeds(s: string): string {
  if (!s.includes(' \n')) return s;
  const lines = s.split('\n');
  for (let i = 0; i < lines.length - 1; i++) lines[i] = trimEndChars(lines[i]!, ' ');
  return lines.join('\n');
}
