import { symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
import { DateTime, Effect, Option, Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import { SYMMY_PRICE_REASON } from '../../shared/domain/symmy-price-list-batch.ts';
import {
  SYMMY_PRODUCT_BATCH_MAX_ITEMS,
  SYMMY_PRODUCT_MAX_EFFECTS,
  SYMMY_PRODUCT_PLAN_LIMIT_REASON,
  SYMMY_PRODUCT_REASON,
  SymmyProductPlanLimitError,
} from '../../shared/domain/symmy-product-batch.ts';
import type {
  SymmyProductCatalogFacts,
  SymmyProductHintKind,
  SymmyProductPriceGroupFacts,
  SymmyProductRow,
  SymmyProductRows,
} from '../../shared/domain/symmy-product-batch.ts';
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
const readinessOperation = (entrypointKey: string) => ({
  entrypointKey: `commerce.catalog.${entrypointKey}`,
  moduleId: catalogModule,
  schemaVersion: '1',
});
export const readinessOperations = [
  readinessOperation('govern-variant-axes'),
  readinessOperation('confirm-variant-combination'),
  readinessOperation('set-product-localized-facts'),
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
const priceDefineKey = 'price-define';

type Source = Pick<SymmyFixtureExecutionPlan['items'][number]['source'], 'issuerId' | 'sourceNamespace'>;
type Variant = SymmyProductRow['variants'][number];
type VariantPrice = Variant['prices'][number];

/** A literal key that only exists when it has a value, so no absent value is ever written as undefined. */
const present = <Value>(key: string, value: Value | undefined): Readonly<Record<string, Value>> =>
  value === undefined ? {} : { [key]: value };

/** What the route enrolls for the products: where each kind of record lives, and the price grants when it has them. */
interface Enrollment {
  /** The Variant ids Catalog holds for the source product records, read when the request arrived. */
  readonly catalogProducts: SymmyProductCatalogFacts['products'];
  readonly catalogReadiness: SymmyFixtureExecutionPlan['catalogReadiness'];
  readonly inventorySource: SymmyFixtureExecutionPlan['inventorySource'];
  /** The company the route is enrolled for, when it is. */
  readonly legalEntityId: string | undefined;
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
  const further = rows.some(({ variants: rowVariants }) => rowVariants.length > 1);
  const product = enrolledItem(template, 'PRODUCT', createProductOperation);
  const required = [
    ...(rows.some(({ categories }) => (categories?.length ?? 0) > 0)
      ? [enrolledItem(template, 'PRODUCT', categoryAssignmentOperation)]
      : []),
    ...(updates ? [enrolledItem(template, 'PRODUCT', updateProductOperation)] : []),
    ...(further ? [enrolledItem(template, 'VARIANT', createVariantOperation)] : []),
    ...(texts ? [enrolledItem(template, 'VARIANT', variantFactsOperation)] : []),
    ...(variants.some(({ gtin }) => gtin !== undefined)
      ? [enrolledItem(template, 'VARIANT', confirmGtinOperation)]
      : []),
  ];
  return Option.isSome(product) &&
    required.every((item) => Option.isSome(item) && sameSource(item.value.source, product.value.source))
    ? Option.some({ issuerId: product.value.source.issuerId, sourceNamespace: product.value.source.sourceNamespace })
    : Option.none();
};

/** A source record id for an identifier the body names, or the one derived from the request when it names none. */
const recordIdOf = Effect.fn('SymmyProductPlan.recordId')(function* recordIdOf<Failure>(
  entity: 'product' | 'variant',
  identifier: { readonly type: string; readonly value: string } | undefined,
  digest: Digest<Failure>,
  derived: string,
) {
  return identifier === undefined
    ? `symmy-${entity}:${yield* digest(derived)}`
    : yield* symmyNamedSourceRecordId(entity, identifier, digest);
});

/** Parts that cannot run into each other, whatever characters they hold. */
const lengthPrefixed = (parts: readonly string[]) => parts.map((part) => `${part.length}:${part}`).join('');

const trimTrailingZeros = (quantity: string) =>
  quantity.includes('.') ? quantity.replace(/(?<!0)0+$/u, '').replace(/\.$/u, '') : quantity;

/** The facts of one price once the route and the body together have named every part of its identity. */
interface ResolvedPrice {
  readonly channelId: NonNullable<NonNullable<VariantPrice['commercialScope']>['channelId']>;
  readonly groupCode: string | undefined;
  readonly marketId: NonNullable<NonNullable<VariantPrice['commercialScope']>['marketId']>;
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
  groups: SymmyProductPriceGroupFacts,
): Option.Option<ResolvedPrice> => {
  const { defaults } = context.priceSource;
  const channelId = price.commercialScope?.channelId ?? defaults?.commercialScope.channelId;
  const marketId = price.commercialScope?.marketId ?? defaults?.commercialScope.marketId;
  const unitBasis = price.unitBasis ?? defaults?.unitBasis;
  const group =
    price.priceGroupCode === undefined ? undefined : groups.find(({ code }) => code === price.priceGroupCode);
  const sellingLegalEntityId = price.commercialScope?.sellingLegalEntityId;
  return channelId === undefined ||
    marketId === undefined ||
    unitBasis === undefined ||
    (sellingLegalEntityId !== undefined && sellingLegalEntityId !== context.legalEntityId) ||
    (price.priceGroupCode !== undefined && group === undefined)
    ? Option.none()
    : Option.some({
        channelId,
        groupCode: price.priceGroupCode,
        marketId,
        price,
        priceGroupRef: group?.priceGroupRef,
        unitBasis,
      });
};

/** The stable identity of a price of a variant, so a replay of the same price keeps one source record. */
const priceIdentity = (variantRecord: string, resolved: ResolvedPrice): string =>
  lengthPrefixed([
    variantRecord,
    resolved.price.currencyCode,
    resolved.groupCode ?? '',
    resolved.channelId,
    resolved.marketId,
    resolved.unitBasis.unitRef.resourceId,
    trimTrailingZeros(resolved.unitBasis.quantity),
  ]);

interface ProductFacts<Failure> {
  readonly digest: Digest<Failure>;
  readonly enrollment: Enrollment;
  readonly groups: SymmyProductPriceGroupFacts;
  readonly idempotencyKey: string;
  readonly importedAt: DateTime.Utc;
  readonly index: number;
  readonly row: SymmyProductRow;
  readonly tenantId: string;
}

/** A variant with its source record, its Variant id and the occurrence of this request. */
interface PlannedVariant {
  readonly occurrenceId: string;
  /** Where the body lists the variant. It orders the plan keys and never identifies an owner Variant. */
  readonly position: number;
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
 * An id derived from the qualified source and a purpose: the same parts in another tenant, issuer, namespace or source
 * route are another id, and the version is part of the digest. Plans admitted before it keep the ids they saved.
 */
const qualifiedDigest = <Failure>(
  facts: Pick<ProductFacts<Failure>, 'digest' | 'enrollment' | 'tenantId'>,
  purpose: string,
  ...parts: readonly (number | string)[]
) => {
  const { enrollment, tenantId } = facts;
  const { routeScope, source } = enrollment;
  return facts.digest(
    lengthPrefixed([
      `${purpose}:v2`,
      tenantId,
      source.issuerId,
      source.sourceNamespace,
      routeScope,
      ...parts.map(String),
    ]),
  );
};

/**
 * An id of this request: qualified like a source id, and by the company too, since routes of two companies may share a
 * source route, an issuer, a namespace and a key. A Variant is not one of them: Catalog's source has no company.
 */
const requestDigest = <Failure>(
  facts: Pick<ProductFacts<Failure>, 'digest' | 'enrollment' | 'tenantId'>,
  purpose: string,
  ...parts: readonly (number | string)[]
) => qualifiedDigest(facts, purpose, facts.enrollment.legalEntityId ?? '', ...parts);

/**
 * The id of a Variant Catalog does not hold yet: a fact of its qualified source record, not of the request, so the
 * same texts of another issuer, namespace or source route are another Variant. Catalog answers the ids of the
 * records it already holds.
 */
const newVariantId = <Failure>(facts: ProductFacts<Failure>, productRecord: string, record: string) =>
  qualifiedDigest(facts, 'symmy-variant', productRecord, record).pipe(Effect.map(uuidFromDigest));

const plannedVariant = Effect.fn('SymmyProductPlan.variant')(function* plannedVariant<Failure>(
  facts: ProductFacts<Failure>,
  position: number,
  row: Variant,
  productRecord: string,
) {
  const { digest, enrollment, idempotencyKey, index, tenantId } = facts;
  const record = yield* recordIdOf(
    'variant',
    row.identifier,
    digest,
    `variant-record\u0000${productRecord}\u0000${position}`,
  );
  // Catalog's create intent includes the Variant id, so a re-sent product asks for the id Catalog already holds.
  const held = enrollment.catalogProducts
    .find(({ recordId }) => recordId === productRecord)
    ?.variants.find(({ recordId }) => recordId === record)?.variantId;
  const variantId = held ?? (yield* newVariantId(facts, productRecord, record));
  const occurrence = yield* requestDigest(facts, 'variant-occurrence', idempotencyKey, index, position);
  return {
    occurrenceId: uuidFromDigest(occurrence),
    position,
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
  const { legalEntityId, priceSource, source, sourceSystem } = context;
  const { price } = resolved;
  const [priceId, occurrence, record] = yield* Effect.all(
    [
      requestDigest(facts, 'product-price', idempotencyKey, index, ...position),
      requestDigest(facts, 'product-price-occurrence', idempotencyKey, index, ...position),
      // Pricing keys the source fact by tenant and source system, not by route or company, so the record carries them.
      requestDigest(facts, 'product-price-record', priceIdentity(variant.record, resolved)),
    ],
    { concurrency: 3 },
  );
  const occurrenceId = uuidFromDigest(occurrence);
  const recordId = `symmy-price:${record}`;
  const effectiveFrom = instant(price.effectiveFrom ?? DateTime.formatIso(importedAt));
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
                mapping: priceSource.mapping,
                originalAssertion: { monetaryAmount, monetaryBoundary: 'PRE_TAX', unitBasis: resolved.unitBasis },
                sourceAssertionId: occurrenceId,
                sourceAuthority: priceSource.sourceAuthority,
                sourceRecord: {
                  // Version 1 is the initial source fact, not this delivery's occurrence.
                  sourceChangeCorrelation: `initial:${record}`,
                  sourceRecordRef: recordId,
                  sourceRecordVersion: '1',
                  sourceSystem,
                },
                timing: {
                  importedAt: DateTime.formatIso(importedAt),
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

/** The variant item: its own create when it is not the initial variant, and one text effect per localized text. */
const buildVariantItem = (
  facts: Pick<ProductFacts<never>, 'enrollment' | 'index' | 'idempotencyKey'> & {
    readonly evidenceRefs: readonly [string, ...string[]];
    readonly lifecycleDependency: { readonly effectKey: string; readonly itemKey: string } | undefined;
    readonly parent: { readonly effectKey: string; readonly itemKey: string };
    readonly productRecord: string;
    readonly variant: PlannedVariant;
  },
) => {
  const { enrollment, evidenceRefs, index, lifecycleDependency, parent, productRecord, variant } = facts;
  const { position } = variant;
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
          expectedRevision: 0,
          facts: { ...present('description', text.description), ...present('name', text.name) },
          locale: text.locale,
          reason: SYMMY_PRODUCT_REASON,
        },
      },
      ...present('variantParent', created ? own[0] : undefined),
    },
    operation: variantFactsOperation,
  }));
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
      create.length + texts.length + gtin.length === 0
        ? Option.none()
        : Option.some({
            effects: [...create, ...texts, ...gtin],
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

const inventoryItemKey = (row: SymmyProductRow, variant: PlannedVariant, initial: boolean) => {
  const { identifier } = variant.row;
  if (identifier !== undefined && identifier.type !== 'ean') {
    return Option.some(identifier.value);
  }
  if (initial && row.identifier !== undefined && row.identifier.type !== 'ean') {
    return Option.some(row.identifier.value);
  }
  return Option.none<string>();
};

const hintBranches = (kinds: readonly (SymmyProductHintKind | 'PriceHint' | 'StockProvisioningHint')[]) =>
  kinds.map((kind) => ({ branchKey: kind, kind }));

const readinessIneligibleFor = (row: SymmyProductRow, policy: Enrollment['catalogReadiness']) =>
  row.lifecycle === 'ACTIVE' &&
  policy !== undefined &&
  (row.variants.length !== 1 ||
    row.unsupported.includes('AttributeHint') ||
    row.unsupported.includes('ClassificationHint'));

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

/**
 * The variants of a product the plan may write, each with its place in the body, and the unsupported groups that
 * leaves out. A variant the body does not identify has only that place to tell it apart, which a reorder changes. On a
 * named product a further one is therefore left out. The first one is the Product's initial Variant whatever it names,
 * but when it is not the only unidentified one, what the body says about it is left out too, and the groups of what it
 * said are reported. A product the body does not name is new with every request, so all are kept.
 */
const writableVariants = ({ identifier, variants }: SymmyProductRow) => {
  const several = variants.filter((variant) => variant.identifier === undefined).length > 1;
  const [initial] = variants;
  const writable = variants.flatMap(
    (variant, position): readonly { readonly position: number; readonly variant: Variant }[] => {
      if (identifier === undefined || variant.identifier !== undefined) {
        return [{ position, variant }];
      }
      if (position > 0) {
        return [];
      }
      return [{ position, variant: several ? { localized: [], prices: [] } : variant }];
    },
  );
  const silenced = identifier !== undefined && several && initial.identifier === undefined;
  const hints: SymmyProductHintKind[] = [
    ...(writable.length < variants.length ? ['VariantUpdateHint' as const] : []),
    ...(silenced && (initial.localized.length > 0 || initial.gtin !== undefined) ? ['DescriptiveHint' as const] : []),
  ];
  return { hints, writable };
};

/** One product: its item, the items of its variants and prices, and the unsupported groups it names. */
const buildProduct = Effect.fn('SymmyProductPlan.product')(function* buildProduct<Failure>(
  facts: ProductFacts<Failure>,
) {
  const { digest, enrollment, groups, idempotencyKey, index, row, tenantId } = facts;
  const { mappingRevision, prices, routeScope, source } = enrollment;
  const productItemKey = `product-${index}`;
  const parent = { effectKey: productCreateKey, itemKey: productItemKey };
  const categoryEffects = categoryAssignmentEffects(row.categories, parent);
  const [productOccurrence, productRecord] = yield* Effect.all(
    [
      requestDigest(facts, 'product-occurrence', idempotencyKey, index),
      recordIdOf('product', row.identifier, digest, `product-record\u0000${idempotencyKey}\u0000${index}`),
    ],
    { concurrency: 2 },
  );
  // The evidence names the source record, not the request: a product sent again under a new key is then the same
  // business intent, which the owner answers as a semantic replay instead of a conflict.
  const evidence = yield* digest(`evidence\u0000${tenantId}\u0000${productRecord}`);
  const evidenceRefs = [`symmy-product:${evidence}`] as const;
  const { hints: variantHints, writable } = writableVariants(row);
  const variants = yield* Effect.forEach(
    writable,
    ({ position, variant }) => plannedVariant(facts, position, variant, productRecord),
    { concurrency: 1 },
  );
  const [initial] = variants;
  if (initial === undefined) {
    return Option.none();
  }
  const readinessIneligible = readinessIneligibleFor(row, enrollment.catalogReadiness);
  const updates = !readinessIneligible && (row.lifecycle === 'ACTIVE' || row.lifecycle === 'RETIRED');
  const ready = row.lifecycle === 'ACTIVE' && !readinessIneligible ? enrollment.catalogReadiness : undefined;
  const lifecycleDependency = Option.getOrUndefined(productLifecycleDependency(ready, updates, productItemKey));
  const variantPlans = variants.map((variant) => ({
    ...buildVariantItem({ ...facts, enrollment, evidenceRefs, lifecycleDependency, parent, productRecord, variant }),
    variant,
  }));
  const readinessSteps = ['AXES', 'CONFIRM', 'NAME', 'ACTIVATE', 'UNIT', 'UNTYPED'] as const;
  const readinessEffects =
    ready === undefined
      ? []
      : readinessSteps.map((step, position) => ({
          dependsOn: [
            parent,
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
            dependsOn: [productCreateKey, ...variantPlans.flatMap(({ created }) => created)],
            effectKey: productUpdateKey,
            intent: {
              _tag: 'CatalogProductDependentEffect',
              parent,
              request: {
                _tag: 'UpdateProduct',
                payload: { expectedRevision: 1, reason: SYMMY_PRODUCT_REASON, targetLifecycle: row.lifecycle },
              },
            },
            operation: updateProductOperation,
          },
        ]
      : [];
  const priceDependencies = (created: (typeof variantPlans)[number]['created']) => [
    parent,
    ...categoryEffects.map(({ effectKey }) => ({ effectKey, itemKey: productItemKey })),
    ...created,
    ...(ready === undefined && updates ? [{ effectKey: productUpdateKey, itemKey: productItemKey }] : []),
    ...(ready === undefined ? [] : [{ effectKey: 'readiness-untyped', itemKey: productItemKey }]),
  ];
  const priceItems = (readinessIneligible ? Option.none<PriceContext>() : prices).pipe(
    Option.match({
      onNone: () => Effect.succeed([]),
      onSome: (context) =>
        Effect.forEach(
          variantPlans.flatMap(({ created, variant }) =>
            variant.row.prices.map((price, pricePosition) => ({ created, price, pricePosition, variant })),
          ),
          ({ created, price, pricePosition, variant }) =>
            resolvePrice(price, context, groups).pipe(
              Option.match({
                onNone: () => Effect.succeed(Option.none()),
                onSome: (resolved) =>
                  buildPriceItem({
                    ...facts,
                    context,
                    dependsOn: priceDependencies(created),
                    parent,
                    position: [variant.position, pricePosition],
                    resolved,
                    variant,
                    variantParent: Option.fromNullishOr(created[0]),
                  }).pipe(Effect.map(Option.some)),
              }),
            ),
          { concurrency: 1 },
        ),
    }),
  );
  const planned = yield* priceItems;
  const written = planned.length - planned.filter(Option.isNone).length;
  const unsupported = [
    ...new Set([
      ...row.unsupported,
      ...(readinessIneligible && row.variants.length > 1 ? ['ClassificationHint' as const] : []),
      ...variantHints,
    ]),
    ...(written < row.variants.reduce((total, { prices: variantPrices }) => total + variantPrices.length, 0)
      ? ['PriceHint' as const]
      : []),
  ];
  const provisionEffects = [];
  let stockKeyMissing = false;
  if (enrollment.inventorySource !== undefined) {
    for (const { created, variant } of variantPlans) {
      const { position } = variant;
      const itemKey = inventoryItemKey(row, variant, position === 0);
      if (Option.isNone(itemKey)) {
        stockKeyMissing = true;
        continue;
      }
      provisionEffects.push({
        dependsOn: [parent, ...created],
        effectKey: `inventory-provision-${position}`,
        intent: {
          _tag: 'CatalogProductDependentEffect',
          parent,
          request: { _tag: 'ProvisionSourceStockItem', itemKey: itemKey.value, source: enrollment.inventorySource },
          ...present('variantParent', created[0]),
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
    ...variantPlans.flatMap(({ item }) => (Option.isSome(item) ? [item.value] : [])),
    ...planned.flatMap((item) => (Option.isSome(item) ? [item.value] : [])),
  ]);
});

export interface SymmyProductPlanInput<Failure> {
  /**
   * What Catalog holds for the named products, read from the route's own source when the request arrived. A request
   * that names no product needs none.
   */
  readonly catalog: SymmyProductCatalogFacts | undefined;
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
 * Maps the public products to one internal plan. A product is an item with its create (and its lifecycle update),
 * each variant that has effects of its own is an item (a source record belongs to one item) and so is each
 * price. Everything that needs the Product reference the same job creates waits for that create and takes the
 * reference from its receipt. Every field no intent can write is an unsupported branch of the product item. A
 * route that does not enroll an operation the rows need, or facts read from another source than it enrolls, yield
 * no plan at all.
 */
export const buildSymmyProductPlan = Effect.fn('SymmyProductPlan.build')(function* buildSymmyProductPlan<Failure>(
  input: SymmyProductPlanInput<Failure>,
): Effect.fn.Return<Option.Option<SymmyFixtureExecutionPlan>, Failure | SymmyProductPlanLimitError> {
  const { catalog, digest, idempotencyKey, legalEntityId, priceGroups, receivedAt, route, rows, template, tenantId } =
    input;
  if (rows.some(({ categories }) => categories?.some((ref) => ref.tenantId !== tenantId) === true)) {
    return Option.none();
  }
  const routeScope = template.sourceRouteId ?? route.routeId;
  // Facts read from another source than the route enrolls say nothing about these records, and a named product
  // without facts has not been asked about.
  const source = catalogSource(rows, template).pipe(
    Option.filter(({ issuerId, sourceNamespace }) =>
      catalog === undefined
        ? rows.every((row) => row.identifier === undefined)
        : issuerId === catalog.issuerId &&
          sourceNamespace === catalog.recordNamespace &&
          routeScope === catalog.routeScope,
    ),
  );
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
    catalogProducts: catalog?.products ?? [],
    catalogReadiness: template.catalogReadiness,
    inventorySource: template.inventorySource,
    legalEntityId,
    mappingRevision: template.sourceMappingVersion ?? route.mappingVersion,
    prices,
    routeScope,
    source: source.value,
  };
  const products = yield* Effect.forEach(
    rows,
    (row, index) =>
      buildProduct({
        digest,
        enrollment,
        groups: priceGroups,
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
  const items = planned.value.flat();
  if (
    items.length > SYMMY_PRODUCT_BATCH_MAX_ITEMS ||
    items.some(({ effects }) => effects.length > SYMMY_PRODUCT_MAX_EFFECTS)
  ) {
    return yield* new SymmyProductPlanLimitError({ reason: SYMMY_PRODUCT_PLAN_LIMIT_REASON });
  }
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items });
});
