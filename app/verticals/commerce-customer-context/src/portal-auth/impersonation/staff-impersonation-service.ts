import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { StaffSessionOperation } from '../../../shared/domain/acting-as-customer.ts';
import type { StaffImpersonationView } from '../../../shared/domain/customer-impersonation.ts';
import type { StaffAttempt, StaffRequestClient } from '../audit/audit-contracts.ts';
import type { StaffImpersonationEndReason } from './staff-impersonation-tables.ts';
import type { StaffImpersonationUnavailable } from './staff-impersonation-unavailable.ts';

export interface StaffImpersonationStart {
  readonly actionInvocationId: string;
  readonly client: StaffRequestClient;
  readonly customerPrincipalId: string;
  readonly handoffDigest: string;
  readonly legalEntityId: string;
  readonly providerSubjectId: string;
  readonly reason: string;
  readonly staffName: string;
  readonly staffPrincipalId: string;
  /** The staff sign-in the start was made in. */
  readonly staffSessionRef: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
  readonly testOrders: boolean;
}

/** The one shop a request comes from or a code was made for. */
export interface StaffShop {
  readonly legalEntityId: string;
  readonly storefrontAppId: string;
  readonly tenantId: string;
}

/** What the right of one staff session rests on, as its record states it. */
export interface StaffImpersonationBasis extends StaffShop {
  readonly sessionId: string;
  readonly staffPrincipalId: string;
  readonly staffSessionRef: string;
  readonly startedAt: Date;
}

/** A live staff session: what it rests on, and what it says about itself. */
export interface HeldStaffImpersonation {
  readonly basis: StaffImpersonationBasis;
  readonly view: StaffImpersonationView;
}

export interface StaffRefusal {
  readonly attempt?: StaffAttempt;
  readonly client?: StaffRequestClient;
  readonly code: string;
  readonly operation?: string;
  /** The refused session's published reference, when the attempt names one. */
  readonly sessionRef?: string;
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
  /** Makes the code of a recorded start usable. Answers false for one that ended or never was. */
  readonly arm: (impersonationId: string) => Effect.Effect<boolean, StaffImpersonationUnavailable>;
  /** Ends the session at once and for good. Answers false when it already ended. */
  readonly end: (
    sessionId: string,
    reason: StaffImpersonationEndReason,
    client?: StaffRequestClient,
  ) => Effect.Effect<boolean, StaffImpersonationUnavailable>;
  /** Ends every session still open, for an operator who switched the feature off. Answers how many. */
  readonly endAll: (reason: StaffImpersonationEndReason) => Effect.Effect<number, StaffImpersonationUnavailable>;
  /** The live impersonation of a session in exactly this shop; none once it ended or expired, or for another shop. */
  readonly held: (
    sessionId: string,
    shop: StaffShop,
  ) => Effect.Effect<Option.Option<HeldStaffImpersonation>, StaffImpersonationUnavailable>;
  /** The same by the Tenant alone, for a verifier that is told no shop. */
  readonly heldInTenant: (
    sessionId: string,
    tenantId: string,
  ) => Effect.Effect<Option.Option<HeldStaffImpersonation>, StaffImpersonationUnavailable>;
  readonly list: (company: {
    readonly legalEntityId: string;
    readonly tenantId: string;
  }) => Effect.Effect<readonly StaffImpersonationRecord[], StaffImpersonationUnavailable>;
  /** Redeems the one-time code once, in its own shop: creates the portal session and answers its private token. */
  readonly open: (
    handoffDigest: string,
    shop: StaffShop,
    client: StaffRequestClient,
  ) => Effect.Effect<
    Option.Option<{ readonly expiresAt: Date; readonly token: string }>,
    StaffImpersonationUnavailable
  >;
  /** Records one read or change of the session, before it happens, under the customer and the staff member. */
  readonly recordOperation: (input: {
    readonly client: StaffRequestClient;
    /** The request's correlation, under which Core records the owner's change; a change always has one. */
    readonly coreRequestRef: string | undefined;
    readonly operation: StaffSessionOperation;
    readonly providerSubjectId: string;
    readonly sessionRef: string;
  }) => Effect.Effect<void, StaffImpersonationUnavailable>;
  /** The start a code redeemable in this shop belongs to, without redeeming it; none for any other code. */
  readonly redeemable: (
    handoffDigest: string,
    shop: StaffShop,
  ) => Effect.Effect<Option.Option<StaffImpersonationBasis>, StaffImpersonationUnavailable>;
  /** Records a refused attempt on its own, so no failure of the refused work takes the record with it. */
  readonly refuse: (refusal: StaffRefusal) => Effect.Effect<void, StaffImpersonationUnavailable>;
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
