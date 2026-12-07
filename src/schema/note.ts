import { z } from 'zod';
import { ActorIdSchema } from '../agents.js';

export const NOTE_TYPES = [
  'identity',
  'preference',
  'decision',
  'project',
  'knowledge',
  'memory',
  'agent',
  'daily',
  'inbox',
  'proposal',
] as const;
export const NOTE_STATUSES = ['draft', 'proposed', 'approved', 'rejected', 'superseded', 'archived'] as const;
export const TIERS = ['auto', 'canonical'] as const;
export const SENSITIVITIES = ['normal', 'private', 'secret'] as const;

export const NoteTypeSchema = z.enum(NOTE_TYPES);
export const NoteStatusSchema = z.enum(NOTE_STATUSES);
export const TierSchema = z.enum(TIERS);
export const SensitivitySchema = z.enum(SENSITIVITIES);

export type NoteType = z.infer<typeof NoteTypeSchema>;
export type NoteStatus = z.infer<typeof NoteStatusSchema>;
export type Tier = z.infer<typeof TierSchema>;
export type Sensitivity = z.infer<typeof SensitivitySchema>;

const NOTE_ID_PATTERN = /^mem-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NoteIdSchema = z.string().regex(NOTE_ID_PATTERN, 'must look like mem-<uuid>');
const DateTimeSchema = z.iso.datetime({ offset: true });

const CANONICAL_ONLY_TYPES: readonly NoteType[] = ['identity', 'preference', 'decision'];

export const NoteMetaSchema = z
  .looseObject({
    id: NoteIdSchema,
    type: NoteTypeSchema,
    title: z.string(),
    status: NoteStatusSchema,
    tier: TierSchema,
    created: DateTimeSchema,
    updated: DateTimeSchema,
    created_by: ActorIdSchema,
    updated_by: ActorIdSchema,
    source: z.string().min(1),
    tags: z.array(z.string()).default([]),
    links: z.array(z.string()).default([]),
    supersedes: NoteIdSchema.optional(),
    confidence: z.number().min(0).max(1).optional(),
    subject: z.string().optional(),
    attribute: z.string().optional(),
    expires: DateTimeSchema.optional(),
    sensitivity: SensitivitySchema.optional(),
  })
  .superRefine((meta, ctx) => {
    if (CANONICAL_ONLY_TYPES.includes(meta.type) && meta.tier !== 'canonical') {
      ctx.addIssue({
        code: 'custom',
        path: ['tier'],
        message: `notes of type '${meta.type}' require tier 'canonical'`,
      });
    }
  })
  .transform((meta) => ({
    ...meta,
    sensitivity: meta.sensitivity ?? (meta.type === 'identity' ? 'private' : 'normal'),
  }));

export type NoteMeta = z.output<typeof NoteMetaSchema>;

export interface MetadataIssue {
  path: string;
  message: string;
}

export class MetadataError extends Error {
  readonly issues: MetadataIssue[];

  constructor(issues: MetadataIssue[]) {
    const first = issues[0];
    super(first ? `Invalid note metadata: ${first.path || '(root)'}: ${first.message}` : 'Invalid note metadata');
    this.name = 'MetadataError';
    this.issues = issues;
  }
}

export function parseNoteMeta(input: unknown): NoteMeta {
  const result = NoteMetaSchema.safeParse(input);
  if (result.success) return result.data;
  throw new MetadataError(
    result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
  );
}

export function noteMetaJsonSchema(): object {
  return z.toJSONSchema(NoteMetaSchema, { io: 'input', unrepresentable: 'any' });
}
