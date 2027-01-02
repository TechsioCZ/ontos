import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { StaffImpersonationView } from '../../../shared/domain/customer-impersonation.ts';
import type { StaffImpersonationUnavailable } from './staff-impersonation-unavailable.ts';

export interface StaffImpersonationStart {
  readonly actionInvocationId: string;
  readonly customerPrincipalId: string;
  readonly handoffDigest: string;
  readonly legalEntityId: string;
  readonly providerSubjectId: string;
  readonly reason: string;
  readonly staffName: string;
  readonly staffPrincipalId: string;
  readonly tenantId: string;
  readonly testOrders: boolean;
}

export interface StaffImpersonationAccount {
  readonly email: string;
  readonly name: string;
  readonly providerSubjectId: string;
  /** Whether the customer could sign in now: a verified address and no ban. Only such an account is impersonated. */
  readonly usable: boolean;
}

export interface StaffImpersonationWrite {
  readonly occurredAt: Date;
  readonly operation: string;
}

export interface StaffImpersonationRecord {
  readonly customerName: string;
  readonly customerPrincipalId: string;
  readonly endedAt: Date | null;
  readonly endReason: string | null;
  readonly expiresAt: Date;
  readonly impersonationId: string;
  readonly openedAt: Date | null;
  readonly reason: string;
  readonly staffName: string;
  readonly staffPrincipalId: string;
  readonly startedAt: Date;
  readonly testOrders: boolean;
  /** What was changed in the session, oldest first. */
  readonly writes: readonly StaffImpersonationWrite[];
}

/** The realm's own record of staff acting as customers, and the sessions that come from it. */
export interface StaffImpersonationStore {
  /** The portal accounts of these provider subjects; a subject the realm does not know is left out. */
  readonly accounts: (
    providerSubjectIds: readonly string[],
  ) => Effect.Effect<readonly StaffImpersonationAccount[], StaffImpersonationUnavailable>;
  /** Ends the session at once and for good. Answers false when it already ended. */
  readonly end: (sessionId: string) => Effect.Effect<boolean, StaffImpersonationUnavailable>;
  /** The live impersonation of a session; none once it ended or expired. */
  readonly find: (
    sessionId: string,
  ) => Effect.Effect<Option.Option<StaffImpersonationView>, StaffImpersonationUnavailable>;
  readonly list: (company: {
    readonly legalEntityId: string;
    readonly tenantId: string;
  }) => Effect.Effect<readonly StaffImpersonationRecord[], StaffImpersonationUnavailable>;
  /** Redeems the one-time code once: creates the portal session and answers its private token. */
  readonly open: (
    handoffDigest: string,
  ) => Effect.Effect<
    Option.Option<{ readonly expiresAt: Date; readonly token: string }>,
    StaffImpersonationUnavailable
  >;
  /** Records one change made in the session, before it is made, under the customer and the staff member. */
  readonly recordWrite: (input: {
    readonly operation: string;
    readonly providerSubjectId: string;
    readonly sessionRef: string;
  }) => Effect.Effect<void, StaffImpersonationUnavailable>;
  /** Records the expiry of every session whose time is up. */
  readonly settleExpired: Effect.Effect<void, StaffImpersonationUnavailable>;
  /** Records the start; none when the account cannot be acted for. */
  readonly start: (input: StaffImpersonationStart) => Effect.Effect<
    Option.Option<{
      readonly customerName: string;
      readonly expiresAt: Date;
      readonly impersonationId: string;
    }>,
    StaffImpersonationUnavailable
  >;
}

export class StaffImpersonations extends Context.Service<StaffImpersonations, StaffImpersonationStore>()(
  '@app/commerce-customer-context/portal-auth/impersonation/staff-impersonation-service/StaffImpersonations',
) {}
