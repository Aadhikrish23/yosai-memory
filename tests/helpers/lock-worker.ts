// Child-process helper for tests/lock.test.ts (run with `node --import tsx`).
import fs from 'node:fs';
import { withFileLock } from '../../src/storage/lock.js';

const [mode, lockDir, key, counter, rounds] = process.argv.slice(2);

if (mode === 'increment') {
  for (let i = 0; i < Number(rounds); i++) {
    await withFileLock(
      lockDir,
      key,
      async () => {
        const n = Number(fs.readFileSync(counter, 'utf8'));
        await new Promise((resolve) => setTimeout(resolve, 1));
        fs.writeFileSync(counter, String(n + 1));
      },
      { timeoutMs: 30_000 },
    );
  }
} else if (mode === 'hold') {
  await withFileLock(
    lockDir,
    key,
    async () => {
      process.stdout.write('held\n');
      await new Promise(() => undefined); // hold until killed
    },
    { timeoutMs: 30_000 },
  );
} else {
  throw new Error(`unknown mode ${String(mode)}`);
}
