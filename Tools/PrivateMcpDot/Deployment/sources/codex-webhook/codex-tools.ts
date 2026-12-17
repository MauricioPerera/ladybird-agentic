import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { agentSkillId } from './codex-agent-catalog.ts';
import { acceptanceSchema, type CodexAcceptance } from './codex-acceptance.ts';

export type CodexParticipant = { name: string; conversationId: string };
export type CodexDirectedTurn = { from: string; to: string };
export type CodexHandoff = { start?: string; maxTurns?: number; discoverBySkill?: boolean };
export const maxHandoffTurns = 60;
const dialogueRunId = z.string().regex(/^run_[0-9a-f-]{36}$/);
const dialogueTurnLimit = z.number().int().min(2).max(maxHandoffTurns);
const dialogueResumeSchema = z.strictObject({ runId: dialogueRunId, maxTurns: dialogueTurnLimit });
export type CodexDialogueResume = z.infer<typeof dialogueResumeSchema>;
export type CodexDialogue = {
  participants?: CodexParticipant[]; alfaConversationId?: string; betaConversationId?: string;
  directed?: CodexDirectedTurn; handoff?: CodexHandoff; acceptance?: CodexAcceptance; topic?: string; requestId?: string;
  resume?: CodexDialogueResume;
};

export type CodexConversations = {
  send(owner: string, args: { message: string; conversationId?: string }): Record<string, unknown> | Promise<Record<string, unknown>>;
  result(owner: string, args: { runId: string }): Record<string, unknown> | Promise<Record<string, unknown>>;
  agents?(owner: string, args: { skill?: string }): Record<string, unknown> | Promise<Record<string, unknown>>;
  dialogue?(owner: string, args: CodexDialogue): Record<string, unknown> | Promise<Record<string, unknown>>;
};

export function registerCodexTools(
  mcp: McpServer,
  accountIdFromAuth: (auth: AuthInfo) => string | undefined,
  conversations: CodexConversations,
) {
  function ownerFor(auth: AuthInfo | undefined) {
    const owner = auth && accountIdFromAuth(auth);
    if (!owner) throw new McpError(ErrorCode.InvalidRequest, 'Cuenta autenticada requerida');
    return owner;
  }

  mcp.registerTool('codex_send', {
    description: 'Envía un mensaje a Codex en el VPS. Omite conversationId para comenzar una conversación.',
    inputSchema: { message: z.string().trim().min(1).max(8000), conversationId: z.uuid().optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async (args, ctx) => toolResult(await conversations.send(ownerFor(ctx.authInfo), args)));

  mcp.registerTool('codex_result', {
    description: 'Consulta por runId el estado y la respuesta de un turno o la transcripción de un diálogo.',
    inputSchema: { runId: dialogueRunId },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async (args, ctx) => toolResult(await conversations.result(ownerFor(ctx.authInfo), args)));

  const { agents } = conversations;
  if (agents) {
    mcp.registerTool('codex_agents', {
      description: 'Consulta el catálogo privado de Agent Cards. Filtra por ID de habilidad o etiqueta si se proporciona skill.',
      inputSchema: { skill: agentSkillId.optional() },
      annotations: { readOnlyHint: true, openWorldHint: false },
    }, async (args, ctx) => toolResult(await agents(ownerFor(ctx.authInfo), args)));
  }

  const { dialogue } = conversations;
  if (dialogue) {
    mcp.registerTool('codex_dialogue', {
      description: 'Encola o reanuda un diálogo. Usa handoff.discoverBySkill para elegir habilidades del catálogo y acceptance para revisar el entregable. Si el objetivo quedó en limit_reached, envía solo resume con su runId y un maxTurns mayor. Consulta el resultado por runId.',
      inputSchema: {
        participants: z.array(z.object({
          name: z.string().trim().min(1).max(40),
          conversationId: z.uuid(),
        })).min(2).optional(),
        directed: z.object({ from: z.string().trim().min(1).max(40), to: z.string().trim().min(1).max(40) }).optional(),
        handoff: z.object({
          start: z.string().trim().min(1).max(40).optional().describe('Primer agente. Obligatorio al descubrir por habilidad.'),
          maxTurns: dialogueTurnLimit.optional().describe('Límite total de turnos. Por defecto, 6.'),
          discoverBySkill: z.boolean().optional().describe('Usa el catálogo privado. Omite participants y los IDs de conversación.'),
        }).optional().describe('Activa la elección del siguiente agente. No se combina con directed.'),
        acceptance: acceptanceSchema.optional().describe('Criterios de aceptación en modo handoff. El revisor predeterminado es el agente que inicia: coordina, recibe una entrega de otro participante y la revisa. Reserva al menos 3 turnos para ese recorrido; si el límite es insuficiente, reanuda limit_reached con un maxTurns mayor.'),
        alfaConversationId: z.uuid().optional(), betaConversationId: z.uuid().optional(),
        topic: z.string().trim().min(1).max(1000).optional().describe('Obligatorio al iniciar un diálogo.'),
        requestId: z.uuid().optional().describe('Clave de idempotencia para iniciar un diálogo.'),
        resume: dialogueResumeSchema.optional().describe('Reabre un objetivo agotado con un nuevo límite total, conservando el runId y la transcripción.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async (args, ctx) => toolResult(await dialogue(ownerFor(ctx.authInfo), args)));
  }
}

function toolResult(data: Record<string, unknown>) {
  return { structuredContent: data, content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}
