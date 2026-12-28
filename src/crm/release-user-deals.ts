import { eq, inArray, or, sql } from 'drizzle-orm';
import { followDealOwners } from '../bookings/booking-deal-owner';
import { logClientActivities } from '../clients/client-activity';
import { crmDeals, crmPipelines, crmPipelineUsers } from '../schema';
import type { CrmTx } from './crm-assignment.service';
import { logPipelineActivities, PipelineActivityEntry } from './pipeline-activity';

/**
 * Unassigns every deal a user owns, in every pipeline, when their account is
 * deleted or deactivated. Pipelines whose Single user rule pointed at them
 * fall back to Manual. Call it first in the transaction that changes the user:
 * it locks their pipelines, so nobody can assign them a deal meanwhile.
 */
export async function releaseUserDeals(
  tx: CrmTx,
  user: { id: string; username: string },
  actor: { id: string; username: string },
  reason: 'user_deleted' | 'user_deactivated',
) {
  await tx
    .select({ id: crmPipelines.id })
    .from(crmPipelines)
    .where(
      or(
        eq(crmPipelines.createdBy, user.id),
        eq(crmPipelines.dealAssignmentUserId, user.id),
        inArray(
          crmPipelines.id,
          tx
            .select({ id: crmPipelineUsers.pipelineId })
            .from(crmPipelineUsers)
            .where(eq(crmPipelineUsers.userId, user.id)),
        ),
      ),
    )
    .orderBy(crmPipelines.id)
    .for('update');

  const deals = await tx
    .select({
      id: crmDeals.id,
      clientId: crmDeals.clientId,
      pipelineId: crmDeals.pipelineId,
      pipelineName: crmPipelines.name,
    })
    .from(crmDeals)
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmDeals.pipelineId))
    .where(eq(crmDeals.assignedUserId, user.id));
  await logClientActivities(
    tx,
    deals.map((deal) => ({
      clientId: deal.clientId,
      dealId: deal.id,
      actorId: actor.id,
      action: 'assignment_changed' as const,
      meta: {
        pipelineId: deal.pipelineId,
        pipelineName: deal.pipelineName,
        fromUserId: user.id,
        fromUsername: user.username,
        toUserId: null,
        reason,
      },
    })),
  );
  await tx
    .update(crmDeals)
    .set({ assignedUserId: null, assignmentSource: null, updatedAt: new Date() })
    .where(eq(crmDeals.assignedUserId, user.id));
  await followDealOwners(tx, deals.map((deal) => deal.id), actor.id, reason);
  const reset = await tx
    .update(crmPipelines)
    .set({ dealAssignmentMethod: 'manual', dealAssignmentUserId: null, updatedAt: new Date() })
    .where(eq(crmPipelines.dealAssignmentUserId, user.id))
    .returning({ id: crmPipelines.id });

  // One pipeline history row per pipeline this touched.
  const countByPipeline = new Map<number, number>();
  for (const { pipelineId } of deals) countByPipeline.set(pipelineId, (countByPipeline.get(pipelineId) ?? 0) + 1);
  const resetIds = new Set(reset.map((row) => row.id));
  const entries: PipelineActivityEntry[] = [
    ...[...resetIds].map((pipelineId) => ({
      pipelineId,
      action: 'rule_auto_changed' as const,
      actor,
      meta: {
        fromMethod: 'single_user',
        toMethod: 'manual',
        userId: user.id,
        username: user.username,
        reason,
        dealsUnassigned: countByPipeline.get(pipelineId) ?? 0,
      },
    })),
    ...[...countByPipeline]
      .filter(([pipelineId]) => !resetIds.has(pipelineId))
      .map(([pipelineId, count]) => ({
        pipelineId,
        action: 'deals_unassigned' as const,
        actor,
        meta: { source: null, userId: user.id, username: user.username, count, reason },
      })),
  ];
  await logPipelineActivities(tx, entries);
}

/** How many deals the user owns, and in how many pipelines, for the warning shown first. */
export async function countUserDeals(db: Pick<CrmTx, 'select'>, userId: string) {
  const [row] = await db
    .select({
      dealCount: sql<number>`count(*)::int`,
      pipelineCount: sql<number>`count(DISTINCT ${crmDeals.pipelineId})::int`,
    })
    .from(crmDeals)
    .where(eq(crmDeals.assignedUserId, userId));
  return { dealCount: row?.dealCount ?? 0, pipelineCount: row?.pipelineCount ?? 0 };
}
