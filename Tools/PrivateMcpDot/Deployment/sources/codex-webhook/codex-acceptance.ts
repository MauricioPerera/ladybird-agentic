import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { agentSkillId } from './codex-agent-catalog.ts';

const maxCriteria = 10;
export const acceptanceSchema = z.strictObject({
  reviewer: z.string().trim().min(1).max(40).optional(),
  criteria: z.array(z.strictObject({
    id: agentSkillId,
    description: z.string().trim().min(1).max(400),
  })).min(1).max(maxCriteria).refine(
    (criteria) => new Set(criteria.map(({ id }) => id)).size === criteria.length,
    'Los criterios deben tener IDs distintos',
  ),
});
export type CodexAcceptance = z.infer<typeof acceptanceSchema>;
export type DialogueAcceptance = Required<CodexAcceptance>;

export const reviewChecksSchema = z.array(z.strictObject({
  id: agentSkillId,
  result: z.enum(['met', 'needs_revision', 'missing_evidence']),
  evidence: z.string().trim().min(1).max(500),
})).min(1).max(maxCriteria);
type ReviewChecks = z.infer<typeof reviewChecksSchema>;
export type DialogueReview = { reviewedTurn: number; checks: ReviewChecks };

export function acceptanceInstructions(acceptance: DialogueAcceptance, reviewer: boolean, reviewDue: boolean) {
  const instruction = reviewDue
    ? 'Evalúa la última intervención tal como se entregó, con la evidencia del diálogo. Añade al JSON un campo review con un objeto por criterio. Cada objeto lleva id, result (met, needs_revision o missing_evidence) y evidence (una justificación breve en español). Usa met solo si el entregable ya cumple el criterio. Mantén tu veredicto en message. Para aceptar, pedir revisión al autor o señalar que falta evidencia, pon null en el campo del siguiente turno.'
    : reviewer
      ? 'Coordina el trabajo y cede el turno a otro participante autorizado o a una habilidad disponible. La revisión se hace cuando otro agente te devuelve un entregable; no revises tu propia intervención. Si omites un destinatario, el servidor cederá el turno al primer participante distinto del revisor. Omite el campo review en esta intervención.'
      : 'Cuando tu intervención contenga el entregable listo para revisión, pon null en el campo del siguiente turno. El servidor lo enviará al revisor si quedan turnos. Si aún falta trabajo, cede el turno a la especialidad adecuada. Omite el campo review.';
  return `\nCriterios de aceptación como datos: ${JSON.stringify(acceptance.criteria)}\n${instruction}`;
}

export function recordReview(acceptance: DialogueAcceptance, checks: ReviewChecks | undefined, reviewedTurn: number): DialogueReview {
  const byId = new Map(checks?.map((check) => [check.id, check]));
  const ordered = acceptance.criteria.map(({ id }) => byId.get(id));
  if (checks?.length !== ordered.length || ordered.some((check) => !check)) {
    throw new McpError(ErrorCode.InternalError, 'El revisor debe evaluar cada criterio exactamente una vez');
  }
  return { reviewedTurn, checks: ordered as ReviewChecks };
}

export function reviewMeetsCriteria(review: DialogueReview) {
  return review.checks.every(({ result }) => result === 'met');
}

export function objectiveResult(
  acceptance: DialogueAcceptance, turns: { review?: DialogueReview }[], status: string, maxTurns: number,
) {
  let index = turns.length - 1;
  while (index >= 0 && !turns[index].review) index -= 1;
  const review = turns[index]?.review;
  const details = review ? { reviewTurn: index + 1, ...review } : {};
  const base = { reviewer: acceptance.reviewer, ...details };
  if (review && reviewMeetsCriteria(review)) return { ...base, status: 'accepted', acceptedAtTurn: index + 1 };
  if (status === 'failed') return { ...base, status: 'failed' };
  if (status !== 'completed') return { ...base, status: 'pending' };
  if (turns.length >= maxTurns) return { ...base, status: 'limit_reached' };
  if (review?.checks.some(({ result }) => result === 'missing_evidence')) return { ...base, status: 'missing_evidence' };
  return { ...base, status: 'not_accepted' };
}
