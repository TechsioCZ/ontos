import { executePriceGroupSourceAssociationsWithAuthorization } from '@app/price-group-catalog/api/client';
import type {
  SymmyCustomerRows,
  SymmyProductPriceGroupFacts,
  SymmyProductRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import { Effect, Redacted } from 'effect';

import type { symmyUnavailableProblem, SymmyIngressProblem } from './contract.ts';
import { findInOwnerPages, furtherOwnerPages, OWNER_PAGE_SIZE } from './owner-pages.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  priceGroupCatalogAudience,
  requireRouteRead,
} from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;

const priceGroupModule = 'pricing.price-group-catalog';

/** The distinct price group codes the products name, in the order they first appear. */
export const namedPriceGroupCodes = (products: SymmyProductRows): readonly string[] => [
  ...new Set(
    products.flatMap(({ variants }) =>
      variants.flatMap(({ prices }) => prices.flatMap(({ priceGroupCode }) => priceGroupCode ?? [])),
    ),
  ),
];

/** The distinct price group codes the companies name, in the order they first appear. */
export const namedCustomerPriceGroupCodes = (customers: SymmyCustomerRows): readonly string[] => [
  ...new Set(customers.flatMap(({ priceGroupCode }) => priceGroupCode ?? [])),
];

export interface PriceGroupFactsInput {
  readonly admission: SymmyIngressAdmission;
  readonly listScope: SymmySourceReadScope | undefined;
  /** The codes the rows name (`namedPriceGroupCodes`, `namedCustomerPriceGroupCodes`). */
  readonly named: readonly string[];
  /** The products or customers route must independently enroll the association read. */
  readonly routeScope: SymmySourceReadScope;
}

/**
 * Resolves each price group code of the products or customers to the price list the same principal’s price-list route created.
 * The catalog enforces uniqueness per tenant, issuer, namespace, source route and record key. A code no such list answers
 * to has no fact, and the price or assignment that names it ends unsupported instead of reaching an owner. Naming a code needs
 * the route to enroll the association read (403 without it).
 *
 * Several codes are read from the pages of the route's lists. The codes its first page does not answer are read one
 * by one only when that takes no more reads than the pages left.
 */
export const readSymmyPriceGroupFacts = Effect.fn('SymmyProductBatch.priceGroupFacts')(function* groupFacts(
  input: PriceGroupFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyProductPriceGroupFacts, SymmyIngressProblem> {
  const { admission, named, routeScope } = input;
  if (named.length === 0) {
    return [];
  }
  yield* requireRouteRead(
    routeScope,
    priceGroupModule,
    'pricing.price-group-catalog.api.price-group-source-associations',
  );
  // A source record key has no surrounding blanks, so no list answers to a code that has them.
  const codes = named.filter((code) => code === code.trim());
  if (codes.length === 0) {
    return [];
  }
  const lists = input.listScope;
  if (
    lists === undefined ||
    lists.legalEntityId !== routeScope.legalEntityId ||
    lists.tenantId !== routeScope.tenantId ||
    lists.issuerId !== routeScope.issuerId ||
    lists.sourceNamespace !== routeScope.sourceNamespace
  ) {
    return [];
  }
  const routeId = lists.sourceRouteId ?? lists.routeId;
  const readAssociations = Effect.fn('SymmyProductBatch.priceGroupAssociations')(function* readAssociations(selection: {
    readonly limit: number;
    readonly offset: number;
    readonly recordKey?: string;
  }) {
    const assertion = yield* acquireSymmyReadAssertion(admission, priceGroupCatalogAudience);
    const { associations, count } = yield* executePriceGroupSourceAssociationsWithAuthorization(
      { ...selection, issuer: routeScope.issuerId, namespace: routeScope.sourceNamespace, routeId },
      `Bearer ${Redacted.value(assertion.assertion)}`,
      yield* newRequestIdentifier,
      { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
    ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
    return {
      count,
      entries: associations.flatMap(({ priceGroupRef, sourceCorrelation }) =>
        sourceCorrelation.issuer === routeScope.issuerId &&
        sourceCorrelation.namespace === routeScope.sourceNamespace &&
        sourceCorrelation.routeId === routeId &&
        priceGroupRef.tenantId === routeScope.tenantId
          ? [[sourceCorrelation.recordKey, priceGroupRef] as const]
          : [],
      ),
      size: associations.length,
    };
  });
  const readCodes = (selected: readonly string[]) =>
    Effect.forEach(selected, (code) => readAssociations({ limit: 2, offset: 0, recordKey: code }), {
      concurrency: 4,
    }).pipe(Effect.map((answers) => new Map(answers.flatMap(({ count, entries }) => (count === 1 ? entries : [])))));
  const readPage = (offset: number) => readAssociations({ limit: OWNER_PAGE_SIZE, offset });
  const findCodes = Effect.fn('SymmyProductBatch.priceGroupsOfCodes')(function* findCodes() {
    if (codes.length <= 1) {
      return yield* readCodes(codes);
    }
    const first = yield* readPage(0);
    const answered = new Map(first.entries);
    const missing = codes.filter((code) => !answered.has(code));
    return missing.length <= furtherOwnerPages(first)
      ? new Map([...answered, ...(yield* readCodes(missing))])
      : yield* findInOwnerPages(first, readPage, new Set(codes));
  });
  const priceGroups = yield* findCodes();
  return codes.flatMap((code) => {
    const priceGroupRef = priceGroups.get(code);
    return priceGroupRef === undefined ? [] : [{ code, priceGroupRef }];
  });
});
