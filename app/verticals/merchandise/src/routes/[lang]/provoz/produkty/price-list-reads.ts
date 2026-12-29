import { ProductPageRequestSchema } from '@app/catalog/api/product-page';
import { executeProductPage } from '@app/catalog/api/product-page-client';
import { executePriceGroupSourceAssociations } from '@app/price-group-catalog/api/client';
import type { PriceGroupSourceAssociationsResponse } from '@app/price-group-catalog/apis/price-group-source-associations';
import { CatalogPagePriceItemSchema, CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type {
  CatalogPagePrice,
  CatalogPagePricesRequest,
  CatalogPagePricesResponse,
} from '@app/pricing-contracts/catalog-page-prices';
import { executeCatalogPagePrices } from '@app/pricing-contracts/catalog-page-prices/client';
import { releaseGone } from '@app/shared-contracts';
import { Effect, Match, Option, Predicate, Schema } from 'effect';
import type { ProductRecord } from '../../../../../shared/apis/records.ts';
import { isSymmyImported } from './symmy-product.ts';
import { newUuid } from './browser-crypto.ts';
import type { readProductRecord } from './product-reads.ts';
import { priceScopes, stockSources } from './symmy-company-reads.ts';

// The price-list route enrolled for the AKROS configuration. Its record key is the Symmy list code,
// distinct from both the owner's business code and the historic shop's numbered lists.
const source = { issuer: 'symmy-akros', namespace: 'akros-erp', routeId: '9e355544-4242-4704-a9d3-0ef0832fc328' };
export const priceListPageSize = 10;

type Association = PriceGroupSourceAssociationsResponse['associations'][number];
type Scope = Effect.Success<typeof priceScopes>['scopes'][number];
const PriceListFailureSchema = Schema.Literals([
  'denied',
  'unavailable',
  'reload',
  'notConfigured',
  'variantUnavailable',
  'scopeUnavailable',
]);
export type PriceListFailure = typeof PriceListFailureSchema.Type;
export const isPriceListFailure = Schema.is(PriceListFailureSchema);
type OwnerReadError = Effect.Error<
  | typeof stockSources
  | typeof priceScopes
  | ReturnType<typeof executePriceGroupSourceAssociations>
  | ReturnType<typeof executeCatalogPagePrices>
  | ReturnType<typeof executeProductPage>
  | ReturnType<typeof readProductRecord>
>;
export const priceListFailure = (error: OwnerReadError): PriceListFailure => {
  if (releaseGone(error)) {
    return 'reload';
  }
  return 'status' in error && (error.status === 401 || error.status === 403) ? 'denied' : 'unavailable';
};

const listOf = ({ group, priceGroupRef, sourceCorrelation }: Association) => {
  if (
    sourceCorrelation.issuer !== source.issuer ||
    sourceCorrelation.routeId !== source.routeId ||
    sourceCorrelation.namespace !== source.namespace ||
    group === undefined ||
    group.definition.priceGroupRef.tenantId !== priceGroupRef.tenantId ||
    group.definition.priceGroupRef.resourceId !== priceGroupRef.resourceId
  ) {
    return null;
  }
  return {
    activeFrom: group.lifecycle.activeFrom,
    businessCode: group.businessCode,
    code: sourceCorrelation.recordKey,
    name: group.definition.displayName,
    priceGroupRef,
    retired: group.lifecycle.state === 'RETIRED',
  };
};
export type PriceList = NonNullable<ReturnType<typeof listOf>>;

/** No price groups from a different company's route. Only the currently visible page ever fans out to Pricing. */
export const readPriceLists = Effect.fn('Merchandise.readPriceLists')(function* read(offset: number) {
  const { customerConfigurationIds } = yield* stockSources.pipe(Effect.mapError(priceListFailure));
  if (customerConfigurationIds.length !== 1 || customerConfigurationIds[0] !== 'akros') {
    return yield* Effect.fail('notConfigured' as const);
  }
  const page = yield* executePriceGroupSourceAssociations(
    { ...source, limit: priceListPageSize, offset },
    yield* newUuid,
  ).pipe(Effect.mapError(priceListFailure));
  const lists: PriceList[] = [];
  const codes = new Set<string>();
  for (const association of page.associations) {
    const list = listOf(association);
    if (list === null || codes.has(list.code)) {
      return yield* Effect.fail('unavailable' as const);
    }
    codes.add(list.code);
    lists.push(list);
  }
  if (
    page.offset !== offset ||
    page.limit !== priceListPageSize ||
    lists.length !== Math.min(priceListPageSize, page.count - offset)
  ) {
    return yield* Effect.fail('unavailable' as const);
  }
  return { count: page.count, lists };
});
export type PriceListPage = Effect.Success<ReturnType<typeof readPriceLists>>;

/** A grouped shop product can hold variants of different Catalog parents. Never price a sibling or scan the catalog. */
const readSelection = Effect.fn('Merchandise.priceListSelection')(function* select(variantId: string) {
  const decoded = Schema.decodeOption(ProductPageRequestSchema)({
    lifecycles: ['ACTIVE', 'DRAFT'],
    limit: 1,
    locale: 'cs',
    offset: 0,
    variantId,
  });
  if (Option.isNone(decoded)) {
    return yield* Effect.fail('variantUnavailable' as const);
  }
  const request = decoded.value;
  const page = yield* executeProductPage(request, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  const [item] = page.items;
  const variants = item?.variants.filter(({ variantRef }) => variantRef.resourceId === variantId);
  const variant = variants?.[0];
  if (
    page.count !== 1 ||
    page.items.length !== 1 ||
    item === undefined ||
    variants?.length !== 1 ||
    variant === undefined ||
    variant.lifecycle === 'RETIRED'
  ) {
    return yield* Effect.fail('variantUnavailable' as const);
  }
  return { productRef: item.productRef, variantRef: variant.variantRef };
});

type Found = Extract<CatalogPagePrice, { readonly _tag: 'PRICE_FOUND' }>;
export type ListPrice =
  | {
      readonly amount: string;
      readonly effectiveFrom: string;
      readonly state: 'found';
      readonly tiers: Found['quantityTiers'];
    }
  | { readonly state: 'absent' | 'conflict' | 'unavailable' | 'configuration' | 'retired' | 'scheduled' };
const sameItem = Schema.toEquivalence(CatalogPagePriceItemSchema);

const checkFound = (request: CatalogPagePricesRequest, price: Found, effectiveAt: string): ListPrice => {
  const { priceGroupSelector: selector, priceRevision: revision, quantityTiers } = price;
  const matches =
    selector.kind === 'NO_GROUP'
      ? request.priceGroupRef === undefined
      : selector.priceGroupRef.tenantId === request.priceGroupRef?.tenantId &&
        selector.priceGroupRef.resourceId === request.priceGroupRef.resourceId;
  if (
    !matches ||
    price.priceRef.tenantId !== price.catalogSelection.productRef.tenantId ||
    price.channelId !== request.channelId ||
    revision.monetaryAmount.currencyCode !== request.currencyCode ||
    revision.effectiveFrom > effectiveAt ||
    (Predicate.isTagged(quantityTiers, 'QUANTITY_TIERS_CURRENT') &&
      quantityTiers.tiers.some(({ unitPrice }) => unitPrice.currencyCode !== request.currencyCode))
  ) {
    return { state: 'unavailable' };
  }
  return {
    amount: revision.monetaryAmount.amount,
    effectiveFrom: revision.effectiveFrom,
    state: 'found',
    tiers: quantityTiers,
  };
};

/** A staff group query is exact. A missing group price must not turn into a guest price, including in the UI. */
const exactListPrice = (request: CatalogPagePricesRequest, answer: CatalogPagePricesResponse): ListPrice => {
  if (!Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED')) {
    return { state: 'configuration' };
  }
  const [item] = request.items;
  const [price] = answer.prices;
  if (
    item === undefined ||
    price === undefined ||
    request.items.length !== 1 ||
    answer.prices.length !== 1 ||
    request.customer !== undefined ||
    answer.dealerDiscountBps !== undefined ||
    !sameItem(item, price)
  ) {
    return { state: 'unavailable' };
  }
  return Match.value(price).pipe(
    Match.tagsExhaustive({
      NO_APPLICABLE_PRICE: (): ListPrice => ({ state: 'absent' }),
      PRICE_FOUND: (found) => checkFound(request, found, answer.effectiveAt),
      PRICING_CONFIGURATION_ERROR: (): ListPrice => ({ state: 'configuration' }),
      PRICING_CONFLICT: (): ListPrice => ({ state: 'conflict' }),
      PRICING_INDETERMINATE: (): ListPrice => ({ state: 'unavailable' }),
    }),
  );
};

const readExact = Effect.fn('Merchandise.exactListPrice')(function* load(request: CatalogPagePricesRequest) {
  const answer = yield* executeCatalogPagePrices(request, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  return {
    at: Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED') ? answer.effectiveAt : undefined,
    price: exactListPrice(request, answer),
  };
});

export const readPriceComparison = Effect.fn('Merchandise.readPriceComparison')(function* compare(
  variantId: string,
  lists: readonly PriceList[],
) {
  const [selection, { scopes }] = yield* Effect.all(
    [readSelection(variantId), priceScopes.pipe(Effect.mapError(priceListFailure))],
    { concurrency: 2 },
  );
  const [scope] = scopes;
  if (scope === undefined || scopes.length !== 1) {
    return yield* Effect.fail('scopeUnavailable' as const);
  }
  const { tenantId } = selection.productRef;
  if (lists.some(({ priceGroupRef }) => priceGroupRef.tenantId !== tenantId)) {
    return yield* Effect.fail('unavailable' as const);
  }
  const decoded = Schema.decodeOption(CatalogPagePricesRequestSchema)({
    channelId: scope.channelId,
    currencyCode: scope.currencyCode,
    items: [
      {
        catalogSelection: selection,
        unitBasis: {
          quantity: scope.unitQuantity,
          unitRef: {
            moduleId: 'commerce.catalog',
            resourceId: scope.unitId,
            resourceType: 'commerce.catalog.product-unit',
            tenantId,
          },
        },
      },
    ],
    marketId: scope.marketId,
  });
  if (Option.isNone(decoded)) {
    return yield* Effect.fail('scopeUnavailable' as const);
  }
  const request = decoded.value;
  const base = yield* readExact(request);
  const prices = yield* Effect.forEach(
    lists,
    (list) => {
      if (list.retired) {
        return Effect.succeed<ListPrice>({ state: 'retired' });
      }
      if (base.at === undefined) {
        return Effect.succeed<ListPrice>({ state: 'configuration' });
      }
      if (list.activeFrom > base.at) {
        return Effect.succeed<ListPrice>({ state: 'scheduled' });
      }
      return readExact({ ...request, priceGroupRef: list.priceGroupRef }).pipe(Effect.map(({ price }) => price));
    },
    { concurrency: 3 },
  );
  return { base: base.price, prices, scope };
});
export interface PriceComparison {
  readonly base: ListPrice;
  readonly prices: readonly ListPrice[];
  readonly scope: Scope;
}

export interface PriceListVariant {
  readonly catalogVariantId: string | undefined;
  readonly id: string;
  readonly name: string;
  readonly sku: string;
  readonly unit: string;
}

/** Staff stock rows omit both the Catalog link and variants lacking a local price. Neither a parent nor a
 * sibling can stand in for these variants: Pricing can still hold an exact group price for their saved ID. */
const groupedVariants = (product: ProductRecord): readonly PriceListVariant[] => {
  const records = product.variantRecords ?? [];
  const seen = new Set(records.map(({ id }) => id));
  if (seen.size !== records.length) {
    return [];
  }
  const links = new Map<string, string | undefined>();
  const withoutPrice: PriceListVariant[] = [];
  for (const variant of product.variants ?? []) {
    const { catalogVariantId, id, sku } = variant;
    if (id === undefined) {
      if (catalogVariantId !== undefined) {
        return [];
      }
      continue;
    }
    if (links.has(id)) {
      return [];
    }
    links.set(id, catalogVariantId);
    if (!seen.has(id) && catalogVariantId !== undefined) {
      if (sku === undefined) {
        return [];
      }
      withoutPrice.push({
        catalogVariantId,
        id,
        name: variant.name,
        sku,
        unit: variant.sourceUnit ?? variant.unit ?? product.unit,
      });
    }
  }
  return [
    ...records.map((record) => ({
      catalogVariantId: links.get(record.id),
      id: record.id,
      name: record.name,
      sku: record.sku,
      unit: record.sourceUnit ?? record.unit ?? product.unit,
    })),
    ...withoutPrice,
  ];
};

export const priceListVariants = (product: ProductRecord): readonly PriceListVariant[] => {
  if (!isSymmyImported(product) || product.catalogProductId === undefined) {
    return [];
  }
  if ((product.variantRecords?.length ?? 0) > 0 || (product.variants?.length ?? 0) > 0) {
    return groupedVariants(product);
  }
  return [
    {
      catalogVariantId: product.catalogVariantId,
      id: product.id,
      name: product.name,
      sku: product.sku,
      unit: product.sourceUnit ?? product.unit,
    },
  ];
};
