import { sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

import { staffImpersonationSessionIdOf } from '../../../shared/domain/customer-impersonation.ts';
import { staffImpersonation } from '../impersonation/staff-impersonation-tables.ts';
import type { CommercePortalAuthAuditEvent, StaffAttempt, StaffRequestClient } from './audit-contracts.ts';
import { commercePortalAuthAuditRow } from './audit-mapping.ts';

/** One column of the impersonation record a session belongs to, read by the insert itself. */
const recordOf = (sessionId: string) => (column: AnyPgColumn) =>
  sql<string>`(select ${column} from ${staffImpersonation} where ${staffImpersonation.sessionId} = ${sessionId})`;

const UNKNOWN_ATTEMPT = {
  customerPrincipalId: null,
  legalEntityId: null,
  reason: null,
  staffPrincipalId: null,
  staffSessionRef: null,
  storefrontAppId: null,
  tenantId: null,
} as const satisfies Record<keyof StaffAttempt, null>;
const UNKNOWN_CLIENT: StaffRequestClient = { deviceId: null, ip: null, userAgent: null };

/** What a staff row states of itself: the client and, for an attempt that has no session, the facts known of it. */
const statedStaffColumns = (staff: NonNullable<CommercePortalAuthAuditEvent['staff']>) => {
  const { staffPrincipalId, ...attempt } = { ...UNKNOWN_ATTEMPT, ...staff.attempt };
  return {
    ...(staff.client ?? UNKNOWN_CLIENT),
    ...attempt,
    actingStaffPrincipalId: staffPrincipalId,
    correlationId: staff.coreRequestRef,
    refusalCode: staff.refusalCode,
  };
};

/**
 * The values of one audit insert. A row of a staff impersonation session also names the staff member, the staff sign-in,
 * the customer, the shop and the reason, looked up by the insert in the realm's impersonation record: no writer can
 * forget them and no caller can state others.
 */
export const commercePortalAuthAuditInsert = (event: CommercePortalAuthAuditEvent) => {
  const ordinary = commercePortalAuthAuditRow(event);
  const row = event.staff === undefined ? ordinary : { ...ordinary, ...statedStaffColumns(event.staff) };
  const sessionId = event.sessionRef === undefined ? undefined : staffImpersonationSessionIdOf(event.sessionRef);
  if (sessionId === undefined) {
    return row;
  }
  const recorded = recordOf(sessionId);
  return {
    ...row,
    actingStaffPrincipalId: recorded(staffImpersonation.staffPrincipalId),
    customerPrincipalId: recorded(staffImpersonation.customerPrincipalId),
    legalEntityId: recorded(staffImpersonation.legalEntityId),
    reason: recorded(staffImpersonation.reason),
    staffSessionRef: recorded(staffImpersonation.staffSessionRef),
    storefrontAppId: recorded(staffImpersonation.storefrontAppId),
    tenantId: recorded(staffImpersonation.tenantId),
  };
};
