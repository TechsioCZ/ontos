import { CatalogSourceProductsRequestSchema } from '@app/catalog/api/catalog-source-products';
import type { CatalogSourceProductsResponse } from '@app/catalog/api/catalog-source-products';
import { executeCatalogSourceProductsWithAuthorization } from '@app/catalog/api/catalog-source-products-client';
import { executePriceGroupSourceAssociationsWithAuthorization } from '@app/price-group-catalog/api/client';
import type { PriceGroupSourceAssociationSchema } from '@app/price-group-catalog/apis/price-group-source-associations';
import { executeCurrentPricesByIdentityWithAuthorization } from '@app/pricing/api/client';
import { CurrentPricesByIdentityRequestSchema } from '@app/pricing/apis/current-prices-by-identity';
import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS, symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
import { SymmyPriceFactsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import type {
  SymmyPriceFacts,
  SymmyPriceRow,
  SymmyProductCatalogFacts,
  SymmyProductPriceGroupFacts,
  SymmyProductRows,
} from '@app/symmy-integration/symmy-internal-contracts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { Array as EffectArray, Effect, Option, Redacted, Schema } from 'effect';

import { forEachOwnerRead } from './bounded-owner-reads.ts';
import { symmyUnavailableProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import {
  acquireSymmyReadAssertion,
  mapSymmyOwnerReadProblem,
  priceGroupCatalogAudience,
  requireRouteRead,
} from './source-read-projections.ts';
import type { SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;
type PriceList = SymmyPriceFacts['lists'][number];
type Variant = SymmyPriceFacts['variants'][number];
type Association = typeof PriceGroupSourceAssociationSchema.Type;
type ReadScope = Effect.Effect<SymmySourceReadScope, SymmyIngressProblem>;

const catalogModule = 'commerce.catalog';
const priceGroupModule = 'pricing.price-group-catalog';
const pricingModule = 'commerce.pricing';

/** One answer for a list the key may not write to and a list that does not exist, so no list is revealed. */
const priceListForbidden = GatewayForbiddenProblemSchema.make({
  detail: 'The current route cannot write to the requested price list.',
  status: GatewayForbiddenProblemSchema.fields.status.literal,
  title: 'Gateway context forbidden',
  type: 'https://ontos.dev/problems/gateway-forbidden',
});

/**
 * The price list this route's own source created under a code: its source association with the route's issuer,
 * namespace and source route. A list of another source is not found, so it is never revealed or written to.
 */
const readPriceGroup = Effect.fn('SymmyPriceFacts.priceGroup')(function* priceGroup(
  input: { readonly admission: SymmyIngressAdmission; readonly code: string; readonly scope: SymmySourceReadScope },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, code, scope } = input;
  const routeId = scope.sourceRouteId ?? scope.routeId;
  const assertion = yield* acquireSymmyReadAssertion(admission, priceGroupCatalogAudience);
  const page = yield* executePriceGroupSourceAssociationsWithAuthorization(
    { issuer: scope.issuerId, limit: 2, namespace: scope.sourceNamespace, offset: 0, recordKey: code, routeId },
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  const [association] = page.associations;
  if (page.count === 0 && association === undefined) {
    return Option.none<Association>();
  }
  return page.count === 1 &&
    page.associations.length === 1 &&
    association !== undefined &&
    association.sourceCorrelation.recordKey === code &&
    association.sourceCorrelation.issuer === scope.issuerId &&
    association.sourceCorrelation.namespace === scope.sourceNamespace &&
    association.sourceCorrelation.routeId === routeId &&
    association.priceGroupRef.tenantId === scope.tenantId
    ? Option.some<Association>(association)
    : yield* Effect.fail(symmyUnavailableProblem);
});

/**
 * The list as the source restates it: the text of the latest stated definition (one already scheduled replaces the one
 * in force), fenced on the definition in force and, for an unchanged answer, on that latest one. A retired list, or one scheduled to be, is not edited.
 */
const listFact = (code: string, { group, priceGroupRef }: Association) => {
  if (group === undefined) {
    return Effect.fail(symmyUnavailableProblem);
  }
  const latest = group.upcoming ?? group.definition;
  return Effect.succeed({
    businessCode: group.businessCode,
    code,
    compatibilityContracts: latest.compatibilityContracts,
    currentEvidence: {
      catalogRevision: group.catalogRevision,
      definitionRevisionId: group.definition.definitionRevisionId,
      definitionRevisionNumber: group.definition.revisionNumber,
      meaningFingerprint: group.meaningFingerprint,
      priceGroupRef,
    },
    description: latest.description,
    effectiveFrom: latest.effectivePeriod.effectiveFrom,
    latestDefinitionRevisionId: latest.definitionRevisionId,
    name: latest.displayName,
    priceGroupRef,
    purpose: latest.classificationPurpose,
    retiring: group.lifecycle.state !== 'ACTIVE' || latest.effectivePeriod.effectiveTo !== null,
  });
};

type HeldItem = CatalogSourceProductsResponse['items'][number];

const variantOf = (item: HeldItem, sku: string): Option.Option<Variant> =>
  Option.map(
    Option.fromUndefinedOr(item.product.variants.find(({ variantId }) => variantId === item.variantId)),
    ({ variantRef }) => ({ productRef: item.product.productRef, sku, variantRef }),
  );

const digest = (value: string) => Effect.succeed(bytesToHex(sha256(utf8ToBytes(value))));

/** The variant Catalog holds for a stock card code under the products route's source, or none. */
const readVariant = Effect.fn('SymmyPriceFacts.variant')(function* variant(
  input: { readonly admission: SymmyIngressAdmission; readonly scope: SymmySourceReadScope; readonly sku: string },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, scope, sku } = input;
  const source = {
    issuerId: scope.issuerId,
    recordNamespace: scope.sourceNamespace,
    routeScope: scope.sourceRouteId ?? scope.routeId,
  };
  const recordId = yield* symmyNamedSourceRecordId('variant', { type: 'sku', value: sku }, digest);
  const request = yield* Schema.decodeUnknownEffect(CatalogSourceProductsRequestSchema)({
    ...source,
    entityKind: 'VARIANT',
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
  const [item] = answer.items;
  if (answer.outcome === 'NOT_FOUND' && item === undefined) {
    return Option.none<Variant>();
  }
  return answer.outcome === 'FOUND' &&
    answer.items.length === 1 &&
    item !== undefined &&
    item.entityKind === 'VARIANT' &&
    item.source.recordId === recordId &&
    item.source.issuerId === source.issuerId &&
    item.source.recordNamespace === source.recordNamespace &&
    item.source.routeScope === source.routeScope &&
    item.product.productRef.tenantId === scope.tenantId
    ? variantOf(item, sku)
    : yield* Effect.fail(symmyUnavailableProblem);
});

/** A price row as the facts name it: its variant, currency and the price list it is in, if any. */
interface PriceKey {
  readonly currencyCode: string;
  readonly priceGroupRef: PriceList['priceGroupRef'] | undefined;
  readonly variant: Pick<Variant, 'productRef' | 'variantRef'>;
}

/** The owner answers at most one hundred identities in one read. */
const identityBatchSize = 100;

/**
 * What Pricing holds now under the identity of each row, read in the scope and unit basis the price write route
 * prices in. A route without them prices nothing, so there is nothing to read. A request with more prices than one
 * plan holds is refused by the plan limit, so nothing is read for it either.
 */
const readHeldPrices = Effect.fn('SymmyPriceFacts.heldPrices')(function* heldPrices(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly keys: readonly PriceKey[];
    readonly priceReadScope: ReadScope;
    /** The price write route: its defaults and company name the identities. */
    readonly routeScope: SymmySourceReadScope;
  },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, routeScope } = input;
  const { legalEntityId, priceDefaults } = routeScope;
  const keys = [
    ...new Map(
      input.keys.map((key) => [
        `${key.variant.variantRef.resourceId}\u0000${key.currencyCode}\u0000${key.priceGroupRef?.resourceId ?? ''}`,
        key,
      ]),
    ).values(),
  ];
  if (
    keys.length === 0 ||
    keys.length > SYMMY_BATCH_MAX_PLAN_ITEMS ||
    priceDefaults === undefined ||
    legalEntityId === undefined
  ) {
    return [];
  }
  const scope = yield* input.priceReadScope;
  yield* requireRouteRead(scope, pricingModule, 'commerce.pricing.api.current-prices-by-identity');
  const identities = keys.map(({ currencyCode, priceGroupRef, variant }) => ({
    catalogSelection: { productRef: variant.productRef, variantRef: variant.variantRef },
    commercialScope: { ...priceDefaults.commercialScope, sellingLegalEntityId: legalEntityId },
    currencyCode,
    priceGroupSelector: priceGroupRef === undefined ? { kind: 'NO_GROUP' } : { kind: 'PRICE_GROUP', priceGroupRef },
    unitBasis: priceDefaults.unitBasis,
  }));
  const pages = yield* forEachOwnerRead(
    EffectArray.chunksOf(identities, identityBatchSize),
    Effect.fn('SymmyPriceFacts.heldPricePage')(function* readPage(page: readonly (typeof identities)[number][]) {
      const request = yield* Schema.decodeUnknownEffect(CurrentPricesByIdentityRequestSchema)({ keys: page }).pipe(
        Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
      );
      const assertion = yield* acquireSymmyReadAssertion(admission, 'pricing', legalEntityId);
      const { results } = yield* executeCurrentPricesByIdentityWithAuthorization(
        request,
        `Bearer ${Redacted.value(assertion.assertion)}`,
        yield* newRequestIdentifier,
        { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
      ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
      return results.length === page.length ? results : yield* Effect.fail(symmyUnavailableProblem);
    }),
  );
  return pages.flat().filter(({ outcome }) => outcome !== 'ABSENT');
});

export interface PriceFactsInput {
  readonly admission: SymmyIngressAdmission;
  /** The read scope of the products route: its Catalog source is what a stock card code is bound to. */
  readonly catalogScope: ReadScope;
  readonly lists: readonly { readonly code: string; readonly prices: readonly SymmyPriceRow[] }[];
  /** Whether every named list must be one the source created, as for the prices route. */
  readonly listsMustExist: boolean;
  /** The read scope of the price list route. Only it can prove the definition and price reads. */
  readonly priceReadScope: ReadScope;
  /** The scope of the price write route: the issuer, namespace and source route of the lists it may write to. */
  readonly routeScope: SymmySourceReadScope;
}

/** The variant of each stock card code that has one, read through the products route's Catalog source. */
const readVariants = Effect.fn('SymmyPriceFacts.variants')(function* variantsOfSkus(
  input: PriceFactsInput,
  skus: readonly string[],
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission } = input;
  const scope = yield* input.catalogScope;
  yield* requireRouteRead(scope, catalogModule, 'commerce.catalog.api.catalog-source-products');
  const read = yield* forEachOwnerRead(skus, (sku) => readVariant({ admission, scope, sku }, newRequestIdentifier));
  return read.flatMap(Option.toArray);
});

/**
 * Reads what the owners hold about the lists and stock cards a price request names: each list the source already
 * created with its definition, the variant of each `sku`, and the current prices of those variants in those lists.
 * A list or variant the owners do not hold has no fact. A route that enrolls no association read, a key without the
 * price list route (for an existing list) or the products route (for any price) is refused.
 */
export const readSymmyPriceFacts = Effect.fn('SymmyPriceFacts.read')(function* priceFacts(
  input: PriceFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyPriceFacts, SymmyIngressProblem> {
  const { admission, lists: named, routeScope } = input;
  yield* requireRouteRead(
    routeScope,
    priceGroupModule,
    'pricing.price-group-catalog.api.price-group-source-associations',
  );
  const codes = [...new Set(named.map(({ code }) => code))];
  const groups = yield* forEachOwnerRead(codes, (code) =>
    readPriceGroup({ admission, code, scope: routeScope }, newRequestIdentifier).pipe(
      Effect.map((group) => ({ code, group })),
    ),
  );
  if (input.listsMustExist && groups.some(({ group }) => Option.isNone(group))) {
    return yield* Effect.fail(priceListForbidden);
  }

  const skus = [...new Set(named.flatMap(({ prices }) => prices.map(({ sku }) => sku)))];
  const variants = skus.length === 0 ? [] : yield* readVariants(input, skus, newRequestIdentifier);

  const existing = groups.flatMap(({ code, group }) =>
    Option.isSome(group) ? [{ association: group.value, code }] : [],
  );
  const lists = yield* Effect.forEach(existing, ({ association, code }) => listFact(code, association), {
    concurrency: 1,
  });
  const variantsBySku = new Map(variants.map((variant) => [variant.sku, variant]));
  const keys = existing.flatMap(({ association, code }) => {
    const rows = named.flatMap((list) => (list.code === code ? list.prices : []));
    return rows.flatMap(({ currencyCode, sku }) => {
      const variant = variantsBySku.get(sku);
      return variant === undefined ? [] : [{ currencyCode, priceGroupRef: association.priceGroupRef, variant }];
    });
  });
  const prices = yield* readHeldPrices(
    { admission, keys, priceReadScope: input.priceReadScope, routeScope },
    newRequestIdentifier,
  );

  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPriceFactsSchema))({ lists, prices, variants }).pipe(
    Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)),
  );
});

export interface ProductPriceFactsInput {
  readonly admission: SymmyIngressAdmission;
  readonly catalog: SymmyProductCatalogFacts;
  readonly priceGroups: SymmyProductPriceGroupFacts;
  readonly priceReadScope: ReadScope;
  readonly products: SymmyProductRows;
  /** The products route: its defaults and company name the price identities. */
  readonly routeScope: SymmySourceReadScope;
}

/**
 * What Pricing holds for the prices of the variants Catalog already holds, in the price lists the rows name or outside
 * any, so a product sent again changes them or leaves them instead of defining them twice.
 */
export const readSymmyProductPriceFacts = Effect.fn('SymmyPriceFacts.productPrices')(function* productPrices(
  input: ProductPriceFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyPriceFacts, SymmyIngressProblem> {
  const { admission, catalog, priceGroups, products, routeScope } = input;
  const held = new Map(
    catalog.products.flatMap(({ productRef, variants }) =>
      variants.map(({ recordId, variantId }) => [
        recordId,
        {
          productRef,
          variantRef: {
            moduleId: 'commerce.catalog' as const,
            resourceId: variantId,
            resourceType: 'commerce.catalog.variant' as const,
            tenantId: productRef.tenantId,
          },
        },
      ]),
    ),
  );
  const groups = new Map(priceGroups.map(({ code, priceGroupRef }) => [code, priceGroupRef]));
  const rows = yield* Effect.forEach(
    products.flatMap(({ variants }) => variants),
    ({ identifier, prices }) =>
      symmyNamedSourceRecordId('variant', identifier, digest).pipe(
        Effect.map((recordId) => ({ prices, variant: held.get(recordId) })),
      ),
    { concurrency: 1 },
  );
  const keys = rows.flatMap(({ prices, variant }) =>
    variant === undefined
      ? []
      : prices.flatMap(({ currencyCode, priceGroupCode }) => {
          const priceGroupRef = priceGroupCode === undefined ? undefined : groups.get(priceGroupCode);
          // A code no list of this source answers to is reported by the plan; nothing is held under it.
          return priceGroupCode !== undefined && priceGroupRef === undefined
            ? []
            : [{ currencyCode, priceGroupRef, variant }];
        }),
  );
  const prices = yield* readHeldPrices(
    { admission, keys, priceReadScope: input.priceReadScope, routeScope },
    newRequestIdentifier,
  );
  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPriceFactsSchema))({
    lists: [],
    prices,
    variants: [],
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
});
