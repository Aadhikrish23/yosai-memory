/**
 * Runs an import. Dry run (the default) only reads the sources; with `apply` every item goes through
 * `service.propose` as the owner, so nothing is approved or written directly.
 */
import { toWireError } from '../adapters/wire.js';
import type { MemoryService } from '../ops/service.js';
import type { Entry, ImportItem } from './sources.js';

export type ImportStatus = 'would propose' | 'proposed' | 'already present' | 'failed' | 'skipped' | 'over limit';

export interface ImportRow {
  source: string;
  status: ImportStatus;
  targetType?: string;
  sensitivity?: string;
  title?: string;
  /** The skip reason, or the error code of a failure. */
  reason?: string;
}

export interface ImportTotals {
  wouldPropose: number;
  proposed: number;
  alreadyPresent: number;
  failed: number;
  skipped: number;
  overLimit: number;
}

export interface ImportReport {
  applied: boolean;
  items: ImportRow[];
  totals: ImportTotals;
  /** What a dry run with `--limit` cannot tell. */
  note?: string;
}

export const LIMIT_NOTE =
  'This dry run cannot know which are already in the vault: --apply skips those and takes the next ones, so with --limit it may propose different items than listed.';

const TOTAL_KEY: Record<ImportStatus, keyof ImportTotals> = {
  'would propose': 'wouldPropose',
  proposed: 'proposed',
  'already present': 'alreadyPresent',
  failed: 'failed',
  skipped: 'skipped',
  'over limit': 'overLimit',
};

async function proposeOne(svc: MemoryService, item: ImportItem): Promise<Pick<ImportRow, 'status' | 'reason'>> {
  try {
    const r = await svc.propose({
      actor: 'owner',
      title: item.title,
      targetType: item.targetType,
      body: item.body,
      source: item.source,
      tags: item.tags,
      sensitivity: item.sensitivity,
    });
    return { status: r.proposed ? 'proposed' : 'already present' };
  } catch (err) {
    return { status: 'failed', reason: toWireError(err).code }; // the code only, never the message
  }
}

/** `svc` undefined means a dry run. `limit` bounds new proposals; items already present do not use it up. */
export async function runImport(entries: Entry[], svc: MemoryService | undefined, limit: number | undefined): Promise<ImportReport> {
  const totals: ImportTotals = { wouldPropose: 0, proposed: 0, alreadyPresent: 0, failed: 0, skipped: 0, overLimit: 0 };
  const items: ImportRow[] = [];
  let used = 0;
  for (const e of entries) {
    let row: ImportRow;
    if (e.kind === 'skipped') {
      row = { source: e.label, status: 'skipped', reason: e.reason };
    } else {
      const shown = { source: e.label, targetType: e.targetType, sensitivity: e.sensitivity, title: e.title };
      if (limit !== undefined && used >= limit) row = { ...shown, status: 'over limit' };
      else if (svc === undefined) row = { ...shown, status: 'would propose' };
      else row = { ...shown, ...(await proposeOne(svc, e)) };
      if (row.status === 'would propose' || row.status === 'proposed') used++;
    }
    totals[TOTAL_KEY[row.status]]++;
    items.push(row);
  }
  const note = svc === undefined && limit !== undefined ? { note: LIMIT_NOTE } : {};
  return { applied: svc !== undefined, items, totals, ...note };
}
