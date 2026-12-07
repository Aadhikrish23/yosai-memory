/**
 * `yosai mirror`: copies listed project files into the vault as read-only pages, as the owner. Only the files in
 * the list are read, only `02-Projects` and `03-Knowledge` are written, and only a page tagged `mirror` is ever
 * overwritten. The list is checked as a whole before anything happens; after that one bad page never stops the rest.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { toWireError } from '../adapters/wire.js';
import { findSecret } from '../import/secrets.js';
import { MAX_BODY_CHARS } from '../ops/limits.js';
import { slugifyTitle } from '../ops/naming.js';
import { CreateInputSchema } from '../ops/schemas.js';
import type { MemoryService } from '../ops/service.js';

export const MIRROR_TAG = 'mirror';
const MAX_LIST_BYTES = 256 * 1024;
const AREAS: Record<string, 'project' | 'knowledge'> = { '02-Projects': 'project', '03-Knowledge': 'knowledge' };

const oneLine = z.string().min(1).max(200).regex(/^[^\u0000-\u001f\u007f`]+$/, 'must be one line without backticks');

const PageSchema = z.strictObject({
  project: oneLine,
  source: oneLine.refine((s) => path.isAbsolute(s), 'must be an absolute path'),
  folder: oneLine.refine((f) => {
    const parts = f.split('/');
    const plain = (p: string): boolean => p !== '' && p !== '.' && p !== '..' && !p.includes('\\') && !p.toLowerCase().endsWith('.md');
    return Object.hasOwn(AREAS, parts[0]!) && parts.length <= 6 && parts.every(plain);
  }, 'must be a folder under 02-Projects or 03-Knowledge'),
  title: oneLine,
  /** Lines the owner has looked at and cleared as false alarms of the secret check, each as `lineHash` of the line. */
  reviewedLines: z.array(z.string().regex(/^[0-9a-f]{16}$/, 'must be 16 hex characters')).max(50).optional(),
});
const ListSchema = z.strictObject({ pages: z.array(PageSchema).max(500) });

export type MirrorPage = z.infer<typeof PageSchema>;
export type MirrorStatus = 'create' | 'update' | 'unchanged' | 'skipped' | 'failed';
export interface MirrorRow {
  title: string;
  page: string;
  status: MirrorStatus;
  reason?: string;
}

export class MirrorListError extends Error {}

const targetOf = (p: MirrorPage): string => `${p.folder}/${slugifyTitle(p.title)}.md`;

export function loadList(file: string): MirrorPage[] {
  let raw: unknown;
  try {
    if (fs.statSync(file).size > MAX_LIST_BYTES) throw new MirrorListError('the list file is too large');
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    if (err instanceof MirrorListError) throw err;
    throw new MirrorListError('cannot read the list file as JSON');
  }
  const parsed = ListSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new MirrorListError(`invalid list at ${issue.path.join('.') || 'top level'}: ${issue.message}`);
  }
  const seen = new Set<string>();
  for (const [i, p] of parsed.data.pages.entries()) {
    // the same rules `create` applies, so that a dry run does not promise what --apply refuses
    const type = AREAS[p.folder.split('/')[0]!]!;
    if (!CreateInputSchema.safeParse({ actor: 'owner', title: p.title, type, folder: p.folder, body: '' }).success) {
      throw new MirrorListError(`invalid list at pages.${i}: the title or folder is not allowed for a note`);
    }
    const key = targetOf(p).toLowerCase();
    if (seen.has(key)) throw new MirrorListError(`two entries write the same page: ${targetOf(p)}`);
    seen.add(key);
  }
  return parsed.data.pages;
}

const normalise = (text: string): string => `${text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trimEnd()}\n`;

const lineHash = (line: string): string => createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 16);

/** The source text, or why it is not copied. The reason never contains any of the text. */
function readSource(file: string, reviewed: string[] = []): { text: string } | { reason: string } {
  let buf: Buffer;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { reason: 'source is not a file' };
    if (st.size > MAX_BODY_CHARS * 4) return { reason: 'source is too large' };
    buf = fs.readFileSync(file);
  } catch {
    return { reason: 'source is missing or unreadable' };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return { reason: 'source is not UTF-8 text' };
  }
  if (text.includes('\u0000')) return { reason: 'source is not UTF-8 text' };
  // only the exact cleared lines are left out: a changed or new line is checked again
  const secret = findSecret(text.split(/\r?\n/).filter((l) => !reviewed.includes(lineHash(l))).join('\n'));
  if (secret !== undefined) return { reason: `looks like it holds a secret (${secret})` };
  return { text: normalise(text) };
}

const header = (source: string, date: string): string =>
  `> Copy of \`${source}\`, taken ${date}. Edit the original, not this page: a refresh overwrites it.\n\n`;
const TAKEN = /^> Copy of `[^`\n]*`, taken (\d{4}-\d{2}-\d{2})\./;

/** Whether the page, following any link or junction on the way, still lies in one of the two allowed areas. */
function staysInside(vault: string, target: string): boolean {
  let probe = path.join(vault, target);
  const rest: string[] = [];
  while (!fs.existsSync(probe)) {
    rest.unshift(path.basename(probe));
    probe = path.dirname(probe);
  }
  const real = path.join(fs.realpathSync.native(probe), ...rest);
  const [area] = path.relative(fs.realpathSync.native(vault), real).split(path.sep);
  return Object.keys(AREAS).some((a) => a.toLowerCase() === area?.toLowerCase());
}

async function mirrorOne(svc: MemoryService, vault: string, p: MirrorPage,apply: boolean, today: string): Promise<Omit<MirrorRow, 'title' | 'page'>> {
  const source = readSource(p.source, p.reviewedLines);
  if ('reason' in source) return { status: 'skipped', reason: source.reason };
  const body = header(p.source, today) + source.text;
  if (body.length > MAX_BODY_CHARS) return { status: 'skipped', reason: 'source is too large' };

  const target = targetOf(p);
  if (!staysInside(vault, target)) return { status: 'failed', reason: 'page leaves the allowed folders' };
  let existing: Awaited<ReturnType<MemoryService['read']>> | undefined;
  try {
    existing = await svc.read({ actor: 'owner', ref: target });
  } catch (err) {
    if (toWireError(err).code !== 'NOT_FOUND') throw err;
  }

  if (existing === undefined) {
    // a file the service will not show: creating would pile up "(2)", "(3)" copies on every run
    if (fs.existsSync(path.join(vault, target))) return { status: 'failed', reason: 'unreadable page at that path' };
    if (!apply) return { status: 'create' };
    const r = await svc.create({
      actor: 'owner',
      title: p.title,
      type: AREAS[p.folder.split('/')[0]!]!,
      folder: p.folder,
      body,
      tags: [MIRROR_TAG],
      source: MIRROR_TAG,
      force: true, // two projects may legitimately share a document
    });
    return r.created ? { status: 'create' } : { status: 'failed', reason: 'not created' };
  }

  const { meta, hash } = existing.note;
  if (!meta?.tags.includes(MIRROR_TAG)) return { status: 'failed', reason: 'not a copy page' };
  const current = normalise(existing.note.body);
  const taken = TAKEN.exec(current)?.[1];
  if (taken !== undefined && current === normalise(header(p.source, taken) + source.text)) return { status: 'unchanged' };
  if (apply) await svc.update({ actor: 'owner', ref: target, baseHash: hash, body });
  return { status: 'update' };
}

export async function runMirror(svc: MemoryService, vault: string, pages: MirrorPage[], apply: boolean, today: string): Promise<MirrorRow[]> {
  const rows: MirrorRow[] = [];
  for (const p of pages) {
    const shown = { title: p.title, page: targetOf(p) };
    try {
      rows.push({ ...shown, ...(await mirrorOne(svc, vault, p, apply, today)) });
    } catch (err) {
      rows.push({ ...shown, status: 'failed', reason: toWireError(err).code });
    }
  }
  return rows;
}
