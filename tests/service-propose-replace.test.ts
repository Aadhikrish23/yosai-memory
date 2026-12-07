/**
 * `propose` with `supersedes` pointing at the caller's OWN pending proposal replaces that proposal in place,
 * so an agent can correct itself without the owner having to reject the old one first.
 */
import { describe, expect, it } from 'vitest';
import type { ProposeResult } from '../src/ops/propose-ops.js';
import { caught, open, read, useServiceFixture } from './helpers/service-fixture.js';

useServiceFixture();

type Written = Extract<ProposeResult, { proposed: true }>;

function written(r: ProposeResult): Written {
  expect(r.proposed).toBe(true);
  return r as Written;
}

const first = { actor: 'claude-code' as const, title: 'Lamp direction', targetType: 'decision' as const, body: 'Use a camera to sample the screen.', subject: 'Lamp' };

describe('propose: replacing your own pending proposal', () => {
  it('rewrites the same note, keeps one pending item and flags no self-duplicate', async () => {
    const s = await open();
    const a = written(await s.propose(first));
    const b = written(await s.propose({ actor: 'claude-code', title: 'Lamp direction v2', targetType: 'knowledge', body: 'Camera is deferred.', supersedes: a.id }));

    expect(b.id).toBe(a.id);
    expect(b.path).toBe(a.path);
    expect(b.replaced).toBe(true);
    expect(b.hash).not.toBe(a.hash);
    const raw = read(a.path);
    expect(raw).toContain('title: Lamp direction v2');
    expect(raw).toContain('target_type: knowledge');
    expect(raw).toContain('status: proposed');
    expect(raw).toContain('Camera is deferred.');
    expect(raw).not.toContain('sample the screen');
    expect(raw).not.toContain('subject:');
    expect(raw).not.toContain('proposes_supersedes');
    expect(b.findings.duplicates).toEqual([]);
    expect(b.findings.similar).toEqual([]);
    const pending = await s.pending({ actor: 'owner' });
    expect(JSON.stringify(pending)).toContain('Lamp direction v2');
    expect(JSON.stringify(pending)).not.toContain('"Lamp direction"');
  });

  it('accepts the path as well as the id, and an unchanged body', async () => {
    const s = await open();
    const a = written(await s.propose(first));
    const b = written(await s.propose({ ...first, tags: ['lamp'], supersedes: a.path }));
    expect(b.path).toBe(a.path);
    expect(read(a.path)).toContain('lamp');
  });

  it("refuses another agent's pending proposal and leaves it untouched", async () => {
    const s = await open();
    const a = written(await s.propose(first));
    const before = read(a.path);
    const err = await caught(s.propose({ ...first, actor: 'chatgpt', body: 'Overwritten.', supersedes: a.id }));
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(read(a.path)).toBe(before);
  });

  it('refuses a proposal the owner already rejected', async () => {
    const s = await open();
    const a = written(await s.propose(first));
    await s.reject({ actor: 'owner', ref: a.id, baseHash: a.hash, reason: 'no' });
    const err = await caught(s.propose({ ...first, body: 'Try again.', supersedes: a.id }));
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('makes an approval of the old text fail', async () => {
    const s = await open();
    const a = written(await s.propose(first));
    await s.propose({ ...first, body: 'Camera is deferred.', supersedes: a.id });
    const err = await caught(s.approve({ actor: 'owner', ref: a.id, baseHash: a.hash }));
    expect(err).toBeInstanceOf(Error);
    expect(read(a.path)).toContain('status: proposed');
  });

  it('keeps the approved note the first proposal meant to supersede', async () => {
    const s = await open();
    const old = written(await s.propose({ actor: 'claude-code', title: 'Lamp power', targetType: 'decision', body: 'Powered by USB.' }));
    await s.approve({ actor: 'owner', ref: old.id, baseHash: old.hash });
    const a = written(await s.propose({ actor: 'claude-code', title: 'Lamp power new', targetType: 'decision', body: 'Powered by a barrel jack.', supersedes: old.id }));
    const b = written(await s.propose({ actor: 'claude-code', title: 'Lamp power new', targetType: 'decision', body: 'Powered by 12 V.', supersedes: a.id }));
    expect(b.path).toBe(a.path);
    expect(read(a.path)).toContain(`proposes_supersedes: ${old.id}`);
  });
});
