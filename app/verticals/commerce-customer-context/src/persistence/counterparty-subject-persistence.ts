import { defineScopedRoutine, ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { PortalCounterpartySubjectsResponseSchema } from '../../shared/apis/portal-counterparty-subjects.ts';
import type { PortalCounterpartySubjectsResponse } from '../../shared/apis/portal-counterparty-subjects.ts';
import { CounterpartyRefSchema } from '../../shared/domain/access-contract.ts';
import {
  COUNTERPARTY_CART_READ_PERMISSION,
  CounterpartyPermissionCodeSchema,
} from '../../shared/domain/permission-catalog.ts';
import { CommerceCustomerProfileStateSchema } from '../../shared/domain/profile-contracts.ts';
import { CounterpartyPurchasingProfileRefSchema } from '../../shared/resources/counterparty-purchasing-profile.ts';
import type { PortalCounterpartySubjectsServices } from '../api/portal-counterparty-subjects.read.ts';
import { marketUnverifiableBecause } from '../services/purchase-purpose-market.ts';
import type { CounterpartyPurchasingProfileLookup } from '../services/purchase-purpose-market.ts';

const listPrincipalCounterpartiesRoutine = defineScopedRoutine({
  name: 'list_counterparty_portal_principal_subjects',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, payload: Schema.Unknown }),
  routineKey: 'counterparty-access.list-principal-subjects',
  schema: 'commerce_customer_context',
});

const PayloadSchema = Schema.Struct({
  counterparties: Schema.Array(
    Schema.Struct({
      counterpartyId: CounterpartyRefSchema.fields.resourceId,
      permissions: Schema.Array(CounterpartyPermissionCodeSchema),
      profileId: CounterpartyPurchasingProfileRefSchema.fields.resourceId,
      state: CommerceCustomerProfileStateSchema,
    }),
  ),
});

const unavailable = (source: string) =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: `The Counterparties of the Principal cannot be verified (${source})`,
  });

const subjectsOf = (
  tenantId: string,
  { counterparties }: typeof PayloadSchema.Type,
): Effect.Effect<PortalCounterpartySubjectsResponse, ReadHandlerUnavailable> =>
  Schema.decodeUnknownEffect(PortalCounterpartySubjectsResponseSchema)({
    _tag: 'COUNTERPARTY_SUBJECTS_AVAILABLE',
    counterparties: counterparties.map(({ counterpartyId, permissions: held, profileId, state }) => {
      // The consumer's vocabulary has no Cart permission; the purchase-purpose context reads it separately.
      const permissions = held.filter((code) => code !== COUNTERPARTY_CART_READ_PERMISSION);
      const subject = {
        counterpartyRef: {
          moduleId: 'party.registry',
          resourceId: counterpartyId,
          resourceType: 'party.registry.counterparty',
          tenantId,
        },
        permissions,
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: profileId,
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
          tenantId,
        },
      };
      return permissions.includes('counterparty.profile.read') ? { ...subject, state } : subject;
    }),
  }).pipe(Effect.mapError((failure) => unavailable(failure._tag)));

/** The owner's rows of the Principal; none while any of its profiles is under reconciliation. */
type CounterpartyRows = Effect.Effect<Option.Option<typeof PayloadSchema.Type>, ReadHandlerUnavailable>;

const principalCounterpartyRows = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  principalId: string,
  storefrontId: string | undefined,
): CounterpartyRows =>
  transaction.invoke(listPrincipalCounterpartiesRoutine, [principalId, storefrontId ?? null]).pipe(
    Effect.mapError((failure) => unavailable(failure._tag)),
    Effect.flatMap(([row]): CounterpartyRows => {
      if (row?.outcome === 'PRINCIPAL_COUNTERPARTIES_RECONCILIATION_REQUIRED') {
        return Effect.succeed(Option.none());
      }
      return row?.outcome === 'PRINCIPAL_COUNTERPARTIES_AVAILABLE' && Schema.is(PayloadSchema)(row.payload)
        ? Effect.succeed(Option.some(row.payload))
        : Effect.fail(unavailable('projection'));
    }),
  );

const profileIdOf = (rows: Option.Option<typeof PayloadSchema.Type>, counterpartyResourceId: string) =>
  Option.flatMapNullishOr(
    rows,
    ({ counterparties }) => counterparties.find((entry) => entry.counterpartyId === counterpartyResourceId)?.profileId,
  );

/**
 * The Purchasing Profile id of a Counterparty the given Principal holds, as the owner's own rows state it. A Principal
 * that does not hold the Counterparty, or whose profiles are under reconciliation, has none; an owner that cannot
 * answer is unavailable.
 */
export const counterpartyPurchasingProfileLookupForTransaction =
  (
    transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
    scope: OperationalScope,
  ): CounterpartyPurchasingProfileLookup =>
  ({ counterpartyResourceId, principalId }) =>
    principalCounterpartyRows(transaction, principalId, scope.trustedStorefrontId).pipe(
      Effect.mapError(marketUnverifiableBecause),
      Effect.map((rows) => profileIdOf(rows, counterpartyResourceId)),
    );

const reconciliationRequired: PortalCounterpartySubjectsResponse = {
  _tag: 'COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED',
};

/** The Counterparties one Principal may act for in the scoped company, narrowed by the trusted Storefront alone. */
export const readPrincipalCounterpartySubjects = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  tenantId: string,
  principalId: string,
  storefrontId: string | undefined,
) =>
  principalCounterpartyRows(transaction, principalId, storefrontId).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(reconciliationRequired),
        onSome: (payload) => subjectsOf(tenantId, payload),
      }),
    ),
  );

/** The Counterparties of the verified Principal in the scoped company, narrowed by the trusted Storefront alone. */
export const counterpartySubjectServicesForTransaction = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  scope: OperationalScope,
): PortalCounterpartySubjectsServices => ({
  readSubjects: () =>
    readPrincipalCounterpartySubjects(transaction, scope.tenantId, scope.principalId, scope.trustedStorefrontId),
});

export interface CounterpartyCartAuthority {
  readonly counterpartyId: string;
  readonly permissions: readonly string[];
  readonly state: typeof CommerceCustomerProfileStateSchema.Type;
}

/**
 * What the Principal holds on each Counterparty for the Cart (#1933), straight from the owner record. It is a separate
 * in-process read because the portal subject answer is typed by the Storefront API's closed Permission vocabulary,
 * which does not name `counterparty.cart.read`.
 */
export interface CounterpartyCartAuthorityServices {
  readonly readCartAuthority: () => Effect.Effect<
    | { readonly _tag: 'CART_AUTHORITY_AVAILABLE'; readonly counterparties: readonly CounterpartyCartAuthority[] }
    | { readonly _tag: 'CART_AUTHORITY_RECONCILIATION_REQUIRED' },
    ReadHandlerUnavailable
  >;
}

const cartAuthorityOf = ({ counterparties }: typeof PayloadSchema.Type) =>
  ({
    _tag: 'CART_AUTHORITY_AVAILABLE',
    counterparties: counterparties.map(({ counterpartyId, permissions, state }) => ({
      counterpartyId,
      permissions,
      state,
    })),
  }) as const;

export const counterpartyCartAuthorityForTransaction = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  scope: OperationalScope,
): CounterpartyCartAuthorityServices => ({
  readCartAuthority: () =>
    principalCounterpartyRows(transaction, scope.principalId, scope.trustedStorefrontId).pipe(
      Effect.map(
        Option.match({
          onNone: () => ({ _tag: 'CART_AUTHORITY_RECONCILIATION_REQUIRED' }) as const,
          onSome: cartAuthorityOf,
        }),
      ),
    ),
});
