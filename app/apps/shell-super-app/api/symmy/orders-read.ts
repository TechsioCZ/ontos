import { VariantCodesRequestSchema } from '@app/catalog/api/variant-codes';
import type { VariantCodesResponse } from '@app/catalog/api/variant-codes';
import { executeVariantCodesWithAuthorization } from '@app/catalog/api/variant-codes-client';
import { CustomerProfileSourceFactsRequestSchema } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import type { CustomerProfileSourceFacts } from '@app/commerce-customer-context-contracts/customer-profile-source-facts';
import { executeCustomerProfileSourceFactsWithAuthorization } from '@app/commerce-customer-context-contracts/customer-profile-source-facts/client';
import { AcceptedOrdersRequestSchema } from '@app/commerce-order/api/accepted-orders';
import type { AcceptedOrdersResponse } from '@app/commerce-order/api/accepted-orders';
import { executeAcceptedOrdersWithAuthorization } from '@app/commerce-order/api/accepted-orders/client';
import { executeSymmyRouteContextWithAuthorization } from '@app/symmy-integration/api/symmy-route-context/client';
import { Array as EffectArray, Effect, Redacted, Schema } from 'effect';

import { symmyInvalidProblem, symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem, SymmyOrdersReadQuerySchema } from './contract.ts';
import { mapSymmyOrders } from './orders-public-contract.ts';
import type { SymmyOrdersResponseSchema } from './orders-public-contract.ts';
import { resolveSymmyOwnerReleaseBase } from './owner-release-transport.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  requireRouteCompany,
  requireRouteRead,
  routeAllows,
} from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;

const orderModule = 'commerce.order';
const acceptedOrdersKey = 'commerce.order.api.accepted-orders';
const catalogModule = 'commerce.catalog';
const variantCodesKey = 'commerce.catalog.api.variant-codes';
const customerModule = 'commerce.customer-context';
const sourceFactsKey = 'commerce.customer-context.api.customer-profile-source-facts';
/** The most variants or profiles one owner read names. */
const ownerBatch = 500;
const unavailable = () => Effect.fail(symmyUnavailableProblem);

interface OrdersReadInput {
  readonly admission: SymmyIngressAdmission;
  readonly legalEntityId: string;
  readonly newRequestIdentifier: RequestIdentifier;
  readonly page: AcceptedOrdersResponse;
  readonly scope: SymmySourceReadScope;
}

const readVariants = Effect.fn('SymmyOrders.variants')(function* readVariants(input: OrdersReadInput) {
  const { admission, legalEntityId, newRequestIdentifier, page, scope } = input;
  const variants = new Map<string, VariantCodesResponse['variants'][number]>();
  if (!routeAllows(scope, catalogModule, variantCodesKey)) {
    return variants;
  }
  const refs = EffectArray.dedupeWith(
    page.orders.flatMap(({ lines }) =>
      lines.flatMap((line) => (line.variantRef === undefined ? [] : [line.variantRef])),
    ),
    (left, right) => left.resourceId === right.resourceId,
  );
  yield* Effect.forEach(
    EffectArray.chunksOf(refs, ownerBatch),
    Effect.fn('SymmyOrders.variantBatch')(function* variantBatch(variantRefs) {
      const request = yield* Schema.decodeUnknownEffect(Schema.toType(VariantCodesRequestSchema))({
        variantRefs,
      }).pipe(Effect.catchTag('SchemaError', unavailable));
      const assertion = yield* acquireSymmyReadAssertion(admission, 'catalog', legalEntityId);
      const response = yield* executeVariantCodesWithAuthorization(
        request,
        `Bearer ${Redacted.value(assertion.assertion)}`,
        yield* newRequestIdentifier,
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      if (response.variants.some(({ variantRef }) => variantRef.tenantId !== scope.tenantId)) {
        return yield* unavailable();
      }
      for (const variant of response.variants) {
        variants.set(variant.variantRef.resourceId, variant);
      }
      return yield* Effect.void;
    }),
    { concurrency: 1 },
  );
  return variants;
});

/**
 * The ERP customer of each buyer, read in the source of the principal's customers route: the one the ERP's customers
 * were imported under. A buyer that source never bound is left out.
 */
const readCustomers = Effect.fn('SymmyOrders.customers')(function* readCustomers(input: OrdersReadInput) {
  const { admission, legalEntityId, newRequestIdentifier, page, scope } = input;
  const customers = new Map<string, CustomerProfileSourceFacts>();
  if (!routeAllows(scope, customerModule, sourceFactsKey) || page.orders.length === 0) {
    return customers;
  }
  const baseUrl = yield* resolveSymmyOwnerReleaseBase(admission.apiBaseUrl, 'symmy-integration');
  const customersRoute = yield* executeSymmyRouteContextWithAuthorization(
    { routeKey: 'customersBatch' },
    `Bearer ${Redacted.value(admission.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl, compositionRevision: admission.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (
    customersRoute.tenantId !== scope.tenantId ||
    customersRoute.legalEntityId !== legalEntityId ||
    customersRoute.sourceEntityKind === undefined
  ) {
    return yield* unavailable();
  }
  const profileRefs = EffectArray.dedupeWith(
    page.orders.map(({ buyer }) => buyer.profileRef),
    (left, right) => left.resourceId === right.resourceId,
  ).map((ref) => ({
    ...ref,
    kind: ref.resourceType === 'commerce.customer-context.retail-customer-profile' ? 'RETAIL' : 'COUNTERPARTY',
  }));
  const request = yield* Schema.decodeUnknownEffect(CustomerProfileSourceFactsRequestSchema)({
    issuer: customersRoute.issuerId,
    mappingRevision: customersRoute.sourceMappingVersion,
    namespace: customersRoute.sourceNamespace,
    profileRefs,
    recordType: customersRoute.sourceEntityKind,
    route: { id: customersRoute.sourceRouteId, revision: customersRoute.sourceRouteRevision },
  }).pipe(Effect.catchTag('SchemaError', unavailable));
  const assertion = yield* acquireSymmyReadAssertion(admission, 'commerce-customer-context', legalEntityId);
  const response = yield* executeCustomerProfileSourceFactsWithAuthorization(
    request,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  for (const item of response.items) {
    customers.set(item.profileRef.resourceId, item);
  }
  return customers;
});

/**
 * One page of the accepted orders of the route's company, by order number, with the ERP keys of their lines
 * and buyers. The order read is required; the two key reads run only when the route enrolls them.
 */
export const readSymmyOrders = Effect.fn('SymmyOrders.read')(function* readSymmyOrders(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly query: typeof SymmyOrdersReadQuerySchema.Type;
    readonly scope: SymmySourceReadScope;
  },
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<typeof SymmyOrdersResponseSchema.Type, SymmyIngressProblem> {
  const { admission, query, scope } = input;
  yield* requireRouteRead(scope, orderModule, acceptedOrdersKey);
  const legalEntityId = yield* requireRouteCompany(scope);
  const paging = { limit: query.limit ?? 50, offset: query.offset ?? 0 };
  const since = query.updatedFrom === undefined ? paging : { ...paging, committedFrom: query.updatedFrom };
  const request = yield* Schema.decodeUnknownEffect(Schema.toType(AcceptedOrdersRequestSchema))(
    query.afterOrderNumber === undefined ? since : { ...since, afterOrderNumber: query.afterOrderNumber },
  ).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyInvalidProblem)));
  const assertion = yield* acquireSymmyReadAssertion(admission, 'commerce-order', legalEntityId);
  const page = yield* executeAcceptedOrdersWithAuthorization(
    request,
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (
    page.limit !== paging.limit ||
    page.offset !== paging.offset ||
    page.orders.length > paging.limit ||
    page.orders.some(({ orderRef }) => orderRef.tenantId !== scope.tenantId)
  ) {
    return yield* unavailable();
  }
  const owners = { admission, legalEntityId, newRequestIdentifier, page, scope };
  const [variants, customers] = yield* Effect.all([readVariants(owners), readCustomers(owners)], { concurrency: 2 });
  return yield* mapSymmyOrders(page, { customers, variants }).pipe(Effect.catchTag('SchemaError', unavailable));
});
