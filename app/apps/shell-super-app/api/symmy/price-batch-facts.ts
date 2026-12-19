import { CatalogSourceProductsRequestSchema } from '@app/catalog/api/catalog-source-products';
import type { CatalogSourceProductsResponse } from '@app/catalog/api/catalog-source-products';
import { executeCatalogSourceProductsWithAuthorization } from '@app/catalog/api/catalog-source-products-client';
import { executePriceGroupDefinitionWithAuthorization } from '@app/price-group-catalog-contracts/price-group-definition/client';
import { executePriceGroupSourceAssociationsWithAuthorization } from '@app/price-group-catalog/api/client';
import {
  executePriceGroupSourcePricesWithAuthorization,
  executePriceScheduleWithAuthorization,
} from '@app/pricing/api/client';
import { PriceGroupSourcePricesRequestSchema } from '@app/pricing/apis/price-group-source-prices';
import type { PriceGroupSourcePricesResponse } from '@app/pricing/apis/price-group-source-prices';
import { GatewayForbiddenProblemSchema } from '@app/shared-contracts';
import { symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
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
import { DateTime, Effect, Option, Redacted, Schema, Stream } from 'effect';

import { forEachOwnerRead } from './bounded-owner-reads.ts';
import { symmyUnavailableProblem, symmyUnsupportedProblem } from './contract.ts';
import type { SymmyIngressProblem } from './contract.ts';
import {
  acquireSymmyReadAssertion,
  configuredPriceSource,
  mapSymmyOwnerReadProblem,
  priceGroupCatalogAudience,
  requireRouteRead,
  sourcePricesAreValid,
} from './source-read-projections.ts';
import type { PriceReadSource, SymmySourceReadScope } from './source-read-projections.ts';
import type { SymmyIngressAdmission } from './transport.ts';

type RequestIdentifier = Effect.Effect<string, typeof symmyUnavailableProblem>;
type PriceList = SymmyPriceFacts['lists'][number];
type CurrentPrice = SymmyPriceFacts['prices'][number];
type Variant = SymmyPriceFacts['variants'][number];
type ReadScope = Effect.Effect<SymmySourceReadScope, SymmyIngressProblem>;

const pageSize = 100;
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

/** Every page of a count-bounded read, in order, from offset zero. A page is one stream element. */
const pagesOf = <Page, Failure, Requirements>(
  read: (offset: number) => Effect.Effect<Page, Failure, Requirements>,
  measure: (page: Page) => { readonly count: number; readonly size: number },
) =>
  Stream.paginate(0, (offset: number) =>
    read(offset).pipe(
      Effect.map((page) => {
        const { count, size } = measure(page);
        const next = offset + size;
        return [[page], size === 0 || next >= count ? Option.none<number>() : Option.some(next)] as const;
      }),
    ),
  );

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
    return Option.none<PriceList['priceGroupRef']>();
  }
  return page.count === 1 &&
    page.associations.length === 1 &&
    association !== undefined &&
    association.sourceCorrelation.recordKey === code &&
    association.sourceCorrelation.issuer === scope.issuerId &&
    association.sourceCorrelation.namespace === scope.sourceNamespace &&
    association.sourceCorrelation.routeId === routeId &&
    association.priceGroupRef.tenantId === scope.tenantId
    ? Option.some<PriceList['priceGroupRef']>(association.priceGroupRef)
    : yield* Effect.fail(symmyUnavailableProblem);
});

const readDefinition = Effect.fn('SymmyPriceFacts.definition')(function* definition(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly code: string;
    readonly priceGroupRef: PriceList['priceGroupRef'];
  },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, code, priceGroupRef } = input;
  const assertion = yield* acquireSymmyReadAssertion(admission, priceGroupCatalogAudience);
  const answer = yield* executePriceGroupDefinitionWithAuthorization(
    { priceGroupRef, trustedOperationAt: DateTime.formatIso(yield* DateTime.now) },
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
  if (answer.selection !== 'CURRENT' || answer.identity.priceGroupRef.resourceId !== priceGroupRef.resourceId) {
    return yield* Effect.fail(symmyUnavailableProblem);
  }
  return {
    businessCode: answer.identity.businessCode,
    code,
    compatibilityContracts: answer.definition.compatibilityContracts,
    currentEvidence: {
      catalogRevision: answer.currentEvidence.catalogRevision,
      definitionRevisionId: answer.currentEvidence.definitionRevisionId,
      definitionRevisionNumber: answer.currentEvidence.definitionRevisionNumber,
      meaningFingerprint: answer.currentEvidence.meaningFingerprint,
      priceGroupRef,
    },
    description: answer.definition.description,
    effectiveFrom: answer.definition.effectivePeriod.effectiveFrom,
    name: answer.definition.displayName,
    priceGroupRef,
    purpose: answer.definition.classificationPurpose,
    retiring: answer.scheduledRetirement !== undefined || answer.identity.lifecycle.state !== 'ACTIVE',
  };
});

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

type SourcePrice = PriceGroupSourcePricesResponse['prices'][number];

/** The current prices of one list, every page of its source prices. */
const readSourcePrices = Effect.fn('SymmyPriceFacts.sourcePrices')(function* sourcePrices(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly priceGroupRef: PriceList['priceGroupRef'];
    readonly scope: SymmySourceReadScope;
    readonly source: PriceReadSource;
  },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, priceGroupRef, scope, source } = input;
  const readPage = Effect.fn('SymmyPriceFacts.sourcePricePage')(function* readPage(offset: number) {
    const assertion = yield* acquireSymmyReadAssertion(admission, 'pricing', source.legalEntityId);
    const request = yield* Schema.decodeUnknownEffect(PriceGroupSourcePricesRequestSchema)({
      limit: pageSize,
      offset,
      priceGroupRef,
      sourceSystem: source.sourceSystem,
    }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
    const page = yield* executePriceGroupSourcePricesWithAuthorization(
      request,
      `Bearer ${Redacted.value(assertion.assertion)}`,
      yield* newRequestIdentifier,
      { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
    ).pipe(Effect.mapError(mapSymmyOwnerReadProblem));
    return sourcePricesAreValid(page, request, scope) ? page : yield* Effect.fail(symmyUnavailableProblem);
  });
  const pages = yield* pagesOf(readPage, ({ count, prices }) => ({ count, size: prices.length })).pipe(
    Stream.runCollect,
  );
  return pages.flatMap(({ prices }): readonly SourcePrice[] => prices);
});

/** A source price as the fact a revision is fenced with, once its current schedule position is read. */
const readCurrentPrice = Effect.fn('SymmyPriceFacts.currentPrice')(function* currentPrice(
  input: { readonly admission: SymmyIngressAdmission; readonly held: SourcePrice; readonly source: PriceReadSource },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, held, source } = input;
  const { price, provenance } = held;
  if (price.outcome !== 'PRICE_DEFINITION_CURRENT' || provenance === undefined) {
    return Option.none<CurrentPrice>();
  }
  const { identityKey, priceRef, revision } = price.definition;
  const selector = identityKey.priceGroupSelector;
  if (selector.kind !== 'PRICE_GROUP') {
    return Option.none<CurrentPrice>();
  }
  const assertion = yield* acquireSymmyReadAssertion(admission, 'pricing', source.legalEntityId);
  const result = yield* executePriceScheduleWithAuthorization(
    { priceRef },
    `Bearer ${Redacted.value(assertion.assertion)}`,
    yield* newRequestIdentifier,
    { baseUrl: assertion.apiBaseUrl, compositionRevision: assertion.compositionRevision },
  ).pipe(
    Effect.map(Option.some),
    Effect.catchTag('PriceScheduleNotFoundProblem', () => Effect.succeed(Option.none())),
    Effect.mapError(mapSymmyOwnerReadProblem),
  );
  if (
    Option.isNone(result) ||
    (result.value.outcome !== 'PRICE_SCHEDULE_CURRENT' && result.value.outcome !== 'PRICE_SCHEDULE_GAP')
  ) {
    return Option.none<CurrentPrice>();
  }
  const { current, scheduleRevision } = result.value.schedule;
  return current === undefined || current.definition.revision.revisionId !== provenance.canonicalLink.revisionId
    ? Option.none<CurrentPrice>()
    : Option.some<CurrentPrice>({
        amount: revision.monetaryAmount.amount,
        channelId: identityKey.commercialScope.channelId,
        currencyCode: identityKey.currencyCode,
        currentSourceAssertionId: provenance.evidence.sourceAssertion.sourceAssertionId,
        effectivePeriod: current.effectivePeriod,
        marketId: identityKey.commercialScope.marketId,
        priceGroupRef: selector.priceGroupRef,
        priceRef,
        revision: current.definition.revision.revision,
        revisionId: current.definition.revision.revisionId,
        scheduleRevision,
        sellingLegalEntityId: identityKey.commercialScope.sellingLegalEntityId,
        sourceRecordRef: provenance.evidence.sourceAssertion.sourceRecord.sourceRecordRef,
        unitBasis: identityKey.unitBasis,
        variantRef: identityKey.catalogSelection.variantRef,
      });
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

const priceKey = (variantId: string, currencyCode: string) => `${variantId}\u0000${currencyCode}`;

/** The variant and currency of every row the request writes to the list of one code. */
const wantedPriceKeys = (lists: PriceFactsInput['lists'], code: string, variants: readonly Variant[]) => {
  const variantIds = new Map(variants.map(({ sku, variantRef }) => [sku, variantRef.resourceId]));
  const keys = new Set<string>();
  for (const list of lists) {
    for (const { currencyCode, sku } of list.code === code ? list.prices : []) {
      const variantId = variantIds.get(sku);
      if (variantId !== undefined) {
        keys.add(priceKey(variantId, currencyCode));
      }
    }
  }
  return keys;
};

/** The current prices of the wanted variants and currencies of each list, read in the price list route's scope. */
const readCurrentPrices = Effect.fn('SymmyPriceFacts.currentPrices')(function* currentPrices(
  input: {
    readonly admission: SymmyIngressAdmission;
    readonly scope: SymmySourceReadScope;
    readonly wanted: readonly {
      readonly keys: ReadonlySet<string>;
      readonly priceGroupRef: PriceList['priceGroupRef'];
    }[];
  },
  newRequestIdentifier: RequestIdentifier,
) {
  const { admission, scope, wanted } = input;
  const source = yield* configuredPriceSource(scope);
  if (Option.isNone(source)) {
    return yield* Effect.fail(symmyUnsupportedProblem('projection_not_configured'));
  }
  const candidates = yield* Effect.forEach(
    wanted.filter(({ keys }) => keys.size > 0),
    ({ keys, priceGroupRef }) =>
      readSourcePrices({ admission, priceGroupRef, scope, source: source.value }, newRequestIdentifier).pipe(
        Effect.map((prices) =>
          prices.filter(
            ({ price }) =>
              price.outcome === 'PRICE_DEFINITION_CURRENT' &&
              keys.has(
                priceKey(
                  price.definition.identityKey.catalogSelection.variantRef.resourceId,
                  price.definition.identityKey.currencyCode,
                ),
              ),
          ),
        ),
      ),
    { concurrency: 1 },
  );
  const prices = yield* forEachOwnerRead(candidates.flat(), (held) =>
    readCurrentPrice({ admission, held, source: source.value }, newRequestIdentifier),
  );
  return prices.flatMap(Option.toArray);
});

const readExistingLists = Effect.fn('SymmyPriceFacts.existingLists')(function* existingLists(
  read: {
    readonly existing: readonly { readonly code: string; readonly priceGroupRef: PriceList['priceGroupRef'] }[];
    readonly input: PriceFactsInput;
    readonly variants: readonly Variant[];
  },
  newRequestIdentifier: RequestIdentifier,
) {
  const { existing, input, variants } = read;
  const { admission } = input;
  const scope = yield* input.priceReadScope;
  yield* requireRouteRead(scope, priceGroupModule, 'pricing.price-group-catalog.api.price-group-definition');
  yield* requireRouteRead(scope, pricingModule, 'commerce.pricing.api.price-schedule');
  yield* requireRouteRead(scope, pricingModule, 'commerce.pricing.api.price-group-source-prices');
  const lists = yield* forEachOwnerRead(existing, ({ code, priceGroupRef }) =>
    readDefinition({ admission, code, priceGroupRef }, newRequestIdentifier),
  );
  // Only the prices the request names are read further: a variant and currency of a row of that list.
  const wanted = existing.map(({ code, priceGroupRef }) => ({
    keys: wantedPriceKeys(input.lists, code, variants),
    priceGroupRef,
  }));
  if (wanted.every(({ keys }) => keys.size === 0)) {
    return { lists, prices: [] };
  }
  return { lists, prices: yield* readCurrentPrices({ admission, scope, wanted }, newRequestIdentifier) };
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
      Effect.map((priceGroupRef) => ({ code, priceGroupRef })),
    ),
  );
  if (input.listsMustExist && groups.some(({ priceGroupRef }) => Option.isNone(priceGroupRef))) {
    return yield* Effect.fail(priceListForbidden);
  }

  const skus = [...new Set(named.flatMap(({ prices }) => prices.map(({ sku }) => sku)))];
  const variants = skus.length === 0 ? [] : yield* readVariants(input, skus, newRequestIdentifier);

  const existing = groups.flatMap(({ code, priceGroupRef }) =>
    Option.isSome(priceGroupRef) ? [{ code, priceGroupRef: priceGroupRef.value }] : [],
  );
  const held =
    existing.length === 0
      ? { lists: [], prices: [] }
      : yield* readExistingLists({ existing, input, variants }, newRequestIdentifier);

  return yield* Schema.decodeUnknownEffect(Schema.toType(SymmyPriceFactsSchema))({
    lists: held.lists,
    prices: held.prices,
    variants,
  }).pipe(Effect.catchTag('SchemaError', () => Effect.fail(symmyUnavailableProblem)));
});

export interface ProductPriceFactsInput {
  readonly admission: SymmyIngressAdmission;
  readonly catalog: SymmyProductCatalogFacts;
  readonly priceGroups: SymmyProductPriceGroupFacts;
  readonly priceReadScope: ReadScope;
  readonly products: SymmyProductRows;
}

/**
 * The prices the named lists already hold for the variants Catalog already holds, so a product sent again changes
 * them or leaves them instead of defining them twice. A base price names no list and Pricing offers no read of it.
 */
export const readSymmyProductPriceFacts = Effect.fn('SymmyPriceFacts.productPrices')(function* productPrices(
  input: ProductPriceFactsInput,
  newRequestIdentifier: RequestIdentifier,
): Effect.fn.Return<SymmyPriceFacts, SymmyIngressProblem> {
  const { admission, catalog, priceGroups, products } = input;
  const held = new Map(
    catalog.products.flatMap(({ variants }) => variants.map(({ recordId, variantId }) => [recordId, variantId])),
  );
  const rows = yield* Effect.forEach(
    products.flatMap(({ variants }) => variants),
    ({ identifier, prices }) =>
      symmyNamedSourceRecordId('variant', identifier, digest).pipe(
        Effect.map((recordId) => ({ prices, variantId: held.get(recordId) })),
      ),
    { concurrency: 1 },
  );
  const wanted = priceGroups.map(({ code, priceGroupRef }) => ({
    keys: new Set(
      rows.flatMap(({ prices, variantId }) =>
        variantId === undefined
          ? []
          : prices.flatMap(({ currencyCode, priceGroupCode }) =>
              priceGroupCode === code ? [priceKey(variantId, currencyCode)] : [],
            ),
      ),
    ),
    priceGroupRef,
  }));
  if (wanted.every(({ keys }) => keys.size === 0)) {
    return { lists: [], prices: [], variants: [] };
  }
  const scope = yield* input.priceReadScope;
  yield* requireRouteRead(scope, pricingModule, 'commerce.pricing.api.price-schedule');
  yield* requireRouteRead(scope, pricingModule, 'commerce.pricing.api.price-group-source-prices');
  const prices = yield* readCurrentPrices({ admission, scope, wanted }, newRequestIdentifier);
  return { lists: [], prices, variants: [] };
});
