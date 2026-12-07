/** `yosai mirror`: owner only, dry run unless `--apply`. */
import path from 'node:path';
import { loadList, MirrorListError, runMirror } from '../mirror/run.js';
import { OpError } from '../ops/errors.js';
import { createMemoryService } from '../ops/service.js';
import { jsonLine, oneLine } from './format.js';
import { CliError, type CliContext } from './types.js';

export const DEFAULT_LIST = 'yosai.mirror.json';

export async function mirrorCommand(ctx: CliContext): Promise<number> {
  if (ctx.actor !== 'owner') throw new OpError('POLICY_DENIED', 'not allowed');
  let pages;
  try {
    pages = loadList(path.resolve(ctx.flags.values.get('list') ?? DEFAULT_LIST));
  } catch (err) {
    if (err instanceof MirrorListError) throw new CliError('INVALID_INPUT', err.message);
    throw err;
  }
  const project = ctx.flags.values.get('project');
  if (project !== undefined) {
    pages = pages.filter((p) => p.project.toLowerCase() === project.toLowerCase());
    if (pages.length === 0) throw new CliError('INVALID_INPUT', 'no page in the list has that project');
  }
  const apply = ctx.flags.bools.has('apply');
  const svc = await createMemoryService(ctx.cfg);
  let items;
  try {
    items = await runMirror(svc, ctx.cfg.vaultPath, pages, apply, new Date().toISOString().slice(0, 10));
  } finally {
    await svc.close().catch(() => undefined);
  }
  const count = (status: string): number => items.filter((r) => r.status === status).length;
  if (ctx.json) {
    ctx.io.stdout.write(jsonLine({ applied: apply, items }));
  } else {
    const lines = [
      ...items.map((r) => `${r.status.padEnd(10)} ${oneLine(r.page)}${r.reason === undefined ? '' : `: ${r.reason}`}`),
      `Totals: ${count('create')} create, ${count('update')} update, ${count('unchanged')} unchanged, ${count('skipped')} skipped, ${count('failed')} failed`,
      ...(apply ? [] : ['Dry run: nothing was changed. Re-run with --apply.']),
    ];
    ctx.io.stdout.write(`${lines.join('\n')}\n`);
  }
  return count('failed') > 0 ? 1 : 0;
}
