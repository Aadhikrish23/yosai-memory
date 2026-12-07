/** `yosai import`: owner only, dry run unless `--apply`. A dry run never opens the memory service. */
import { collectEntries } from '../import/sources.js';
import { runImport, type ImportReport, type ImportRow } from '../import/run.js';
import { OpError } from '../ops/errors.js';
import { createMemoryService } from '../ops/service.js';
import { jsonLine, oneLine } from './format.js';
import type { CliContext } from './types.js';

function describe(row: ImportRow): string {
  const source = oneLine(row.source);
  if (row.status === 'skipped') return `skipped          ${source}: ${row.reason}`;
  const status = row.status === 'failed' ? `failed (${row.reason})` : row.status;
  return `${status.padEnd(16)} ${source}  [${row.targetType}, ${row.sensitivity}] ${oneLine(row.title ?? '')}`;
}

function lines(report: ImportReport): string[] {
  const t = report.totals;
  const counts = report.applied
    ? `Totals: ${t.proposed} proposed, ${t.alreadyPresent} already present, ${t.failed} failed, ${t.skipped} skipped`
    : `Totals: ${t.wouldPropose} to propose, ${t.skipped} skipped`;
  return [
    ...report.items.map(describe),
    `${counts}${t.overLimit > 0 ? `, ${t.overLimit} over --limit` : ''}`,
    ...(report.note === undefined ? [] : [report.note]),
    report.applied
      ? 'Review them with: yosai pending (nothing is approved until you run yosai approve)'
      : 'Dry run: nothing was changed. Re-run with --apply to create these proposals.',
  ];
}

export async function importCommand(ctx: CliContext): Promise<number> {
  if (ctx.actor !== 'owner') throw new OpError('POLICY_DENIED', 'not allowed');
  const rawLimit = ctx.flags.values.get('limit');
  const limit = rawLimit === undefined ? undefined : Number(rawLimit); // checked to be a whole number while parsing
  const entries = collectEntries(ctx.args, { private: ctx.flags.bools.has('private') });
  const svc = ctx.flags.bools.has('apply') ? await createMemoryService(ctx.cfg) : undefined;
  let report: ImportReport;
  try {
    report = await runImport(entries, svc, limit);
  } finally {
    await svc?.close().catch(() => undefined);
  }
  ctx.io.stdout.write(ctx.json ? jsonLine(report) : `${lines(report).join('\n')}\n`);
  return report.totals.failed > 0 ? 1 : 0;
}
