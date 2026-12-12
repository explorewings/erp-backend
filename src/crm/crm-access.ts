import type { AuthUser } from '../auth/auth.service';

export type CrmUser = AuthUser;

export function isSuperRole(role: string): boolean {
  return role === 'superadmin' || role === 'superuser';
}

/**
 * Who may see (and work inside) a pipeline:
 * superadmin/superuser, the pipeline's creator, or a user granted access.
 */
export function canViewPipeline(
  user: CrmUser,
  pipeline: { createdBy: string | null },
  hasGrant: boolean,
): boolean {
  return isSuperRole(user.role) || pipeline.createdBy === user.id || hasGrant;
}

/**
 * Who manages a pipeline: superadmin/superuser (any pipeline) and admins on it.
 * Managers see every deal and control the pipeline, its stages, its access
 * list, the assignment rule and tools, deal owners and transfers. Everyone
 * else (staff, even for a pipeline they created) works only with the deals
 * assigned to them. This is the single check behind all of that.
 */
export function canManagePipeline(
  user: CrmUser,
  pipeline: { createdBy: string | null },
  hasGrant: boolean,
): boolean {
  return isSuperRole(user.role) || (user.role === 'admin' && canViewPipeline(user, pipeline, hasGrant));
}

/** Staff work in pipelines made for them; they cannot create one. */
export function canCreatePipeline(user: CrmUser): boolean {
  return isSuperRole(user.role) || user.role === 'admin';
}

/** Other people add deals only where the deal they add becomes theirs. */
export function canAddDeals(canManage: boolean, pipeline: { dealAssignmentMethod: string }): boolean {
  return canManage || pipeline.dealAssignmentMethod === 'creator';
}
