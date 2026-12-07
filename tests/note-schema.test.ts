import { describe, expect, it } from 'vitest';
import { MetadataError, noteMetaJsonSchema, parseNoteMeta } from '../src/schema/note.js';

function validMeta(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'mem-0a1b2c3d-1111-2222-3333-444455556666',
    type: 'knowledge',
    title: 'A note',
    status: 'draft',
    tier: 'auto',
    created: '2026-12-05T10:00:00+05:30',
    updated: '2026-12-05T10:00:00Z',
    created_by: 'claude-code',
    updated_by: 'owner',
    source: 'chat',
    ...overrides,
  };
}

function catchMetadataError(input: unknown): MetadataError {
  try {
    parseNoteMeta(input);
  } catch (err) {
    expect(err).toBeInstanceOf(MetadataError);
    return err as MetadataError;
  }
  throw new Error('expected parseNoteMeta to throw');
}

describe('note metadata schema', () => {
  it("accepts a minimal valid note and fills defaults (tags [], sensitivity 'normal')", () => {
    const meta = parseNoteMeta(validMeta());
    expect(meta.tags).toEqual([]);
    expect(meta.links).toEqual([]);
    expect(meta.sensitivity).toBe('normal');
    expect(meta.id).toBe('mem-0a1b2c3d-1111-2222-3333-444455556666');
  });

  it("defaults sensitivity to 'private' for identity", () => {
    const meta = parseNoteMeta(validMeta({ type: 'identity', tier: 'canonical' }));
    expect(meta.sensitivity).toBe('private');
    const explicit = parseNoteMeta(validMeta({ type: 'identity', tier: 'canonical', sensitivity: 'normal' }));
    expect(explicit.sensitivity).toBe('normal');
  });

  it("rejects identity with tier 'auto'", () => {
    for (const type of ['identity', 'preference', 'decision']) {
      const err = catchMetadataError(validMeta({ type, tier: 'auto' }));
      expect(err.issues.map((i) => i.path)).toContain('tier');
    }
  });

  it("rejects a bad id, an unknown created_by ('gpt-9') and a non-ISO date, with the issue path in MetadataError.issues", () => {
    const err = catchMetadataError(validMeta({ id: 'mem-xyz', created_by: 'gpt-9', created: '2026-12-05' }));
    const paths = err.issues.map((i) => i.path);
    expect(paths).toContain('id');
    expect(paths).toContain('created_by');
    expect(paths).toContain('created');
    expect(err.message).toContain(err.issues[0]!.path);
  });

  it('throws MetadataError for non-object input', () => {
    expect(catchMetadataError(null).issues.length).toBeGreaterThan(0);
    expect(catchMetadataError('nope').issues.length).toBeGreaterThan(0);
  });

  it('validates optional fields', () => {
    const ok = parseNoteMeta(
      validMeta({
        supersedes: 'mem-0a1b2c3d-1111-2222-3333-444455556667',
        confidence: 1,
        subject: 'sleep',
        attribute: 'wake time',
        expires: '2027-01-01T00:00:00Z',
        links: ['[[Other]]'],
      }),
    );
    expect(ok.confidence).toBe(1);
    expect(catchMetadataError(validMeta({ confidence: 1.5 })).issues[0]!.path).toBe('confidence');
    expect(catchMetadataError(validMeta({ supersedes: 'bad' })).issues[0]!.path).toBe('supersedes');
    expect(catchMetadataError(validMeta({ expires: 'tomorrow' })).issues[0]!.path).toBe('expires');
    expect(catchMetadataError(validMeta({ source: '' })).issues[0]!.path).toBe('source');
  });

  it('keeps unknown keys like aliases', () => {
    const meta = parseNoteMeta(validMeta({ aliases: ['x'], cssclasses: ['wide'] })) as Record<string, unknown>;
    expect(meta['aliases']).toEqual(['x']);
    expect(meta['cssclasses']).toEqual(['wide']);
  });

  it('noteMetaJsonSchema returns an object with a properties.id entry', () => {
    const schema = noteMetaJsonSchema() as { properties?: Record<string, unknown>; required?: string[] };
    expect(schema.properties).toHaveProperty('id');
    expect(schema.required).toEqual(
      expect.arrayContaining(['id', 'type', 'title', 'status', 'tier', 'created', 'updated', 'created_by', 'updated_by', 'source']),
    );
  });
});
