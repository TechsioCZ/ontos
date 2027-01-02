import type { ProductPageItem } from '@app/catalog/api/product-page';
import { ProductPageRequestSchema } from '@app/catalog/api/product-page';
import { executeProductPage } from '@app/catalog/api/product-page-client';
import { executePriceGroupSourceAssociations } from '@app/price-group-catalog/api/client';
import type { PriceGroupSourceAssociationsResponse } from '@app/price-group-catalog/apis/price-group-source-associations';
import { CatalogPagePriceItemSchema, CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type {
  CatalogPagePrice,
  CatalogPagePricesRequest,
  CatalogPagePricesResponse,
  StaffPriceLists,
  StaffPriceListResult,
} from '@app/pricing-contracts/catalog-page-prices';
import { executeCatalogPagePrices } from '@app/pricing-contracts/catalog-page-prices/client';
import { definePageData } from '@app/shared-contracts/page-data';
import { browserRuntime } from '../../../../runtime/browser-effect-runtime.ts';
import { releaseGone } from '@app/shared-contracts';
import { Array as Arr, Effect, Match, Option, Predicate, Schema } from 'effect';
import type { PriceListItemEncoded, PriceListTarget, ProductRecord } from '../../../../../shared/apis/records.ts';
import { executeRecords } from '../../../../api/records-consumer.ts';
import { isSymmyImported } from './symmy-product.ts';
import { newUuid } from './browser-crypto.ts';
import type { readProductRecord } from './product-reads.ts';
import { priceScopes, stockSources } from './symmy-company-reads.ts';

// The price-list route enrolled for the AKROS configuration. Its record key is the Symmy list code,
// distinct from both the owner's business code and the historic shop's numbered lists.
const source = { issuer: 'symmy-akros', namespace: 'akros-erp', routeId: '9e355544-4242-4704-a9d3-0ef0832fc328' };
const batchSize = 100;

type Association = PriceGroupSourceAssociationsResponse['associations'][number];
export type PriceScope = Effect.Success<typeof priceScopes>['scopes'][number];
const PriceListFailureSchema = Schema.Literals([
  'denied',
  'notFound',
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
  const { retiredAt } = group.lifecycle;
  const { effectiveTo } = group.definition.effectivePeriod;
  return {
    activeFrom:
      group.lifecycle.activeFrom > group.definition.effectivePeriod.effectiveFrom
        ? group.lifecycle.activeFrom
        : group.definition.effectivePeriod.effectiveFrom,
    businessCode: group.businessCode,
    code: sourceCorrelation.recordKey,
    effectiveTo: retiredAt !== null && (effectiveTo === null || retiredAt < effectiveTo) ? retiredAt : effectiveTo,
    id: priceGroupRef.resourceId,
    name: group.definition.displayName,
    priceGroupRef,
    retired: group.lifecycle.state === 'RETIRED',
  };
};
type Group = NonNullable<ReturnType<typeof listOf>>;
export type PriceList = Group & {
  readonly products: number;
  readonly status: 'current' | 'scheduled' | 'retired';
  readonly variants: number;
};

const readAssociations = Effect.fn('Merchandise.priceGroups')(function* read(offset: number) {
  const page = yield* executePriceGroupSourceAssociations({ ...source, limit: batchSize, offset }, yield* newUuid).pipe(
    Effect.mapError(priceListFailure),
  );
  if (
    page.offset !== offset ||
    page.limit !== batchSize ||
    page.associations.length !== Math.min(batchSize, page.count - offset)
  ) {
    return yield* Effect.fail('unavailable' as const);
  }
  return page;
});

const basisFor = (scope: PriceScope, tenantId: string) => ({
  quantity: scope.unitQuantity,
  unitRef: {
    moduleId: 'commerce.catalog' as const,
    resourceId: scope.unitId,
    resourceType: 'commerce.catalog.product-unit' as const,
    tenantId,
  },
});

const statusAt = (group: Group, at: string): PriceList['status'] => {
  if (group.retired || (group.effectiveTo !== null && group.effectiveTo <= at)) {
    return 'retired';
  }
  return group.activeFrom > at ? 'scheduled' : 'current';
};

/** Counts come from Pricing, not the number of sources, schedule revisions or imported products. */
const readContents = Effect.fn('Merchandise.priceListContents')(function* read(
  scope: PriceScope,
  groups: readonly Group[],
  page?: StaffPriceLists['page'],
) {
  const tenantId = groups[0]?.priceGroupRef.tenantId;
  if (tenantId === undefined || groups.some(({ priceGroupRef }) => priceGroupRef.tenantId !== tenantId)) {
    return yield* Effect.fail('unavailable' as const);
  }
  const refs = { groups: groups.map((group) => group.priceGroupRef), unitBasis: basisFor(scope, tenantId) };
  const request = Schema.decodeUnknownOption(CatalogPagePricesRequestSchema)({
    channelId: scope.channelId,
    currencyCode: scope.currencyCode,
    items: [],
    marketId: scope.marketId,
    priceLists: page === undefined ? refs : { ...refs, page },
  });
  if (Option.isNone(request)) {
    return yield* Effect.fail('scopeUnavailable' as const);
  }
  const answer = yield* executeCatalogPagePrices(request.value, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  if (
    !Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED') ||
    answer.priceLists === undefined ||
    answer.dealerDiscountBps !== undefined ||
    answer.priceLists.counts.length !== groups.length
  ) {
    return yield* Effect.fail('unavailable' as const);
  }
  const lists: PriceList[] = [];
  for (const [index, group] of groups.entries()) {
    const count = answer.priceLists.counts[index];
    if (
      count === undefined ||
      count.priceGroupRef.resourceId !== group.id ||
      count.priceGroupRef.tenantId !== tenantId ||
      count.products > count.variants
    ) {
      return yield* Effect.fail('unavailable' as const);
    }
    lists.push({
      ...group,
      products: count.products,
      status: statusAt(group, answer.effectiveAt),
      variants: count.variants,
    });
  }
  return { at: answer.effectiveAt, entries: answer.priceLists.entries, lists };
});

/** Resolve company once per directory. Page the small directory in memory so current groups always precede
 * ended ones, even across owner pages. Product data isn't requested until a staff member opens a list. */
export const readPriceGroups = Effect.fn('Merchandise.readPriceGroups')(function* read() {
  const [{ customerConfigurationIds }, { scopes }] = yield* Effect.all([stockSources, priceScopes], {
    concurrency: 2,
  }).pipe(Effect.mapError(priceListFailure));
  if (customerConfigurationIds.length !== 1 || customerConfigurationIds[0] !== 'akros') {
    return yield* Effect.fail('notConfigured' as const);
  }
  const [scope] = scopes;
  if (scope === undefined || scopes.length !== 1) {
    return yield* Effect.fail('scopeUnavailable' as const);
  }
  const first = yield* readAssociations(0);
  const groups = new Map<string, Group>();
  const codes = new Set<string>();
  const offsets = Array.from(
    { length: Math.max(0, Math.ceil(first.count / batchSize) - 1) },
    (_, index) => (index + 1) * batchSize,
  );
  const rest = yield* Effect.forEach(offsets, (offset) => readAssociations(offset), { concurrency: 2 });
  for (const part of [first, ...rest]) {
    if (part.count !== first.count) {
      return yield* Effect.fail('unavailable' as const);
    }
    for (const association of part.associations) {
      const group = listOf(association);
      if (group === null || codes.has(group.code)) {
        return yield* Effect.fail('unavailable' as const);
      }
      codes.add(group.code);
      groups.set(group.id, group);
    }
  }
  return { groups: [...groups.values()], scope };
});
export type PriceGroups = Effect.Success<ReturnType<typeof readPriceGroups>>;

/** Only group metadata is prepared by the shell. Never cache prices across navigation or company changes. */
export const priceGroupData = definePageData({
  changesFrom: ['price-group-catalog', 'pricing', 'symmy-integration'],
  key: (scope: string) => scope,
  load: () => readPriceGroups(),
  maxEntries: 4,
  retainStale: false,
  runtime: browserRuntime,
});

export const readPriceLists = Effect.fn('Merchandise.readPriceLists')(function* read({ groups, scope }: PriceGroups) {
  const batches = yield* Effect.forEach(Arr.chunksOf(groups, batchSize), (batch) => readContents(scope, batch), {
    concurrency: 2,
  });
  return { lists: batches.flatMap(({ lists }) => lists), scope };
});

/** Catalog identities are not staff route IDs. Only the current company's records read can supply those. */
const readTargets = Effect.fn('Merchandise.priceListTargets')(function* read(
  tenantId: string,
  items: readonly PriceListItemEncoded[],
) {
  const targets = new Map<string, PriceListTarget>();
  if (items.length === 0) {
    return targets;
  }
  const { actorPrincipalRef, priceListTargets } = yield* executeRecords(
    { view: { limit: 0, ordersLimit: 0, priceListItems: items } },
    yield* newUuid,
  ).pipe(Effect.mapError(priceListFailure));
  if (actorPrincipalRef.tenantId !== tenantId || priceListTargets === undefined) {
    return yield* Effect.fail('unavailable' as const);
  }
  const requested = new Set(items.map((item) => item.catalogVariantId));
  for (const target of priceListTargets) {
    if (!requested.delete(target.catalogVariantId)) {
      return yield* Effect.fail('unavailable' as const);
    }
    targets.set(target.catalogVariantId, target);
  }
  return targets;
});

const entryPresentation = (
  item: ProductPageItem | undefined,
  variant: ProductPageItem['variants'][number] | undefined,
) => {
  const title = item?.localized.kind === 'PRESENT' ? item.localized.name : item?.name;
  const name = variant?.localized.kind === 'PRESENT' ? variant.localized.name : title;
  const skus =
    variant === undefined || variant.lifecycle === 'RETIRED'
      ? []
      : [...new Set([variant.displaySku, variant.sku].filter((sku) => sku !== undefined))];
  return { name: variant === undefined ? undefined : name, sku: variant?.displaySku ?? variant?.sku, skus };
};

const resolveEntries = Effect.fn('Merchandise.resolvePriceListEntries')(function* resolve(
  list: PriceList,
  entries: StaffPriceListResult['entries'],
  locale: string,
) {
  const productIds = [...new Set(entries.map(({ catalogSelection }) => catalogSelection.productRef.resourceId))];
  if (productIds.length === 0) {
    return { links: readTargets(list.priceGroupRef.tenantId, []), list, rows: [] };
  }
  const request = Schema.decodeUnknownOption(ProductPageRequestSchema)({
    lifecycles: ['ACTIVE', 'DRAFT'],
    limit: productIds.length,
    locale,
    offset: 0,
    productIds,
  });
  if (Option.isNone(request)) {
    return yield* Effect.fail('unavailable' as const);
  }
  const catalog = yield* executeProductPage(request.value, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  const products = new Map(catalog.items.map((item) => [item.productRef.resourceId, item]));
  if (products.size !== catalog.items.length) {
    return yield* Effect.fail('unavailable' as const);
  }
  const seen = new Set<string>();
  const rows = [];
  const items: PriceListItemEncoded[] = [];
  for (const { amount, catalogSelection, effectiveFrom } of entries) {
    const variantId = catalogSelection.variantRef.resourceId;
    const item = products.get(catalogSelection.productRef.resourceId);
    if (seen.has(variantId) || (item !== undefined && item.productRef.tenantId !== list.priceGroupRef.tenantId)) {
      return yield* Effect.fail('unavailable' as const);
    }
    seen.add(variantId);
    const variants = item?.variants.filter(({ variantRef }) => variantRef.resourceId === variantId);
    if (variants?.some(({ variantRef }) => variantRef.tenantId !== list.priceGroupRef.tenantId) === true) {
      return yield* Effect.fail('unavailable' as const);
    }
    const { name, sku, skus } = entryPresentation(item, variants?.length === 1 ? variants[0] : undefined);
    if (skus.length > 0) {
      items.push({ catalogProductId: catalogSelection.productRef.resourceId, catalogVariantId: variantId, skus });
    }
    rows.push({ amount, effectiveFrom, id: variantId, name, sku });
  }
  // Keep the lookup lazy: prices render even if the staff product read is slow or denied.
  return { links: readTargets(list.priceGroupRef.tenantId, items), list, rows };
});

/** Only the distinct Products on this page go to Catalog. Match both references; never substitute a sibling. */
export const readPriceListDetail = Effect.fn('Merchandise.priceListDetail')(function* detail(
  directory: PriceGroups,
  id: string,
  page: NonNullable<StaffPriceLists['page']>,
  locale: string,
) {
  const group = directory.groups.find((list) => list.id === id);
  if (group === undefined) {
    return yield* Effect.fail('notFound' as const);
  }
  const { at, entries, lists } = yield* readContents(directory.scope, [group], page);
  const [list] = lists;
  if (
    list === undefined ||
    entries.length !== Math.max(0, Math.min(page.limit, list.variants - page.offset)) ||
    entries.some(
      ({ catalogSelection, effectiveFrom }) =>
        catalogSelection.productRef.tenantId !== group.priceGroupRef.tenantId ||
        catalogSelection.variantRef.tenantId !== group.priceGroupRef.tenantId ||
        effectiveFrom > at,
    )
  ) {
    return yield* Effect.fail('unavailable' as const);
  }
  return yield* resolveEntries(list, entries, locale);
});
export type PriceEntry = Effect.Success<ReturnType<typeof readPriceListDetail>>['rows'][number] & {
  readonly target: PriceListTarget | undefined;
};

/** A grouped shop product can hold variants of different Catalog parents. Never price a sibling or scan the catalog. */
const readSelection = Effect.fn('Merchandise.priceListSelection')(function* select(variantId: string) {
  const decoded = Schema.decodeUnknownOption(ProductPageRequestSchema)({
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

/** The exact prices one list has for these Catalog variants, in the given order; the list must be a current one. */
export const readPriceListPrices = Effect.fn('Merchandise.readPriceListPrices')(function* read(
  { groups, scope }: PriceGroups,
  listId: string,
  selections: readonly { readonly catalogProductId: string; readonly catalogVariantId: string }[],
) {
  const group = groups.find((list) => list.id === listId);
  if (group === undefined) {
    return yield* Effect.fail('notFound' as const);
  }
  const { priceGroupRef } = group;
  const { tenantId } = priceGroupRef;
  const ref = <Kind extends string>(resourceType: Kind, resourceId: string) => ({
    moduleId: 'commerce.catalog' as const,
    resourceId,
    resourceType,
    tenantId,
  });
  const decoded = Schema.decodeUnknownOption(CatalogPagePricesRequestSchema)({
    channelId: scope.channelId,
    currencyCode: scope.currencyCode,
    items: selections.map(({ catalogProductId, catalogVariantId }) => ({
      catalogSelection: {
        productRef: ref('commerce.catalog.product', catalogProductId),
        variantRef: ref('commerce.catalog.variant', catalogVariantId),
      },
      unitBasis: basisFor(scope, tenantId),
    })),
    marketId: scope.marketId,
    priceGroupRef,
  });
  if (Option.isNone(decoded)) {
    return yield* Effect.fail('unavailable' as const);
  }
  const request = decoded.value;
  const answer = yield* executeCatalogPagePrices(request, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  if (!Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED') || answer.prices.length !== request.items.length) {
    return yield* Effect.fail('unavailable' as const);
  }
  return Arr.zipWith(request.items, answer.prices, (item, price) =>
    exactListPrice({ ...request, items: [item] }, { ...answer, prices: [price] }),
  );
});

export type ComparedList = Group & { readonly price: ListPrice };

const readGroupBatch = Effect.fn('Merchandise.readGroupBatch')(function* read(
  request: CatalogPagePricesRequest,
  groups: readonly Group[],
) {
  const batch = Schema.decodeUnknownOption(CatalogPagePricesRequestSchema)({
    ...request,
    compareGroups: groups.map((group) => group.priceGroupRef),
  });
  if (Option.isNone(batch)) {
    return yield* Effect.fail('unavailable' as const);
  }
  const answer = yield* executeCatalogPagePrices(batch.value, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  if (!Predicate.isTagged(answer, 'CATALOG_PAGE_PRICED')) {
    return groups.map((group): ComparedList => ({ ...group, price: { state: 'configuration' } }));
  }
  if (answer.prices.length !== groups.length) {
    return yield* Effect.fail('unavailable' as const);
  }
  const lists: ComparedList[] = [];
  for (const [index, group] of groups.entries()) {
    const item = answer.prices[index];
    if (item === undefined) {
      return yield* Effect.fail('unavailable' as const);
    }
    const status = statusAt(group, answer.effectiveAt);
    lists.push({
      ...group,
      price:
        status === 'current'
          ? exactListPrice({ ...request, priceGroupRef: group.priceGroupRef }, { ...answer, prices: [item] })
          : { state: status },
    });
  }
  return lists;
});

/** Global product counts say nothing about this SKU. Use Pricing's clock to skip inactive lists,
 * then resolve all current groups in batches before applying any table filter or page. */
export const readPriceComparison = Effect.fn('Merchandise.readPriceComparison')(function* compare(
  variantId: string,
  { groups, scope }: PriceGroups,
) {
  const selection = yield* readSelection(variantId);
  const { tenantId } = selection.productRef;
  if (groups.some(({ priceGroupRef }) => priceGroupRef.tenantId !== tenantId)) {
    return yield* Effect.fail('unavailable' as const);
  }
  const decoded = Schema.decodeUnknownOption(CatalogPagePricesRequestSchema)({
    channelId: scope.channelId,
    currencyCode: scope.currencyCode,
    items: [{ catalogSelection: selection, unitBasis: basisFor(scope, tenantId) }],
    marketId: scope.marketId,
  });
  if (Option.isNone(decoded)) {
    return yield* Effect.fail('scopeUnavailable' as const);
  }
  const request = decoded.value;
  const base = yield* executeCatalogPagePrices(request, yield* newUuid).pipe(Effect.mapError(priceListFailure));
  const active: Group[] = [];
  const inactive: ComparedList[] = [];
  for (const group of groups) {
    const status = statusAt(group, base.effectiveAt);
    if (status === 'current') {
      active.push(group);
    } else {
      inactive.push({ ...group, price: { state: status } });
    }
  }
  const batches = yield* Effect.forEach(Arr.chunksOf(active, batchSize), (batch) => readGroupBatch(request, batch), {
    concurrency: 2,
  });
  return { base: exactListPrice(request, base), lists: [...batches.flat(), ...inactive], scope };
});
export type PriceComparison = Effect.Success<ReturnType<typeof readPriceComparison>>;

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
