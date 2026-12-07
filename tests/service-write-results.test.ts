import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureVaultGit } from '../src/vault/git.js';
import { created, open, state, tmp, useServiceFixture, vault } from './helpers/service-fixture.js';

useServiceFixture();

// What `update` and `link` hand back to a caller must not hold local paths: the store's WriteResult carries
// `backupPath` (an absolute path under the state folder) and git's own error text (absolute paths).
describe('update and link results', () => {
  let saved: Record<string, string | undefined>;
  const KEYS = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_DIR'];
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    const cfg = path.join(tmp, 'empty gitconfig');
    fs.writeFileSync(cfg, '');
    process.env.GIT_CONFIG_GLOBAL = cfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    delete process.env.GIT_DIR;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  function expectClean(label: string, value: unknown): void {
    const text = JSON.stringify(value);
    expect(text, label).not.toContain('backupPath');
    for (const bad of [tmp, JSON.stringify(tmp).slice(1, -1), path.basename(tmp), state, '_gateway-state', 'index.lock', 'fatal']) {
      expect(text, `${label}: ${bad}`).not.toContain(bad);
    }
  }

  it('carry no backup location, for agents and the owner, with a clean commit', async () => {
    await ensureVaultGit(vault, { apply: true });
    const svc = await open();
    for (const actor of ['gemini', 'owner'] as const) {
      const a = created(await svc.create({ actor, title: `From ${actor}`, type: 'knowledge', body: `first text of ${actor}` }));
      const b = created(await svc.create({ actor, title: `Target ${actor}`, type: 'knowledge', body: `target text of ${actor}` }));
      const r = await svc.read({ actor, ref: a.path });
      const upd = await svc.update({ actor, ref: a.path, baseHash: r.note.hash, body: `second text of ${actor}` });
      expect(upd.changed).toBe(true);
      expect(upd.commit).toMatch(/^[0-9a-f]{40}$/);
      expect(upd.hashBefore).toBe(a.hash);
      const lnk = await svc.link({ actor, from: a.path, to: b.path, relation: 'related' });
      expect(lnk.hashBefore).toBe(upd.hashAfter);
      expectClean(`update ${actor}`, upd);
      expectClean(`link ${actor}`, lnk);
    }
  });

  it('carry a fixed git note, not git text, when the commit fails', async () => {
    await ensureVaultGit(vault, { apply: true });
    const svc = await open();
    const a = created(await svc.create({ actor: 'gemini', title: 'Locked git', type: 'knowledge', body: 'first text' }));
    const b = created(await svc.create({ actor: 'gemini', title: 'Locked target', type: 'knowledge', body: 'target text' }));
    fs.writeFileSync(path.join(vault, '.git', 'index.lock'), '');
    const r = await svc.read({ actor: 'gemini', ref: a.path });
    const upd = await svc.update({ actor: 'gemini', ref: a.path, baseHash: r.note.hash, body: 'second text' });
    const lnk = await svc.link({ actor: 'gemini', from: a.path, to: b.path, relation: 'related' });
    expect(upd.gitNote).toBe('not committed');
    expect(lnk.gitNote).toBe('not committed');
    expect(upd.commit).toBeUndefined();
    expectClean('update', upd);
    expectClean('link', lnk);
  });
});
