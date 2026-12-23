import {
  defineScopedRoutine,
  OperationContextUnavailable,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
} from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory, ScopedRoutineInvoker } from '@app/core-runtime';
import { Effect, Schema } from 'effect';
import { CustomerProfileSourceFactsResponseSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import type {
  CustomerProfileSourceFactsRequest,
  CustomerProfileSourceFactsResponse,
} from '@app/commerce-customer-context-contracts/customer-profile-source-facts';

const factsRoutine = defineScopedRoutine({
  name: 'read_customer_profile_source_facts',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'jsonb' },
  ],
  resultSchema: Schema.Struct({ outcome: Schema.String, result: Schema.Unknown }),
  routineKey: 'customer-profile-source.facts-read',
  schema: 'commerce_customer_context',
});

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'Current source Profile facts are unavailable',
    }),
    'cause',
    { value: cause },
  );

export interface CustomerProfileSourceFactsReadServices {
  readonly readFacts: (
    input: CustomerProfileSourceFactsRequest,
  ) => Effect.Effect<CustomerProfileSourceFactsResponse, ReadHandlerUnavailable | ReadPermissionDenied>;
}

export const readCustomerProfileSourceFacts = Effect.fn('CustomerProfileSourceFactsRead.read')(function* readFacts(
  transaction: ScopedRoutineInvoker,
  scope: Pick<OperationalScope, 'principalId'>,
  input: CustomerProfileSourceFactsRequest,
) {
  const [row] = yield* transaction.invoke(factsRoutine, [scope.principalId, input]).pipe(Effect.mapError(unavailable));
  if (row?.outcome === 'SOURCE_AUTHORITY_DENIED') {
    return yield* new ReadPermissionDenied({
      code: 'read_permission_denied',
      reason: 'The current route does not authorize this source Profile read',
    });
  }
  if (row?.outcome !== 'AVAILABLE') {
    return yield* unavailable();
  }
  return yield* Schema.decodeUnknownEffect(CustomerProfileSourceFactsResponseSchema, { onExcessProperty: 'error' })(
    row.result,
  ).pipe(Effect.mapError(unavailable));
});

/**
 * The route authority and the source's own profile binding admit each item. The response names only references, the
 * source's own record key and facts an order export prints, so no Privacy release of personal data is involved.
 */
export const customerProfileSourceFactsReadServices: ReadServiceFactory<CustomerProfileSourceFactsReadServices> = (
  transaction,
  scope,
) =>
  scope.legalEntityId === undefined
    ? Effect.fail(
        new OperationContextUnavailable({
          code: 'operation_context_unavailable',
          reason: 'Source Profile reads require a trusted Legal Entity',
        }),
      )
    : Effect.succeed({
        readFacts: (input: CustomerProfileSourceFactsRequest) =>
          readCustomerProfileSourceFacts(transaction, scope, input),
      });
