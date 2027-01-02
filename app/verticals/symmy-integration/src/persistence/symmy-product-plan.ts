import { exactHundredthsOf } from '@app/pricing-contracts/domain/exact-decimal';
import { compareQuantityTierDecimalValues } from '@app/pricing-contracts/domain/quantity-tier';
import { DateTime, Effect, Option, Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SYMMY_PRICE_REASON } from '../../shared/domain/symmy-price-list-batch.ts';
import { SYMMY_PRODUCT_REASON, isSymmyBasePrice } from '../../shared/domain/symmy-product-batch.ts';
import type {
  SymmyKeptPriceTier,
  SymmyKeptVariantSalesTerms,
  SymmyProductHintKind,
  SymmyProductPriceGroupFacts,
  SymmyProductRow,
  SymmyProductRows,
} from '../../shared/domain/symmy-product-batch.ts';
import { symmyStockUnit } from '../../shared/domain/symmy-stock-batch.ts';
import { symmyShopUnitOf } from '../../shared/domain/symmy-variant-unit.ts';
import { uuidFromDigest } from './derived-identity.ts';
import { enrolledItem, instant, priceContextOf, priceOperation } from './symmy-price-list-plan.ts';
import type { Digest, PriceContext } from './symmy-price-list-plan.ts';

const catalogModule = 'commerce.catalog';
export const createProductOperation = {
  entrypointKey: 'commerce.catalog.create-product',
  moduleId: catalogModule,
  schemaVersion: '2',
} as const;
export const createVariantOperation = {
  entrypointKey: 'commerce.catalog.create-variant',
  moduleId: catalogModule,
  schemaVersion: '2',
} as const;
export const updateProductOperation = {
  entrypointKey: 'commerce.catalog.update-product',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const categoryAssignmentOperation = {
  entrypointKey: 'commerce.catalog.add-product-category-assignment',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const confirmGtinOperation = {
  entrypointKey: 'commerce.catalog.confirm-gtin',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const variantFactsOperation = {
  entrypointKey: 'commerce.catalog.set-variant-localized-facts',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const productFactsOperation = {
  entrypointKey: 'commerce.catalog.set-product-localized-facts',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const variantSkuOperation = {
  entrypointKey: 'commerce.catalog.assign-sku',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
const readinessOperation = (entrypointKey: string) => ({
  entrypointKey: `commerce.catalog.${entrypointKey}`,
  moduleId: catalogModule,
  schemaVersion: '1',
});
export const readinessOperations = [
  readinessOperation('govern-variant-axes'),
  readinessOperation('confirm-variant-combination'),
  productFactsOperation,
  updateProductOperation,
  readinessOperation('set-product-unit-target-divisibility'),
  readinessOperation('decide-product-type-unnecessary'),
] as const;

export const provisionStockItemOperation = {
  entrypointKey: 'commerce.inventory.provision-source-stock-item',
  moduleId: 'commerce.inventory',
  schemaVersion: '1',
} as const;

const productCreateKey = 'product-create';
const productUpdateKey = 'product-update';
const variantCreateKey = 'variant-create';
const variantSkuKey = 'variant-sku';
const priceDefineKey = 'price-define';
const MAX_RECORD_LENGTH = 300;

type Source = Pick<SymmyFixtureExecutionPlan['items'][number]['source'], 'issuerId' | 'sourceNamespace'>;
type Variant = SymmyProductRow['variants'][number];
type VariantPrice = Variant['prices'][number];

/** A literal key that only exists when it has a value, so no absent value is ever written as undefined. */
const present = <Value>(key: string, value: Value | undefined): Readonly<Record<string, Value>> =>
  value === undefined ? {} : { [key]: value };

/** What the route enrolls for the products: where each kind of record lives, and the price grants when it has them. */
interface Enrollment {
  readonly catalogReadiness: SymmyFixtureExecutionPlan['catalogReadiness'];
  readonly inventorySource: SymmyFixtureExecutionPlan['inventorySource'];
  readonly mappingRevision: string;
  readonly prices: Option.Option<PriceContext>;
  readonly routeScope: string;
  readonly source: Source;
}

const sameSource = (left: Source, right: Source) =>
  left.issuerId === right.issuerId && left.sourceNamespace === right.sourceNamespace;

/** The one issuer and namespace every catalog record of the request shares, or none when the route enrolls less. */
const catalogSource = (rows: SymmyProductRows, template: SymmyFixtureExecutionPlan): Option.Option<Source> => {
  const variants = rows.flatMap(({ variants: rowVariants }) => rowVariants);
  const updates = rows.some((row) => row.lifecycle === 'ACTIVE' || row.lifecycle === 'RETIRED');
  const texts = variants.some(({ localized }) => localized.length > 0);
  const productTexts = rows.some(({ localized }) => (localized ?? []).length > 0);
  const skus = variants.some(({ sku }) => sku !== undefined);
  const further = rows.some(({ variants: rowVariants }) => rowVariants.length > 1);
  const product = enrolledItem(template, 'PRODUCT', createProductOperation);
  const required = [
    ...(rows.some(({ categories }) => (categories?.length ?? 0) > 0)
      ? [enrolledItem(template, 'PRODUCT', categoryAssignmentOperation)]
      : []),
    ...(updates ? [enrolledItem(template, 'PRODUCT', updateProductOperation)] : []),
    ...(productTexts ? [enrolledItem(template, 'PRODUCT', productFactsOperation)] : []),
    ...(further ? [enrolledItem(template, 'VARIANT', createVariantOperation)] : []),
    ...(texts ? [enrolledItem(template, 'VARIANT', variantFactsOperation)] : []),
    ...(skus ? [enrolledItem(template, 'VARIANT', variantSkuOperation)] : []),
    ...(variants.some(({ gtin }) => gtin !== undefined)
      ? [enrolledItem(template, 'VARIANT', confirmGtinOperation)]
      : []),
  ];
  return Option.isSome(product) &&
    required.every((item) => Option.isSome(item) && sameSource(item.value.source, product.value.source))
    ? Option.some({ issuerId: product.value.source.issuerId, sourceNamespace: product.value.source.sourceNamespace })
    : Option.none();
};

/**
 * The source record id of the identifier the body names, never of the request: a re-sent row under a new key is
 * the same record. An identifier too long or untrimmed for a record id is named by its digest, which is as stable.
 */
const recordIdOf = Effect.fn('SymmyProductPlan.recordId')(function* recordIdOf<Failure>(
  entity: 'product' | 'variant',
  identifier: { readonly type: string; readonly value: string },
  digest: Digest<Failure>,
) {
  const named = `${entity}:${identifier.type}:${identifier.value}`;
  if (named.length <= MAX_RECORD_LENGTH && named === named.trim()) {
    return named;
  }
  return `symmy-${entity}:${yield* digest(named)}`;
});

const trimTrailingZeros = (quantity: string) =>
  quantity.includes('.') ? quantity.replace(/(?<!0)0+$/u, '').replace(/\.$/u, '') : quantity;

/** The price list each named price group code resolves to, by code. */
type PriceGroupsByCode = ReadonlyMap<string, SymmyProductPriceGroupFacts[number]['priceGroupRef']>;
const noPriceGroups: PriceGroupsByCode = new Map();

/** The facts of one price once the route and the body together have named every part of its identity. */
interface ResolvedPrice {
  readonly channelId: NonNullable<NonNullable<VariantPrice['commercialScope']>['channelId']>;
  readonly groupCode: string | undefined;
  readonly marketId: NonNullable<NonNullable<VariantPrice['commercialScope']>['marketId']>;
  readonly policy: Pick<PriceContext['priceSource'], 'mapping' | 'sourceAuthority'>;
  readonly price: VariantPrice;
  readonly priceGroupRef: SymmyProductPriceGroupFacts[number]['priceGroupRef'] | undefined;
  readonly unitBasis: NonNullable<VariantPrice['unitBasis']>;
}

/**
 * Names every part of a price identity from the body, then the route default. A price that cannot be named
 * completely, names another selling legal entity than the route's or names a price group the route's source
 * did not create is not written: it is reported as unsupported, never given a guess.
 */
const resolvePrice = (
  price: VariantPrice,
  context: PriceContext,
  groups: PriceGroupsByCode,
): Option.Option<ResolvedPrice> => {
  const { defaults } = context.priceSource;
  const channelId = price.commercialScope?.channelId ?? defaults?.commercialScope.channelId;
  const marketId = price.commercialScope?.marketId ?? defaults?.commercialScope.marketId;
  const unitBasis = price.unitBasis ?? defaults?.unitBasis;
  const priceGroupRef = price.priceGroupCode === undefined ? undefined : groups.get(price.priceGroupCode);
  const policy = price.priceGroupCode === undefined ? context.priceSource : context.priceSource.groupPolicy;
  const sellingLegalEntityId = price.commercialScope?.sellingLegalEntityId;
  return policy === undefined ||
    channelId === undefined ||
    marketId === undefined ||
    unitBasis === undefined ||
    (sellingLegalEntityId !== undefined && sellingLegalEntityId !== context.legalEntityId) ||
    (price.priceGroupCode !== undefined && priceGroupRef === undefined)
    ? Option.none()
    : Option.some({
        channelId,
        groupCode: price.priceGroupCode,
        marketId,
        policy,
        price,
        priceGroupRef,
        unitBasis,
      });
};

/** The stable identity of a price of a variant, so a replay of the same price keeps one source record. */
const priceIdentity = (variantRecord: string, resolved: ResolvedPrice): string =>
  [
    variantRecord,
    resolved.price.currencyCode,
    resolved.groupCode ?? '',
    resolved.channelId,
    resolved.marketId,
    resolved.unitBasis.unitRef.resourceId,
    trimTrailingZeros(resolved.unitBasis.quantity),
  ]
    .map((part) => `${part.length}:${part}`)
    .join('');

interface ProductFacts<Failure> {
  readonly digest: Digest<Failure>;
  readonly enrollment: Enrollment;
  readonly groups: PriceGroupsByCode;
  readonly idempotencyKey: string;
  readonly importedAt: DateTime.Utc;
  readonly index: number;
  readonly row: SymmyProductRow;
  readonly tenantId: string;
}

/**
 * A variant with its identities: the record and the Variant reference come from its identifier, only the
 * occurrence of this request comes from the key and the positions.
 */
interface PlannedVariant {
  readonly occurrenceId: string;
  readonly record: string;
  readonly ref: {
    readonly moduleId: string;
    readonly resourceId: string;
    readonly resourceType: string;
    readonly tenantId: string;
  };
  readonly row: Variant;
}

/**
 * The Catalog Variant id of a source variant. It is a fact of its source records, not of the request, so a re-sent
 * product asks the owner for the same Variant and the create is a semantic replay instead of a conflict.
 */
const catalogVariantIdOf = <Failure>(
  tenantId: string,
  productRecord: string,
  variantRecord: string,
  digest: Digest<Failure>,
) => digest(`variant\u0000${tenantId}\u0000${productRecord}\u0000${variantRecord}`).pipe(Effect.map(uuidFromDigest));

/** Whether a price names the route's default scope and unit basis (every price does when the route states none). */
const inDefaultTable = (resolved: ResolvedPrice, defaults: PriceContext['priceSource']['defaults']): boolean =>
  defaults === undefined ||
  (resolved.channelId === defaults.commercialScope.channelId &&
    resolved.marketId === defaults.commercialScope.marketId &&
    resolved.unitBasis.unitRef.resourceId === defaults.unitBasis.unitRef.resourceId &&
    compareQuantityTierDecimalValues(resolved.unitBasis.quantity, defaults.unitBasis.quantity) === 0);

/** Whether two resolved prices are entries of one price table: the same currency, scope and unit basis. */
const sameTable = (left: ResolvedPrice, right: ResolvedPrice): boolean =>
  left.price.currencyCode === right.price.currencyCode &&
  left.channelId === right.channelId &&
  left.marketId === right.marketId &&
  left.unitBasis.unitRef.resourceId === right.unitBasis.unitRef.resourceId &&
  compareQuantityTierDecimalValues(left.unitBasis.quantity, right.unitBasis.quantity) === 0;

/**
 * The quantity breaks of the shop's base price table, in exact haléře (`priceNetMinor` left out when the amount is not
 * exact hundredths). The table is the route's default scope and unit basis without a Price Group, the table of the
 * variant's base price; the base price itself is not a break. Undefined when the variant has no base price in it, so
 * nothing is stated about its breaks.
 */
export const symmyShopPriceTiersOf = (
  prices: readonly VariantPrice[],
  context: PriceContext,
): readonly SymmyKeptPriceTier[] | undefined => {
  const table = prices.flatMap((price) => {
    const resolved = price.priceGroupCode === undefined ? resolvePrice(price, context, noPriceGroups) : Option.none();
    return Option.isSome(resolved) && inDefaultTable(resolved.value, context.priceSource.defaults)
      ? [resolved.value]
      : [];
  });
  const base = table.find(({ price }) => isSymmyBasePrice(price));
  if (base === undefined) {
    return undefined;
  }
  return table
    .filter((entry) => !isSymmyBasePrice(entry.price) && sameTable(entry, base))
    .toSorted((left, right) =>
      compareQuantityTierDecimalValues(left.price.minimumQuantity ?? '1', right.price.minimumQuantity ?? '1'),
    )
    .map(({ price }) => {
      const minimumQuantity = price.minimumQuantity ?? '1';
      const exact = exactHundredthsOf(price.amount);
      return exact === undefined ? { minimumQuantity } : { minimumQuantity, priceNetMinor: exact };
    });
};

/** The SEO texts a product states, as each of its variants keeps them. */
const withStatedSeo = (
  { seoDescription, seoTitle }: SymmyProductRow,
  terms: SymmyKeptVariantSalesTerms | undefined,
): SymmyKeptVariantSalesTerms | undefined => {
  const titled = seoTitle === undefined ? terms : { ...terms, seoTitle };
  return seoDescription === undefined ? titled : { ...titled, seoDescription };
};

/** What one variant states: its product's SEO texts, its packaging, the shop unit of its unit code and its quantity tiers. */
const statedSalesTerms = (
  product: SymmyProductRow,
  variant: Variant,
  prices: Option.Option<PriceContext>,
): SymmyKeptVariantSalesTerms | undefined => {
  const unit = variant.unitCode === undefined ? Option.none() : symmyShopUnitOf(variant.unitCode);
  const own = withStatedSeo(product, variant.salesTerms);
  const withUnit: SymmyKeptVariantSalesTerms | undefined = Option.match(unit, {
    onNone: () => own,
    onSome: (shopUnit) => ({ ...own, unit: shopUnit }),
  });
  const priceTiers =
    Option.isSome(prices) && variant.prices.length > 0
      ? symmyShopPriceTiersOf(variant.prices, prices.value)
      : undefined;
  return priceTiers === undefined ? withUnit : { ...withUnit, priceTiers };
};

/**
 * The sales terms the rows state, by the Catalog Variant each one is for: the Variant the plan of the same rows
 * creates or replays. A variant that states no terms is left out, so whatever was kept for it stays. Quantity tiers
 * are the breaks of the shop's base price table, kept only where the route prices (`prices`); a stated price table
 * with no breaks clears the kept ones.
 */
export const symmyProductVariantSalesTerms = Effect.fn('SymmyProductPlan.salesTerms')(
  function* symmyProductVariantSalesTerms<Failure>(input: {
    readonly digest: Digest<Failure>;
    readonly prices: Option.Option<PriceContext>;
    readonly rows: SymmyProductRows;
    readonly tenantId: string;
  }) {
    const { digest, prices, rows, tenantId } = input;
    const terms = yield* Effect.forEach(
      rows,
      Effect.fnUntraced(function* productTerms(row: SymmyProductRow) {
        const stated = row.variants.flatMap((variant) => {
          const kept = statedSalesTerms(row, variant, prices);
          return kept === undefined ? [] : [{ salesTerms: kept, variant }];
        });
        if (stated.length === 0) {
          return [];
        }
        const productRecord = yield* recordIdOf('product', row.identifier, digest);
        return yield* Effect.forEach(
          stated,
          Effect.fnUntraced(function* variantTerms({ salesTerms, variant }) {
            const record = yield* recordIdOf('variant', variant.identifier, digest);
            const variantId = yield* catalogVariantIdOf(tenantId, productRecord, record, digest);
            return { salesTerms, variantId };
          }),
          { concurrency: 1 },
        );
      }),
      { concurrency: 1 },
    );
    return terms.flat();
  },
);

const plannedVariant = Effect.fn('SymmyProductPlan.variant')(function* plannedVariant<Failure>(
  facts: ProductFacts<Failure>,
  position: number,
  row: Variant,
  productRecord: string,
) {
  const { digest, idempotencyKey, index, tenantId } = facts;
  const record = yield* recordIdOf('variant', row.identifier, digest);
  const [variantId, occurrence] = yield* Effect.all(
    [
      catalogVariantIdOf(tenantId, productRecord, record, digest),
      digest(`variant-occurrence\u0000${idempotencyKey}\u0000${index}\u0000${position}`),
    ],
    { concurrency: 1 },
  );
  return {
    occurrenceId: uuidFromDigest(occurrence),
    record,
    ref: {
      moduleId: catalogModule,
      resourceId: variantId,
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
    row,
  } satisfies PlannedVariant;
});

const buildPriceItem = Effect.fn('SymmyProductPlan.price')(function* buildPriceItem<Failure>(
  facts: ProductFacts<Failure> & {
    readonly context: PriceContext;
    readonly dependsOn: readonly unknown[];
    readonly parent: { readonly effectKey: string; readonly itemKey: string };
    readonly position: readonly [variant: number, price: number];
    readonly resolved: ResolvedPrice;
    readonly variant: PlannedVariant;
    readonly variantParent: Option.Option<{ readonly effectKey: string; readonly itemKey: string }>;
  },
) {
  const {
    context,
    dependsOn,
    digest,
    idempotencyKey,
    importedAt,
    index,
    parent,
    position,
    resolved,
    tenantId,
    variant,
    variantParent,
  } = facts;
  const { legalEntityId, source, sourceSystem } = context;
  const { price } = resolved;
  const parts = `${idempotencyKey}\u0000${index}\u0000${position[0]}\u0000${position[1]}`;
  const [priceId, occurrence, record] = yield* Effect.all(
    [
      digest(`product-price\u0000${parts}`),
      digest(`product-price-occurrence\u0000${parts}`),
      digest(`product-price-record\u0000${priceIdentity(variant.record, resolved)}`),
    ],
    { concurrency: 1 },
  );
  const occurrenceId = uuidFromDigest(occurrence);
  const recordId = `symmy-price:${record}`;
  const admittedAt = DateTime.formatIso(importedAt);
  const effectiveFrom = price.effectiveFrom === undefined ? admittedAt : instant(price.effectiveFrom);
  const monetaryAmount = { amount: price.amount, currencyCode: price.currencyCode };
  const priceRef = {
    moduleId: priceOperation.moduleId,
    resourceId: uuidFromDigest(priceId),
    resourceType: 'commerce.pricing.price',
    tenantId,
  };
  return {
    effects: [
      {
        dependsOn,
        effectKey: priceDefineKey,
        intent: {
          _tag: 'CatalogProductDependentEffect',
          parent,
          request: {
            _tag: 'DefinePrice',
            payload: {
              effectiveFrom,
              identityKey: {
                commercialScope: {
                  channelId: resolved.channelId,
                  marketId: resolved.marketId,
                  sellingLegalEntityId: legalEntityId,
                },
                currencyCode: price.currencyCode,
                priceGroupSelector:
                  resolved.priceGroupRef === undefined
                    ? { kind: 'NO_GROUP' }
                    : { kind: 'PRICE_GROUP', priceGroupRef: resolved.priceGroupRef },
                unitBasis: resolved.unitBasis,
              },
              monetaryAmount,
              priceRef,
              reason: SYMMY_PRICE_REASON,
              sourceAssertion: {
                lineage: { kind: 'INITIAL' },
                mapping: resolved.policy.mapping,
                originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: resolved.unitBasis },
                sourceAssertionId: occurrenceId,
                sourceAuthority: resolved.policy.sourceAuthority,
                sourceRecord: {
                  // One source fact per asserted value: a re-sent price keeps its fact (and answers no change), a new
                  // amount or start is a new fact that supersedes the Current one, whoever wrote that.
                  sourceChangeCorrelation: `${record}:${price.currencyCode}:${price.amount}:${effectiveFrom}`,
                  sourceRecordRef: recordId,
                  sourceRecordVersion: '1',
                  sourceSystem,
                },
                timing: {
                  importedAt: admittedAt,
                  ownerBusinessEffectiveAt: effectiveFrom,
                  sourceEffectiveAt: effectiveFrom,
                },
              },
            },
          },
          ...present('variantParent', Option.getOrUndefined(variantParent)),
        },
        operation: priceOperation,
        originalTarget: priceRef,
      },
    ],
    itemKey: `product-${index}-variant-${position[0]}-price-${position[1]}`,
    source: {
      entityKind: 'PRICE',
      issuerId: source.issuerId,
      sourceNamespace: source.sourceNamespace,
      sourceRecordId: recordId,
    },
    sourceOccurrenceId: occurrenceId,
  };
});

/**
 * The variant item: its own create when it is not the initial variant, one text effect per localized text and the
 * assignment of its SKU when the source names one.
 */
const buildVariantItem = (
  facts: Pick<ProductFacts<never>, 'enrollment' | 'index' | 'idempotencyKey'> & {
    readonly evidenceRefs: readonly [string, ...string[]];
    readonly lifecycleDependency: { readonly effectKey: string; readonly itemKey: string } | undefined;
    readonly parent: { readonly effectKey: string; readonly itemKey: string };
    readonly position: number;
    readonly productRecord: string;
    readonly variant: PlannedVariant;
  },
) => {
  const { enrollment, evidenceRefs, index, lifecycleDependency, parent, position, productRecord, variant } = facts;
  const { mappingRevision, routeScope, source } = enrollment;
  const correlation = (recordId: string) => ({
    issuerId: source.issuerId,
    mappingRevision,
    recordId,
    recordNamespace: source.sourceNamespace,
    routeScope,
  });
  const created = position > 0;
  const own = created ? [{ effectKey: variantCreateKey, itemKey: `product-${index}-variant-${position}` }] : [];
  const create = created
    ? [
        {
          dependsOn: [parent],
          effectKey: variantCreateKey,
          intent: {
            _tag: 'CatalogCreateVariantFromProductEffect',
            parent,
            payload: {
              classification: {
                affectsOpenSelection: true,
                evidenceRefs,
                kind: 'NEW_REALIZATION',
                newVariantRef: variant.ref,
                reason: SYMMY_PRODUCT_REASON,
              },
              evidenceRefs,
              expectedProductRevision: 1,
              reason: SYMMY_PRODUCT_REASON,
              sourceCorrelation: correlation(variant.record),
              variantRef: variant.ref,
            },
            productSource: correlation(productRecord),
          },
          operation: createVariantOperation,
        },
      ]
    : [];
  const texts = variant.row.localized.map((text, textIndex) => ({
    dependsOn: created ? [parent, variantCreateKey] : [parent],
    effectKey: `variant-facts-${textIndex}`,
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: {
        _tag: 'SetVariantLocalizedFacts',
        payload: {
          evidenceRefs,
          facts: { ...present('description', text.description), ...present('name', text.name) },
          locale: text.locale,
          reason: SYMMY_PRODUCT_REASON,
        },
      },
      ...present('variantParent', created ? own[0] : undefined),
    },
    operation: variantFactsOperation,
  }));
  // The ERP item number becomes the Variant's SKU: Catalog assigns a first code, keeps one it already holds and
  // replaces a different one.
  const sku =
    variant.row.sku === undefined
      ? []
      : [
          {
            dependsOn: created ? [parent, variantCreateKey] : [parent],
            effectKey: variantSkuKey,
            intent: {
              _tag: 'CatalogProductDependentEffect',
              parent,
              request: {
                _tag: 'AssignVariantSku',
                payload: { code: variant.row.sku, evidenceRefs, reason: SYMMY_PRODUCT_REASON },
              },
              ...present('variantParent', created ? own[0] : undefined),
            },
            operation: variantSkuOperation,
          },
        ];
  const gtin =
    variant.row.gtin === undefined
      ? []
      : [
          {
            dependsOn: [
              ...(created ? [parent, variantCreateKey] : [parent]),
              ...(lifecycleDependency === undefined ? [] : [lifecycleDependency]),
            ],
            effectKey: 'variant-gtin',
            intent: {
              _tag: 'CatalogProductDependentEffect',
              parent,
              request: {
                _tag: 'ConfirmVariantGtin',
                payload: { ...variant.row.gtin, attributionEvidenceRef: evidenceRefs[0], reason: SYMMY_PRODUCT_REASON },
              },
              ...present('variantParent', created ? own[0] : undefined),
            },
            operation: confirmGtinOperation,
          },
        ];
  return {
    created: own,
    item:
      create.length + texts.length + sku.length + gtin.length === 0
        ? Option.none()
        : Option.some({
            effects: [...create, ...texts, ...sku, ...gtin],
            itemKey: `product-${index}-variant-${position}`,
            source: {
              entityKind: 'VARIANT',
              issuerId: source.issuerId,
              sourceNamespace: source.sourceNamespace,
              sourceRecordId: variant.record,
            },
            sourceOccurrenceId: variant.occurrenceId,
          }),
  };
};

/** An EAN names a trade item, not a stock item, so only another identifier keys the stock of a variant. */
const inventoryItemKey = (row: SymmyProductRow, variant: PlannedVariant, initial: boolean) => {
  const { identifier } = variant.row;
  if (identifier.type !== 'ean') {
    return Option.some(identifier.value);
  }
  if (initial && row.identifier.type !== 'ean') {
    return Option.some(row.identifier.value);
  }
  return Option.none<string>();
};

const hintBranches = (kinds: readonly (SymmyProductHintKind | 'PriceHint' | 'StockProvisioningHint')[]) =>
  kinds.map((kind) => ({ branchKey: kind, kind }));

const lifecycleUpdatesProduct = (lifecycle: SymmyProductRow['lifecycle']) =>
  lifecycle === 'ACTIVE' || lifecycle === 'RETIRED';

const productLifecycleDependency = (
  ready: Enrollment['catalogReadiness'],
  updates: boolean,
  itemKey: string,
): Option.Option<{ readonly effectKey: string; readonly itemKey: string }> => {
  if (ready !== undefined) {
    return Option.some({ effectKey: 'readiness-activate', itemKey });
  }
  if (updates) {
    return Option.some({ effectKey: productUpdateKey, itemKey });
  }
  return Option.none();
};

const categoryAssignmentEffects = (
  categories: SymmyProductRow['categories'],
  parent: { readonly effectKey: string; readonly itemKey: string },
) =>
  (categories ?? []).map((categoryRef, position) => ({
    dependsOn: [parent],
    effectKey: `category-assign-${position}`,
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: { _tag: 'AddProductCategoryAssignment', payload: { categoryRef, reason: SYMMY_PRODUCT_REASON } },
    },
    operation: categoryAssignmentOperation,
  }));

/** The owner writes one effect per locale at the settled Product's current revision, or reports it unchanged. */
const productTextEffects = (
  localized: SymmyProductRow['localized'],
  parent: { readonly effectKey: string; readonly itemKey: string },
  evidenceRefs: readonly string[],
) =>
  (localized ?? []).map((text, textIndex) => ({
    dependsOn: [productCreateKey],
    effectKey: `product-facts-${textIndex}`,
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: {
        _tag: 'SetProductLocalizedFacts',
        payload: {
          evidenceRefs,
          facts: { ...present('description', text.description), ...present('name', text.name) },
          locale: text.locale,
          reason: SYMMY_PRODUCT_REASON,
        },
      },
    },
    operation: productFactsOperation,
  }));

/** One product: its item, the items of its variants and prices, and the unsupported groups it names. */
const productReadiness = (row: SymmyProductRow, enrollment: Enrollment) => {
  const { catalogReadiness, inventorySource } = enrollment;
  if (inventorySource === undefined || catalogReadiness === undefined) {
    return row.lifecycle === 'ACTIVE' ? catalogReadiness : undefined;
  }
  const unit = symmyStockUnit(inventorySource, { unitCode: row.variants[0]?.unitCode ?? 'ks' });
  return row.lifecycle !== 'ACTIVE' || unit === undefined
    ? undefined
    : { ...catalogReadiness, divisible: unit.divisible, unitRef: unit.unitRef };
};

const stockIdentity = (
  row: SymmyProductRow,
  variant: PlannedVariant,
  initial: boolean,
  source: NonNullable<Enrollment['inventorySource']>,
) => {
  const unit = symmyStockUnit(source, { unitCode: variant.row.unitCode ?? 'ks' });
  return unit === undefined
    ? Option.none()
    : Option.map(inventoryItemKey(row, variant, initial), (itemKey) => ({
        itemKey,
        ...present('unitRef', unit.unitRef.resourceId === source.unitRef.resourceId ? undefined : unit.unitRef),
      }));
};

const buildProduct = Effect.fn('SymmyProductPlan.product')(function* buildProduct<Failure>(
  facts: ProductFacts<Failure>,
) {
  const { digest, enrollment, groups, idempotencyKey, index, row, tenantId } = facts;
  const { mappingRevision, prices, routeScope, source } = enrollment;
  const productItemKey = `product-${index}`;
  const parent = { effectKey: productCreateKey, itemKey: productItemKey };
  const categoryEffects = categoryAssignmentEffects(row.categories, parent);
  const [productOccurrence, productRecord] = yield* Effect.all(
    [digest(`product-occurrence\u0000${idempotencyKey}\u0000${index}`), recordIdOf('product', row.identifier, digest)],
    { concurrency: 1 },
  );
  // The evidence names the source record, not the request: a product sent again under a new key is then the same
  // business intent, which the owner answers as a semantic replay instead of a conflict.
  const evidence = yield* digest(`evidence\u0000${tenantId}\u0000${productRecord}`);
  const evidenceRefs = [`symmy-product:${evidence}`] as const;
  const variants = yield* Effect.forEach(
    row.variants,
    (variant, position) => plannedVariant(facts, position, variant, productRecord),
    { concurrency: 1 },
  );
  const [initial] = variants;
  if (initial === undefined) {
    return Option.none();
  }
  const productTexts = productTextEffects(row.localized, parent, evidenceRefs);
  // A field no intent writes (attributes, a Product Type) is reported as unsupported and never holds the product,
  // its readiness or its prices back.
  const updates = lifecycleUpdatesProduct(row.lifecycle);
  const ready = productReadiness(row, enrollment);
  const lifecycleDependency = Option.getOrUndefined(productLifecycleDependency(ready, updates, productItemKey));
  const variantItems = variants.map((variant, position) =>
    buildVariantItem({
      ...facts,
      enrollment,
      evidenceRefs,
      lifecycleDependency,
      parent,
      position,
      productRecord,
      variant,
    }),
  );
  const createdOf = (position: number) => variantItems[position]?.created ?? [];
  // The axis-free policy confirms the initial Variant, activates the Product and decides it needs no Product Type.
  // Catalog holds one ACTIVE Variant per axis combination (variant-persistence.ts duplicate_combination), so a product
  // with several Variants is activated with its initial one: the further Variants stay WORK_IN_PROGRESS until a Product
  // Type governs the axis that tells them apart, and no untyped decision claims that none is needed. Every Variant
  // exists before the Product leaves revision 1, because a Variant is created at that revision.
  const readinessSteps =
    variants.length === 1
      ? (['AXES', 'CONFIRM', 'NAME', 'ACTIVATE', 'UNIT', 'UNTYPED'] as const)
      : (['AXES', 'CONFIRM', 'NAME', 'ACTIVATE', 'UNIT'] as const);
  const readinessLast = `readiness-${readinessSteps.at(-1)?.toLowerCase() ?? ''}`;
  const readinessEffects =
    ready === undefined
      ? []
      : readinessSteps.map((step, position) => ({
          dependsOn: [
            parent,
            ...(position === 0 ? productTexts.map(({ effectKey }) => ({ effectKey, itemKey: productItemKey })) : []),
            ...(position === 0 ? variantItems.flatMap(({ created }) => created) : []),
            ...readinessSteps.slice(0, position).map((previous) => ({
              effectKey: `readiness-${previous.toLowerCase()}`,
              itemKey: productItemKey,
            })),
          ],
          effectKey: `readiness-${step.toLowerCase()}`,
          intent: {
            _tag: 'CatalogProductDependentEffect',
            parent,
            request: { _tag: 'CatalogReadiness', ...ready, evidenceRefs, name: row.name, step },
          },
          operation: readinessOperations[position],
        }));
  const updateEffect =
    updates && ready === undefined
      ? [
          {
            // An activation needs a current localized name, so the lifecycle waits for the Product's texts.
            dependsOn: [
              productCreateKey,
              ...productTexts.map(({ effectKey }) => effectKey),
              ...variantItems.flatMap(({ created }) => created),
            ],
            effectKey: productUpdateKey,
            intent: {
              _tag: 'CatalogProductDependentEffect',
              parent,
              // The owner adapter pins Catalog's current revision when it runs: the Product may exist already.
              request: {
                _tag: 'UpdateProduct',
                payload: { expectedRevision: 1, reason: SYMMY_PRODUCT_REASON, targetLifecycle: row.lifecycle },
              },
            },
            operation: updateProductOperation,
          },
        ]
      : [];
  const priceDependencies = (variantPosition: number) => [
    parent,
    ...categoryEffects.map(({ effectKey }) => ({ effectKey, itemKey: productItemKey })),
    ...createdOf(variantPosition),
    ...(ready === undefined && updates ? [{ effectKey: productUpdateKey, itemKey: productItemKey }] : []),
    ...(ready === undefined ? [] : [{ effectKey: readinessLast, itemKey: productItemKey }]),
  ];
  // Only the base prices go to Pricing; the quantity tiers are kept per Variant (`symmyProductVariantSalesTerms`).
  const basePrices = variants.flatMap((variant, variantPosition) => {
    const shared = {
      dependsOn: priceDependencies(variantPosition),
      variant,
      variantParent: Option.fromNullishOr(createdOf(variantPosition)[0]),
    };
    return variant.row.prices.flatMap((price, pricePosition) =>
      isSymmyBasePrice(price) ? [{ position: [variantPosition, pricePosition] as const, price, shared }] : [],
    );
  });
  const namedPrices = Option.match(prices, {
    onNone: () => [],
    onSome: (context) =>
      basePrices.flatMap(({ position, price, shared }) =>
        Option.match(resolvePrice(price, context, groups), {
          onNone: () => [],
          onSome: (resolved) => [{ ...facts, ...shared, context, parent, position, resolved }],
        }),
      ),
  });
  const priceItems = yield* Effect.forEach(namedPrices, buildPriceItem, { concurrency: 1 });
  const tierPriceCount =
    variants.reduce((total, { row: variantRow }) => total + variantRow.prices.length, 0) - basePrices.length;
  const keptTiers =
    tierPriceCount === 0 || Option.isNone(prices)
      ? 0
      : variants.reduce(
          (total, { row: variantRow }) => total + (symmyShopPriceTiersOf(variantRow.prices, prices.value)?.length ?? 0),
          0,
        );
  const unsupported = [
    ...new Set(row.unsupported),
    ...(row.variants.some(({ unitCode }) => unitCode !== undefined && Option.isNone(symmyShopUnitOf(unitCode)))
      ? ['VariantUnitHint' as const]
      : []),
    // A base price Pricing did not take, or a tier outside the shop's base price table, is reported, never dropped.
    ...(priceItems.length < basePrices.length || keptTiers < tierPriceCount ? ['PriceHint' as const] : []),
  ];
  const provisionEffects = [];
  let stockKeyMissing = false;
  if (enrollment.inventorySource !== undefined) {
    for (const [position, variant] of variants.entries()) {
      const identity = stockIdentity(row, variant, position === 0, enrollment.inventorySource);
      if (Option.isNone(identity)) {
        stockKeyMissing = true;
        continue;
      }
      provisionEffects.push({
        dependsOn: [parent, ...createdOf(position)],
        effectKey: `inventory-provision-${position}`,
        intent: {
          _tag: 'CatalogProductDependentEffect',
          parent,
          request: {
            _tag: 'ProvisionSourceStockItem',
            ...identity.value,
            source: enrollment.inventorySource,
          },
          ...present('variantParent', variantItems[position]?.created[0]),
        },
        operation: provisionStockItemOperation,
      });
    }
  }
  const productItem = {
    effects: [
      {
        effectKey: productCreateKey,
        intent: {
          _tag: 'CatalogCreateProduct',
          payload: {
            classification: { kind: 'INDEPENDENT_PRODUCT' },
            ...present('description', row.description),
            name: row.name,
            reason: SYMMY_PRODUCT_REASON,
            sourceCorrelation: {
              initialVariantRecordId: initial.record,
              issuerId: source.issuerId,
              mappingRevision,
              recordId: productRecord,
              recordNamespace: source.sourceNamespace,
              routeScope,
            },
            variantId: initial.ref.resourceId,
          },
        },
        operation: createProductOperation,
      },
      ...productTexts,
      ...updateEffect,
      ...categoryEffects,
      ...readinessEffects,
      ...provisionEffects,
    ],
    itemKey: productItemKey,
    source: {
      entityKind: 'PRODUCT',
      issuerId: source.issuerId,
      sourceNamespace: source.sourceNamespace,
      sourceRecordId: productRecord,
    },
    sourceOccurrenceId: uuidFromDigest(productOccurrence),
    ...present(
      'unsupportedBranches',
      unsupported.length === 0 && !stockKeyMissing
        ? undefined
        : hintBranches([...unsupported, ...(stockKeyMissing ? ['StockProvisioningHint' as const] : [])]),
    ),
  };
  return Option.some([
    productItem,
    ...variantItems.flatMap(({ item }) => (Option.isSome(item) ? [item.value] : [])),
    ...priceItems,
  ]);
});

export interface SymmyProductPlanInput<Failure> {
  readonly digest: Digest<Failure>;
  readonly idempotencyKey: string;
  /** The selling legal entity of every price. It comes from the route scope, never from the body. */
  readonly legalEntityId: string | undefined;
  /** The price list each price group code of the rows names, read for the route when the request arrived. */
  readonly priceGroups: SymmyProductPriceGroupFacts;
  /** The instant of the first admission. A replay never reaches this builder, it reads the saved plan. */
  readonly receivedAt: DateTime.Utc;
  readonly route: { readonly mappingVersion: string; readonly routeId: string };
  readonly rows: SymmyProductRows;
  readonly template: SymmyFixtureExecutionPlan;
  readonly tenantId: string;
}

/**
 * Maps the public products to one internal plan. A product is an item with its create, its texts (and its lifecycle update),
 * each variant that has effects of its own is an item (a source record belongs to one item) and so is each
 * price. Everything that needs the Product reference the same job creates waits for that create and takes the
 * reference from its receipt. Every field no intent can write is an unsupported branch of the product item. A
 * route that does not enroll an operation the rows need yields no plan at all.
 */
export const buildSymmyProductPlan = Effect.fn('SymmyProductPlan.build')(function* buildSymmyProductPlan<Failure>(
  input: SymmyProductPlanInput<Failure>,
): Effect.fn.Return<Option.Option<SymmyFixtureExecutionPlan>, Failure> {
  const { digest, idempotencyKey, legalEntityId, priceGroups, receivedAt, route, rows, template, tenantId } = input;
  if (rows.some(({ categories }) => categories?.some((ref) => ref.tenantId !== tenantId) === true)) {
    return Option.none();
  }
  const source = catalogSource(rows, template);
  const prices = priceContextOf(template, legalEntityId);
  const priced = rows.some(({ variants }) => variants.some((variant) => variant.prices.length > 0));
  if (Option.isNone(source) || (priced && Option.isNone(prices))) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  if (
    template.inventorySource !== undefined &&
    (template.inventorySource.policyRef.tenantId !== tenantId ||
      template.inventoryBackendId !== template.inventorySource.issuer.backendId ||
      Option.isNone(enrolledItem(template, 'PRODUCT', provisionStockItemOperation)))
  ) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  if (
    template.catalogReadiness !== undefined &&
    (template.catalogReadiness.unitRef.tenantId !== tenantId ||
      (rows.some(({ lifecycle }) => lifecycle === 'ACTIVE') &&
        readinessOperations.some((operation) => Option.isNone(enrolledItem(template, 'PRODUCT', operation)))))
  ) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const enrollment = {
    catalogReadiness: template.catalogReadiness,
    inventorySource: template.inventorySource,
    mappingRevision: template.sourceMappingVersion ?? route.mappingVersion,
    prices,
    routeScope: template.sourceRouteId ?? route.routeId,
    source: source.value,
  };
  const groups = new Map<string, SymmyProductPriceGroupFacts[number]['priceGroupRef']>();
  const seen = new Set<string>();
  for (const { code, priceGroupRef } of priceGroups) {
    if (seen.has(code) || priceGroupRef.tenantId !== tenantId) {
      groups.delete(code);
    } else {
      groups.set(code, priceGroupRef);
    }
    seen.add(code);
  }
  const products = yield* Effect.forEach(
    rows,
    (row, index) =>
      buildProduct({
        digest,
        enrollment,
        groups,
        idempotencyKey,
        importedAt: receivedAt,
        index,
        row,
        tenantId,
      }),
    { concurrency: 1 },
  );
  const planned = Option.all(products);
  if (Option.isNone(planned)) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items: planned.value.flat() });
});
