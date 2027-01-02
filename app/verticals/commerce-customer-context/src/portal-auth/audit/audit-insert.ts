import { sql } from 'drizzle-orm';

import { staffImpersonationSessionIdOf } from '../../../shared/domain/customer-impersonation.ts';
import { staffImpersonation } from '../impersonation/staff-impersonation-tables.ts';
import type { CommercePortalAuthAuditEvent } from './audit-contracts.ts';
import { commercePortalAuthAuditRow } from './audit-mapping.ts';

/**
 * The values of one audit insert. A row of a staff impersonation session also names the staff member, looked up by the
 * insert in the realm's impersonation record: no writer can forget it and no caller can state another one.
 */
export const commercePortalAuthAuditInsert = (event: CommercePortalAuthAuditEvent) => {
  const row = commercePortalAuthAuditRow(event);
  const sessionId = event.sessionRef === undefined ? undefined : staffImpersonationSessionIdOf(event.sessionRef);
  return sessionId === undefined
    ? row
    : {
        ...row,
        actingStaffPrincipalId: sql<string>`(select ${staffImpersonation.staffPrincipalId} from ${staffImpersonation} where ${staffImpersonation.sessionId} = ${sessionId})`,
      };
};
