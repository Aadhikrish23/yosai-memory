/** Kill a process in the middle of writing, again and again: nothing may be left half-written or stuck. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseNote } from '../src/note/frontmatter.js';
import { listBackups } from '../src/storage/backup.js';
import { deadTempFiles } from '../src/storage/cleanup.js';
import { createVaultStore } from '../src/storage/vault-store.js';

let root: string;
let vault: string;
let state: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai-crash-'));
  vault = path.join(root, 'vault');
  state = path.join(root, 'state');
  fs.mkdirSync(path.join(vault, '02-Projects'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const REL = '02-Projects/Drill.md';

/** Appends to the note for ever, printing a line after every finished write. */
function writer(): ReturnType<typeof spawn> {
  const store = pathToFileURL(path.resolve('src/storage/vault-store.ts')).href;
  const script = path.join(root, 'writer.mjs');
  fs.writeFileSync(
    script,
    `import { createVaultStore } from ${JSON.stringify(store)};
const s = createVaultStore(${JSON.stringify({ vaultPath: vault, statePath: state })});
for (let i = 0; ; i++) {
  await s.appendToNote(${JSON.stringify(REL)}, 'line ' + i + ' ' + 'x'.repeat(2000), { agent: 'owner', operation: 'drill' });
  process.stdout.write('ok\\n');
}`,
  );
  return spawn(process.execPath, ['--import', pathToFileURL(path.resolve('node_modules/tsx/dist/esm/index.mjs')).href, script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

describe('crash drill', () => {
  it('survives a writer killed mid-stream five times over', { timeout: 120_000 }, async () => {
    const store = createVaultStore({ vaultPath: vault, statePath: state });
    const ctx = { agent: 'owner' as const, operation: 'drill' };
    await store.createNote(REL, { type: 'project', title: 'Drill', status: 'draft', tier: 'auto', source: 'test' }, 'start\n', ctx);

    for (let round = 0; round < 5; round++) {
      const child = writer();
      await new Promise<void>((resolve, reject) => {
        let seen = 0;
        child.on('error', reject);
        child.on('exit', (code) => reject(new Error(`writer stopped early (${code})`)));
        child.stdout!.on('data', (d: Buffer) => {
          seen += d.toString().split('\n').length - 1;
          if (seen >= 2) setTimeout(resolve, round * 7);
        });
      });
      child.removeAllListeners('exit');
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGKILL');
      await gone;

      const note = parseNote(fs.readFileSync(path.join(vault, REL), 'utf8'));
      expect(note.body.startsWith('start')).toBe(true);
      // the dead writer's lock must not block the next one
      await store.appendToNote(REL, `after round ${round}`, ctx);
    }

    const [latest] = await listBackups(state, REL);
    expect(() => parseNote(fs.readFileSync(latest!.path, 'utf8'))).not.toThrow();
    for (const leftover of await deadTempFiles(vault)) fs.rmSync(leftover);
    expect(fs.readdirSync(path.join(vault, '02-Projects'))).toEqual(['Drill.md']);
  });
});
