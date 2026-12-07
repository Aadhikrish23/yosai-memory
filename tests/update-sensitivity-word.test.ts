/**
 * The word `sensitivity` in a managed note's metadata makes the indexer's fail-closed classifier treat the
 * note as secret, so it would silently vanish from search. `create` refuses the word; `update` must too, for
 * every actor, and a write whose note ends up not indexed is audited as `not-indexed`.
 */
import { describe, expect, it } from 'vitest';
import { caught, managed, open, opEntries, read, snapshot, useServiceFixture, write } from './helpers/service-fixture.js';

useServiceFixture();

const NOTE = 'mem-aaaaaaaa-0000-4000-8000-000000000001';
const REL = '03-Knowledge/plain.md';

function seed(): void {
  write(REL, managed({ id: NOTE, title: 'Plain', body: 'plainword visible body' }));
}

describe('update refuses the word sensitivity in free-text metadata', () => {
  for (const actor of ['chatgpt', 'owner'] as const) {
    for (const field of ['title', 'source', 'subject', 'attribute'] as const) {
      it(`${actor}: set.${field} with ", sensitivity: y" is INVALID_INPUT and nothing is written`, async () => {
        seed();
        const svc = await open();
        const { note } = await svc.read({ actor: 'owner', ref: NOTE });
        const before = snapshot();
        const err = await caught(svc.update({ actor, ref: NOTE, baseHash: note.hash, set: { [field]: 'x, sensitivity: y' } }));
        expect(err.code).toBe('INVALID_INPUT');
        expect(snapshot()).toEqual(before);
        const hits = await svc.search({ actor: 'owner', query: 'plainword' });
        expect(hits.hits.map((h) => h.id)).toContain(NOTE);
      });
    }
  }

  it('the word in any case is refused too, and null (delete the key) is still fine', async () => {
    seed();
    const svc = await open();
    const { note } = await svc.read({ actor: 'owner', ref: NOTE });
    for (const value of ['SENSITIVITY', 'my Sensitivity note', 'sensitivity']) {
      expect((await caught(svc.update({ actor: 'owner', ref: NOTE, baseHash: note.hash, set: { subject: value } }))).code).toBe('INVALID_INPUT');
    }
    const ok = await svc.update({ actor: 'owner', ref: NOTE, baseHash: note.hash, set: { subject: 'fine subject' } });
    const cleared = await svc.update({ actor: 'owner', ref: NOTE, baseHash: ok.hashAfter, set: { subject: null, attribute: null } });
    expect(cleared.changed).toBe(true);
  });
});

describe('a write whose note ends up not indexed is audited', () => {
  it('update to sensitivity: secret by the owner succeeds, with detail not-indexed and no content', async () => {
    seed();
    const svc = await open();
    const { note } = await svc.read({ actor: 'owner', ref: NOTE });
    const r = await svc.update({ actor: 'owner', ref: NOTE, baseHash: note.hash, set: { sensitivity: 'secret' } });
    expect(r.changed).toBe(true);
    expect(read(REL)).toContain('sensitivity: secret');
    const entry = opEntries('memory_update').at(-1)!;
    expect(entry).toMatchObject({ result: 'ok', detail: 'not-indexed', path: REL });
    expect(JSON.stringify(entry)).not.toContain('plainword');
    expect((await svc.search({ actor: 'owner', query: 'plainword' })).hits).toHaveLength(0);
  });

  it('an ordinary update has no detail', async () => {
    seed();
    const svc = await open();
    const { note } = await svc.read({ actor: 'owner', ref: NOTE });
    await svc.update({ actor: 'owner', ref: NOTE, baseHash: note.hash, set: { title: 'Plain two' } });
    expect(opEntries('memory_update').at(-1)).not.toHaveProperty('detail');
  });

  it('create of a secret note by the owner is audited as not-indexed', async () => {
    const svc = await open();
    const r = await svc.create({ actor: 'owner', title: 'Owner secret', type: 'knowledge', body: 'secretword body', sensitivity: 'secret' });
    expect(r.created).toBe(true);
    expect(opEntries('memory_create').at(-1)).toMatchObject({ result: 'ok', detail: 'not-indexed' });
  });
});
