import { CatalogSourceProductsRequestSchema } from '@app/catalog/api/catalog-source-products';
import type { CatalogSourceProductsResponse } from '@app/catalog/api/catalog-source-products';
import { executeCatalogSourceProductsWithAuthorization } from '@app/catalog/api/catalog-source-products-client';
import { executePriceGroupSourceAssociationsWithAuthorization } from '@app/price-group-catalog/api/client';
import { symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
import type {
  SymmyProductCatalogFacts,
  SymmyProductPriceGroupFacts,
  SymmyProductRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Effect, Option, Redacted, Schema } from 'effect';

import { symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  priceGroupCatalogAudience,
  requireRouteRead,
  routeAllows,
} from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;

const priceGroupModule = 'pricing.price-group-catalog';

/** The distinct price group codes the products name, in the order they first appear. */
const namedPriceGroupCodes = (products: SymmyProductRows): readonly string[] => [
  ...new Set(
    products.flatMap(({ variants }) =>
      variants.flatMap(({ prices }) => prices.flatMap(({ priceGroupCode }) => priceGroupCode ?? [])),
    ),
  ),
];

export interface ProductBatchFactsInput {
  readonly admission: SymmyIngressAdmission;
  readonly products: SymmyProductRows;
  /** The scope of the products route: the issuer, namespace and source route of the price lists it may name. */
  readonly routeScope: SymmySourceReadScope;
}

/**
 * Resolves each price group code of the products to the price list this route's own source created under that
 * code (its source association with the route's issuer, namespace and source route). A code no such list answers
 * to has no fact, and the price that names it ends unsupported instead of reaching an owner. Naming a code needs
 * the route to enroll the association read (403 without it).
 */
export const readSymmyProductPriceGroupFacts = Effect.fn('SymmyProductBatch.priceGroupFacts')(function* groupFacts(
  input: ProductBatchFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyProductPriceGroupFacts, SymmyIngressProblem> {
  const { admission, products, routeScope } = input;
  const codes = namedPriceGroupCodes(products);
  if (codes.length === 0) {
    return [];
  }
  yield* requireRouteRead(
    routeScope,
    priceGroupModule,
    'pricing.price-group-catalog.api.price-group-source-associations',
  );
  const routeId = routeScope.sourceRouteId ?? routeScope.routeId;
  const facts = yield* Effect.forEach(
    codes.filter((code) => code === code.trim()),
    Effect.fn('SymmyProductBatch.priceGroupFact')(function* readCode(code: string) {
      const assertion = yield* acquireSymmyReadAssertion(admission, priceGroupCatalogAudience);
      const page = yield* executePriceGroupSourceAssociationsWithAuthorization(
        {
          issuer: routeScope.issuerId,
          limit: 2,
          namespace: routeScope.sourceNamespace,
          offset: 0,
          recordKey: code,
          routeId,
        },
        `Bearer ${Redacted.value(assertion.assertion)}`,
        yield* newRequestIdentifier,
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      const [association] = page.associations;
      return page.count === 1 &&
        page.associations.length === 1 &&
        association !== undefined &&
        association.sourceCorrelation.recordKey === code &&
        association.sourceCorrelation.issuer === routeScope.issuerId &&
        association.sourceCorrelation.namespace === routeScope.sourceNamespace &&
        association.sourceCorrelation.routeId === routeId &&
        association.priceGroupRef.tenantId === routeScope.tenantId
        ? Option.some({ code, priceGroupRef: association.priceGroupRef })
        : Option.none();
    }),
    { concurrency: 1 },
  );
  return facts.flatMap((fact) => (Option.isSome(fact) ? [fact.value] : []));
});

const catalogModule = 'commerce.catalog';
const sourceProductsRead = 'commerce.catalog.api.catalog-source-products';

type CatalogSource = Pick<SymmyProductCatalogFacts, 'issuerId' | 'recordNamespace' | 'routeScope'>;

const digest = (value: string) => Effect.succeed(bytesToHex(sha256(utf8ToBytes(value))));

const sameSource = (left: CatalogSource, right: CatalogSource) =>
  left.issuerId === right.issuerId &&
  left.recordNamespace === right.recordNamespace &&
  left.routeScope === right.routeScope;

/** What Catalog answered for one source product record, or the refusal of an answer about anything else. */
const heldProduct = (
  answer: CatalogSourceProductsResponse,
  asked: CatalogSource & { readonly recordId: string; readonly tenantId: string },
) => {
  const [item] = answer.items;
  if (answer.outcome === 'NOT_FOUND' && item === undefined) {
    return Effect.succeed(Option.none<SymmyProductCatalogFacts['products'][number]>());
  }
  return answer.outcome === 'FOUND' &&
    answer.items.length === 1 &&
    item !== undefined &&
    item.entityKind === 'PRODUCT' &&
    item.source.recordId === asked.recordId &&
    item.product.productRef.tenantId === asked.tenantId &&
    sameSource(item.source, asked) &&
    item.variantSources.every(({ source }) => sameSource(source, asked))
    ? Effect.succeed(
        Option.some({
          recordId: item.source.recordId,
          variants: item.variantSources.map(({ source, variantId }) => ({ recordId: source.recordId, variantId })),
        }),
      )
    : Effect.fail(symmyUnavailableProblem);
};

/**
 * Reads the Variant ids Catalog holds for each product the body names, under the issuer, namespace and source route of
 * the products route, so the admission asks a re-sent product's Variants by the ids they already have. A product
 * without an identifier is new with every request and is not asked about. A route that enrolls no Catalog source read
 * gives no facts: the owner admission still answers a key it already admitted, and admits no new named product.
 */
export const readSymmyProductCatalogFacts = Effect.fn('SymmyProductBatch.catalogFacts')(function* catalogFacts(
  input: ProductBatchFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<Option.Option<SymmyProductCatalogFacts>, SymmyIngressProblem> {
  const { admission, products, routeScope } = input;
  const source = {
    issuerId: routeScope.issuerId,
    recordNamespace: routeScope.sourceNamespace,
    routeScope: routeScope.sourceRouteId ?? routeScope.routeId,
  };
  const named = yield* Effect.forEach(
    products.flatMap(({ identifier }) => (identifier === undefined ? [] : [identifier])),
    (identifier) => symmyNamedSourceRecordId('product', identifier, digest),
    { concurrency: 1 },
  );
  const recordIds = [...new Set(named)];
  if (recordIds.length > 0 && !routeAllows(routeScope, catalogModule, sourceProductsRead)) {
    return Option.none();
  }
  const held = yield* Effect.forEach(
    recordIds,
    Effect.fn('SymmyProductBatch.catalogFact')(function* readProduct(recordId: string) {
      const request = yield* Schema.decodeUnknownEffect(CatalogSourceProductsRequestSchema)({
        ...source,
        entityKind: 'PRODUCT',
        operation: 'LOOKUP',
        recordId,
      }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
      const assertion = yield* acquireSymmyReadAssertion(admission, 'catalog');
      const answer = yield* executeCatalogSourceProductsWithAuthorization(
        request,
        `Bearer ${Redacted.value(assertion.assertion)}`,
        yield* newRequestIdentifier,
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      return yield* heldProduct(answer, { ...source, recordId, tenantId: routeScope.tenantId });
    }),
    { concurrency: 1 },
  );
  return Option.some({ ...source, products: held.flatMap(Option.toArray) });
});
