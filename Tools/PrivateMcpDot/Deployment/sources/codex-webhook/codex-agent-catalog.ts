import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

export const agentSkillId = z.string().trim().max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const agentSkillSchema = z.strictObject({
  id: agentSkillId,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(400),
  tags: z.array(agentSkillId).max(12),
});
export const agentCardSchema = z.strictObject({
  name: z.string().trim().regex(/^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,39}$/u),
  description: z.string().trim().min(1).max(400),
  version: z.string().trim().min(1).max(30),
  skills: z.array(agentSkillSchema).min(1).max(20)
    .refine((skills) => new Set(skills.map(({ id }) => id)).size === skills.length),
});
export type AgentCard = z.infer<typeof agentCardSchema>;
export type BoundAgentCard = AgentCard & { conversationId: string };

export function createAgentCatalog(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS codex_agent_cards (
    owner TEXT NOT NULL, conversation_id TEXT NOT NULL, card TEXT NOT NULL CHECK (json_valid(card)),
    PRIMARY KEY (owner, conversation_id)
  )`);
  const read = db.prepare(`SELECT conversation_id, card FROM codex_agent_cards
    WHERE owner = ? ORDER BY conversation_id`);
  return (owner: string): BoundAgentCard[] => read.all(owner).map(({ conversation_id, card }) => ({
    ...agentCardSchema.parse(JSON.parse(String(card))),
    conversationId: String(conversation_id),
  }));
}
