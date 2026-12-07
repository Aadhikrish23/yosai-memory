#!/usr/bin/env node
/** Entry point of the `yosai` command line. All logic lives in src/cli/main.ts (`runCli`). */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCli } from '../cli/main.js';

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(path.resolve(entry))).href;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Same convenience as init-vault: a yosai.config.json in the current folder is used when nothing else names a config.
  if (!env.YOSAI_CONFIG) {
    const local = path.join(process.cwd(), 'yosai.config.json');
    if (fs.existsSync(local)) env.YOSAI_CONFIG = local;
  }
  // A closed pipe (`yosai search x | head`) is not an error worth a stack.
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);
  process.exitCode = await runCli(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    env,
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
  });
}

if (isEntryPoint()) await main();
