import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Git- and lock-heavy tests are slow on Windows, more so when files run in parallel.
    testTimeout: 15_000,
  },
});
