import { OperationContextUnavailable, ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';
import type { Types } from 'effect';

import type {
  CustomerPortalAccountsRequest,
  CustomerPortalAccountsResponseSchema,
} from '../../shared/apis/customer-portal-accounts.ts';
import type { CustomerImpersonationSessionsResponse } from '../../shared/apis/customer-impersonation-sessions.ts';
import {
  ActingStorefrontAppIdSchema,
  ImpersonatedCustomerPrincipalIdSchema,
  ImpersonatingStaffPrincipalIdSchema,
  StaffImpersonationIdSchema,
} from '../../shared/domain/customer-impersonation.ts';
import { actingShopOf } from './customer-impersonation.service.ts';
import { customerPortalAccountsOf } from '../persistence/customer-portal-accounts-persistence.ts';
import { StaffImpersonations } from '../portal-auth/impersonation/staff-impersonation-service.ts';
import type {
  StaffImpersonationAccount,
  StaffImpersonationRecord,
  StaffImpersonationStore,
} from '../portal-auth/impersonation/staff-impersonation-service.ts';

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The customer accounts and sessions of the shop could not be read',
    }),
    'cause',
    { configurable: true, value: cause },
  );

type PortalAccountRow = Effect.Success<ReturnType<typeof customerPortalAccountsOf>>[number];
type PortalAccounts = (typeof CustomerPortalAccountsResponseSchema.Type)['accounts'];

export interface CustomerPortalAccountsServices {
  readonly accountsOf: (
    customer: CustomerPortalAccountsRequest,
  ) => Effect.Effect<PortalAccounts, ReadHandlerUnavailable>;
  /** The shop a staff member of this company may act in; none without one. */
  readonly shop: Effect.Effect<Option.Option<typeof ActingStorefrontAppIdSchema.Type>>;
}

const knownAccount = (known: readonly StaffImpersonationAccount[], row: PortalAccountRow): PortalAccounts => {
  const account = known.find(({ providerSubjectId }) => providerSubjectId === row.provider_subject_id);
  return account === undefined
    ? []
    : [
        {
          companyBuyer: row.company_buyer,
          email: account.email,
          name: account.name,
          principalId: ImpersonatedCustomerPrincipalIdSchema.make(row.principal_id),
          usable: account.usable,
        },
      ];
};

const readAccounts = Effect.fn('CustomerPortalAccounts.read')(function* readAccounts(
  transaction: ScopedTransactionExecutor,
  realm: StaffImpersonationStore,
  customer: CustomerPortalAccountsRequest,
) {
  const rows = yield* customerPortalAccountsOf(transaction, customer);
  const known = yield* realm.accounts(rows.map(({ provider_subject_id: subject }) => subject));
  return rows.flatMap((row) => knownAccount(known, row));
}, Effect.mapError(unavailable));

const decodeAppId = Schema.decodeUnknownOption(ActingStorefrontAppIdSchema);

export const customerPortalAccountsServices = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  StaffImpersonations.pipe(
    Effect.map((realm): CustomerPortalAccountsServices => ({
      accountsOf: (customer) => readAccounts(transaction, realm, customer),
      shop: actingShopOf(scope).pipe(
        Effect.map((shop) => shop.pipe(Option.flatMap(({ storefrontAppId }) => decodeAppId(storefrontAppId)))),
        Effect.orElseSucceed(() => Option.none()),
      ),
    })),
  );

type Session = CustomerImpersonationSessionsResponse['sessions'][number];

const stateOf = ({ endedAt, endReason, openedAt }: StaffImpersonationRecord): Session['state'] => {
  if (endedAt === null) {
    return 'ACTIVE';
  }
  if (endReason !== 'EXPIRED') {
    return endReason === 'ENDED' ? 'ENDED' : 'REVOKED';
  }
  return openedAt === null ? 'UNUSED' : 'EXPIRED';
};

const sessionOf = (record: StaffImpersonationRecord): Session => {
  const session: Types.Mutable<Session> = {
    customerName: record.customerName,
    customerPrincipalId: ImpersonatedCustomerPrincipalIdSchema.make(record.customerPrincipalId),
    expiresAt: DateTime.makeUnsafe(record.expiresAt),
    impersonationId: StaffImpersonationIdSchema.make(record.impersonationId),
    reason: record.reason,
    staffName: record.staffName,
    staffPrincipalId: ImpersonatingStaffPrincipalIdSchema.make(record.staffPrincipalId),
    startedAt: DateTime.makeUnsafe(record.startedAt),
    state: stateOf(record),
    testOrders: record.testOrders,
    writes: record.writes.map(({ occurredAt, operation }) => ({
      occurredAt: DateTime.makeUnsafe(occurredAt),
      operation,
    })),
  };
  if (record.openedAt !== null) {
    session.openedAt = DateTime.makeUnsafe(record.openedAt);
  }
  if (record.endedAt !== null) {
    session.endedAt = DateTime.makeUnsafe(record.endedAt);
  }
  return session;
};

export interface CustomerImpersonationSessionsServices {
  readonly sessions: Effect.Effect<readonly Session[], ReadHandlerUnavailable>;
}

export const customerImpersonationSessionsServices = Effect.fn('CustomerImpersonationSessions.services')(
  function* services(_transaction: ScopedTransactionExecutor, scope: OperationalScope) {
    const { legalEntityId, tenantId } = scope;
    if (legalEntityId === undefined) {
      return yield* new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'The sessions of staff acting as a customer belong to one company',
      });
    }
    const realm = yield* StaffImpersonations;
    return {
      sessions: realm.settleExpired.pipe(
        Effect.andThen(realm.list({ legalEntityId, tenantId })),
        Effect.map((records) => records.map(sessionOf)),
        Effect.mapError(unavailable),
      ),
    } satisfies CustomerImpersonationSessionsServices;
  },
);
