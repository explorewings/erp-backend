import { sql, type SQL } from 'drizzle-orm';
import { bookings, clients } from '../schema';

export type ClientAccessActor = { id: string; role: string };

/** Super roles retain full access; other roles see clients they created or work on. */
export function clientVisibilityCondition(user: ClientAccessActor): SQL | undefined {
  if (user.role === 'superadmin' || user.role === 'superuser') return undefined;
  return sql`(
    ${clients.createdBy} = ${user.id}::uuid
    OR EXISTS (
      SELECT 1 FROM crm_deals d
      WHERE d.client_id = ${clients.id} AND d.assigned_user_id = ${user.id}::uuid
    )
    OR EXISTS (
      SELECT 1 FROM ${bookings} b
      WHERE b.client_id = ${clients.id} AND b.assigned_user_id = ${user.id}::uuid
    )
  )`;
}
