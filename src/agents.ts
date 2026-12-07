import { z } from 'zod';

export const AGENT_IDS = [
  'claude-chat',
  'claude-code',
  'chatgpt',
  'gemini',
  'opencode',
] as const;

export type AgentId = (typeof AGENT_IDS)[number];
export type ActorId = AgentId | 'owner' | 'gateway';

export const AgentIdSchema = z.enum(AGENT_IDS);
export const ActorIdSchema = z.union([AgentIdSchema, z.literal('owner'), z.literal('gateway')]);
