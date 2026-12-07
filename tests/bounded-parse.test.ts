import { describe, expect, it } from 'vitest';
import { parseNote } from '../src/note/frontmatter.js';

// duplicate-key checking makes this quadratic: ran for minutes before the time limit
const hostile = `a: {${Array.from({ length: 100_000 }, (_, i) => `k${i}`).join(',')}}`;
const wrap = (yaml: string): string => `---\n${yaml}\n---\nbody\n`;

describe('hostile front matter', () => {
  it('is refused in seconds instead of freezing the process', () => {
    const started = Date.now();
    expect(() => parseNote(wrap(hostile))).toThrow(expect.objectContaining({ code: 'INVALID_NOTE' }));
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('leaves the parser usable', () => {
    expect(() => parseNote(wrap(hostile))).toThrow();
    const note = parseNote(
      wrap(
        'id: mem-00000000-0000-4000-8000-000000000000\ntype: memory\ntitle: T\nstatus: draft\ntier: auto\n' +
          'created: 2026-12-07T00:00:00.000Z\nupdated: 2026-12-07T00:00:00.000Z\ncreated_by: owner\nupdated_by: owner\nsource: owner',
      ),
    );
    expect(note.meta.title).toBe('T');
    expect(note.body).toBe('body\n');
  });
});
