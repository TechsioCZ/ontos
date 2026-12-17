import { defineScopedRoutine, ReadHandlerUnavailable } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { Effect, Schema } from 'effect';

import { PortalCounterpartySubjectsResponseSchema } from '../../shared/apis/portal-counterparty-subjects.ts';
import type { PortalCounterpartySubjectsResponse } from '../../shared/apis/portal-counterparty-subjects.ts';
import { CounterpartyRefSchema } from '../../shared/domain/access-contract.ts';
import { CounterpartyPermissionCodeSchema } from '../../shared/domain/permission-catalog.ts';
import { CommerceCustomerProfileStateSchema } from '../../shared/domain/profile-contracts.ts';
import { CounterpartyPurchasingProfileRefSchema } from '../../shared/resources/counterparty-purchasing-profile.ts';
import type { PortalCounterpartySubjectsServices } from '../api/portal-counterparty-subjects.read.ts';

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
    counterparties: counterparties.map(({ counterpartyId, permissions, profileId, state }) => {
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

/** The Counterparties one Principal may act for in the scoped company, narrowed by the trusted Storefront alone. */
export const readPrincipalCounterpartySubjects = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  tenantId: string,
  principalId: string,
  storefrontId: string | undefined,
) =>
  transaction.invoke(listPrincipalCounterpartiesRoutine, [principalId, storefrontId ?? null]).pipe(
    Effect.mapError((failure) => unavailable(failure._tag)),
    Effect.flatMap(([row]): Effect.Effect<PortalCounterpartySubjectsResponse, ReadHandlerUnavailable> => {
      if (row?.outcome === 'PRINCIPAL_COUNTERPARTIES_RECONCILIATION_REQUIRED') {
        return Effect.succeed({ _tag: 'COUNTERPARTY_SUBJECTS_RECONCILIATION_REQUIRED' });
      }
      return row?.outcome === 'PRINCIPAL_COUNTERPARTIES_AVAILABLE' && Schema.is(PayloadSchema)(row.payload)
        ? subjectsOf(tenantId, row.payload)
        : Effect.fail(unavailable('projection'));
    }),
  );

/** The Counterparties of the verified Principal in the scoped company, narrowed by the trusted Storefront alone. */
export const counterpartySubjectServicesForTransaction = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  scope: OperationalScope,
): PortalCounterpartySubjectsServices => ({
  readSubjects: () =>
    readPrincipalCounterpartySubjects(transaction, scope.tenantId, scope.principalId, scope.trustedStorefrontId),
});
