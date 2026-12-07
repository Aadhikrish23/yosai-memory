import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAuditLog, type AuditEntry } from '../src/storage/audit.js';
import { StorageError } from '../src/storage/errors.js';

let dir: string;
const fixedNow = (): Date => new Date('2026-12-05T23:59:30.123Z');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai audit '));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const logFile = (date = '2026-12-05'): string => path.join(dir, 'audit', `${date}.jsonl`);

describe('audit log', () => {
  it('append writes one valid JSON line with ts, agent and operation', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    await log.append({
      agent: 'claude-code',
      operation: 'write_note',
      result: 'ok',
      path: 'Notes/a.md',
      hashAfter: 'abc123',
    });

    const lines = fs.readFileSync(logFile(), 'utf8').split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('');
    expect(JSON.parse(lines[0] as string)).toEqual({
      ts: '2026-12-05T23:59:30.123Z',
      agent: 'claude-code',
      operation: 'write_note',
      result: 'ok',
      path: 'Notes/a.md',
      hashAfter: 'abc123',
    });
  });

  it('a detail containing newlines stays on one line', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    await log.append({ agent: 'owner', operation: 'x', result: 'error', detail: 'line1\nline2\r\nline3' });
    await log.append({ agent: 'owner', operation: 'y', result: 'ok' });

    const raw = fs.readFileSync(logFile(), 'utf8');
    expect(raw.split('\n').filter((l) => l !== '')).toHaveLength(2);
    const entries = await log.read({ date: '2026-12-05' });
    expect(entries[0]?.detail).toBe('line1\nline2\r\nline3');
  });

  it('50 concurrent appends produce 50 intact lines', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    const padding = 'x'.repeat(5000);
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        log.append({ agent: 'gateway', operation: `op-${i}`, result: 'ok', detail: padding }),
      ),
    );

    const lines = fs.readFileSync(logFile(), 'utf8').split('\n').filter((l) => l !== '');
    expect(lines).toHaveLength(50);
    const ops = lines.map((l) => (JSON.parse(l) as AuditEntry).operation);
    expect(ops).toEqual(Array.from({ length: 50 }, (_, i) => `op-${i}`)); // issue order preserved
  });

  it('read returns entries for a given date and rejects an unknown agent id at append time', async () => {
    let current = new Date('2026-12-04T10:00:00.000Z');
    const log = createAuditLog(dir, { now: () => current });
    await log.append({ agent: 'chatgpt', operation: 'read_note', result: 'denied' });
    current = new Date('2026-12-05T10:00:00.000Z');
    await log.append({ agent: 'gemini', operation: 'search', result: 'ok' });

    const day4 = await log.read({ date: '2026-12-04' });
    expect(day4.map((e) => e.agent)).toEqual(['chatgpt']);
    expect((await log.read()).map((e) => e.agent)).toEqual(['gemini']); // defaults to today
    expect(await log.read({ date: '2026-01-01' })).toEqual([]);

    const bad = { agent: 'mallory', operation: 'x', result: 'ok' } as unknown as Omit<AuditEntry, 'ts'>;
    await expect(log.append(bad)).rejects.toMatchObject({ name: 'StorageError', code: 'AUDIT_FAILED' });
    expect(fs.readdirSync(path.join(dir, 'audit')).sort()).toEqual(['2026-12-04.jsonl', '2026-12-05.jsonl']);
    expect(await log.read({ date: '2026-12-05' })).toHaveLength(1);
  });

  it('an unwritable audit folder (a file in its place) throws AUDIT_FAILED', async () => {
    fs.writeFileSync(path.join(dir, 'audit'), 'not a folder');
    const log = createAuditLog(dir, { now: fixedNow });
    const attempt = log.append({ agent: 'owner', operation: 'x', result: 'ok' });
    await expect(attempt).rejects.toBeInstanceOf(StorageError);
    await expect(attempt).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  });

  it('a failed append does not poison later appends', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    const bad = { agent: 'mallory', operation: 'x', result: 'ok' } as unknown as Omit<AuditEntry, 'ts'>;
    const failed = log.append(bad);
    const good = log.append({ agent: 'owner', operation: 'ok-op', result: 'ok' });
    await expect(failed).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
    await expect(good).resolves.toBeUndefined();
    expect(await log.read({ date: '2026-12-05' })).toHaveLength(1);

    // Also after an I/O failure: block the folder, fail, unblock, succeed.
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'yosai audit '));
    try {
      fs.writeFileSync(path.join(dir2, 'audit'), 'blocker');
      const log2 = createAuditLog(dir2, { now: fixedNow });
      await expect(log2.append({ agent: 'owner', operation: 'a', result: 'ok' })).rejects.toMatchObject({
        code: 'AUDIT_FAILED',
      });
      fs.rmSync(path.join(dir2, 'audit'));
      await expect(log2.append({ agent: 'owner', operation: 'b', result: 'ok' })).resolves.toBeUndefined();
      expect((await log2.read({ date: '2026-12-05' })).map((e) => e.operation)).toEqual(['b']);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('read throws AUDIT_FAILED on a malformed line', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    await log.append({ agent: 'owner', operation: 'x', result: 'ok' });
    fs.appendFileSync(logFile(), '{not json\n');
    await expect(log.read({ date: '2026-12-05' })).rejects.toMatchObject({ code: 'AUDIT_FAILED' });

    fs.writeFileSync(logFile('2026-12-06'), '{"ts":"2026-12-06T00:00:00.000Z","agent":"nobody","operation":"x","result":"ok"}\n');
    await expect(log.read({ date: '2026-12-06' })).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  });

  it('readTolerant skips a torn or garbled line, a leading BOM and blank lines, and reports the skipped line numbers', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    await log.append({ agent: 'owner', operation: 'first', result: 'ok' });
    const valid = fs.readFileSync(logFile(), 'utf8');
    fs.writeFileSync(
      logFile(),
      `\uFEFF${valid}\n{"ts":"2026-12-05T00:00:00.000Z","agent":"nob\n` +
        '{"ts":"2026-12-05T00:00:00.000Z","agent":"nobody","operation":"x","result":"ok"}\n',
    );
    await log.append({ agent: 'gemini', operation: 'last', result: 'ok' });

    // The default read still refuses the damaged day.
    await expect(log.read({ date: '2026-12-05' })).rejects.toMatchObject({ code: 'AUDIT_FAILED' });

    const { entries, skipped } = await log.readTolerant({ date: '2026-12-05' });
    expect(entries.map((e) => e.operation)).toEqual(['first', 'last']);
    expect(skipped).toEqual([3, 4]); // line 2 is blank, line 3 is torn, line 4 has an unknown agent
    expect(await log.readTolerant({ date: '2026-01-01' })).toEqual({ entries: [], skipped: [] });
    await expect(log.readTolerant({ date: '../x' })).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  });

  it('read rejects a date that is not YYYY-MM-DD (no path traversal)', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    for (const date of ['../x', '2026-12-5', '2026-12-05.jsonl', '..\\..\\evil', '']) {
      await expect(log.read({ date })).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
    }
  });

  it('entries with unexpected extra fields (e.g. note content) are rejected', async () => {
    const log = createAuditLog(dir, { now: fixedNow });
    const bad = { agent: 'owner', operation: 'x', result: 'ok', content: 'secret body' } as unknown as Omit<
      AuditEntry,
      'ts'
    >;
    await expect(log.append(bad)).rejects.toMatchObject({ code: 'AUDIT_FAILED' });
  });
});
