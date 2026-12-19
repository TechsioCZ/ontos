import { SYMMY_BATCH_MAX_PLAN_ITEMS, symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
import { DateTime, Effect, Option, Schema } from 'effect';

import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyPriceFacts } from '../../shared/domain/symmy-price-batch.ts';
import { SYMMY_PRICE_REASON } from '../../shared/domain/symmy-price-list-batch.ts';
import {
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
import {
  buildSymmyPriceRevision,
  enrolledItem,
  findSymmyCurrentPrice,
  instant,
  priceContextOf,
  priceOperation,
  reviseOperation,
  revisesTooEarly,
} from './symmy-price-list-plan.ts';
import type { Digest, PriceContext } from './symmy-price-list-plan.ts';

const catalogModule = 'commerce.catalog';
export const createProductOperation = {
  entrypointKey: 'commerce.catalog.create-product',
  moduleId: catalogModule,
  schemaVersion: '2',
} as const;
export const bindInitialVariantOperation = {
  entrypointKey: 'commerce.catalog.bind-initial-variant-source',
  moduleId: catalogModule,
  schemaVersion: '1',
} as const;
export const correctProductOperation = {
  entrypointKey: 'commerce.catalog.correct-product',
  moduleId: catalogModule,
  schemaVersion: '1',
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
const productBindKey = 'product-bind';
const productCorrectKey = 'product-correct';
const productUpdateKey = 'product-update';
const variantCreateKey = 'variant-create';
const priceDefineKey = 'price-define';

type Source = Pick<SymmyFixtureExecutionPlan['items'][number]['source'], 'issuerId' | 'sourceNamespace'>;
type Variant = SymmyProductRow['variants'][number];
type VariantPrice = Variant['prices'][number];
type PriceDefaults = NonNullable<PriceContext['priceSource']['defaults']>;
type HeldProduct = SymmyProductCatalogFacts['products'][number];

/** A literal key that only exists when it has a value, so no absent value is ever written as undefined. */
const present = <Value>(key: string, value: Value | undefined): Readonly<Record<string, Value>> =>
  value === undefined ? {} : { [key]: value };

/** What the route enrolls for the products: where each kind of record lives, and the price grants when it has them. */
interface Enrollment {
  /** The Categories the route assigns every product to; none when it configures none. */
  readonly catalogCategories: NonNullable<SymmyFixtureExecutionPlan['catalogCategories']> | readonly [];
  /** What Catalog holds for the source product records, read when the request arrived. */
  readonly catalogProducts: SymmyProductCatalogFacts['products'];
  readonly catalogReadiness: SymmyFixtureExecutionPlan['catalogReadiness'];
  readonly inventorySource: SymmyFixtureExecutionPlan['inventorySource'];
  /** The company the route is enrolled for, when it is. */
  readonly legalEntityId: string | undefined;
  readonly mappingRevision: string;
  readonly prices: Option.Option<PriceContext>;
  /** The enrollment of the price revision, without which a price is only ever defined. */
  readonly revisions: Option.Option<PriceContext>;
  readonly routeScope: string;
  readonly source: Source;
}

const sameSource = (left: Source, right: Source) =>
  left.issuerId === right.issuerId && left.sourceNamespace === right.sourceNamespace;

/** The one issuer and namespace every catalog record of the request shares, or none when the route enrolls less. */
const catalogSource = (
  rows: SymmyProductRows,
  template: SymmyFixtureExecutionPlan,
  catalog: SymmyProductCatalogFacts | undefined,
): Option.Option<Source> => {
  const variants = rows.flatMap(({ variants: rowVariants }) => rowVariants);
  const updates = rows.some((row) => row.lifecycle === 'ACTIVE' || row.lifecycle === 'RETIRED');
  const texts = variants.some(({ localized }) => localized.length > 0);
  const further = rows.some(({ variants: rowVariants }) => rowVariants.length > 1);
  const product = enrolledItem(template, 'PRODUCT', createProductOperation);
  const required = [
    ...((catalog?.products.length ?? 0) > 0
      ? [
          enrolledItem(template, 'PRODUCT', bindInitialVariantOperation),
          enrolledItem(template, 'PRODUCT', correctProductOperation),
        ]
      : []),
    ...(template.catalogCategories === undefined
      ? []
      : [enrolledItem(template, 'PRODUCT', categoryAssignmentOperation)]),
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

/** Parts that cannot run into each other, whatever characters they hold. */
const lengthPrefixed = (parts: readonly string[]) => parts.map((part) => `${part.length}:${part}`).join('');

const trimTrailingZeros = (quantity: string) =>
  quantity.includes('.') ? quantity.replace(/(?<!0)0+$/u, '').replace(/\.$/u, '') : quantity;

/** The facts of one price once the route has named the parts of its identity the body does not. */
interface ResolvedPrice {
  readonly channelId: PriceDefaults['commercialScope']['channelId'];
  readonly groupCode: string | undefined;
  readonly marketId: PriceDefaults['commercialScope']['marketId'];
  readonly price: VariantPrice;
  readonly priceGroupRef: SymmyProductPriceGroupFacts[number]['priceGroupRef'] | undefined;
  readonly unitBasis: PriceDefaults['unitBasis'];
}

/**
 * Names every part of a price identity the body does not hold from the route defaults. A price of a route without
 * them, or one naming a price group the route's source did not create, is reported as unsupported, never guessed.
 */
const resolvePrice = (
  price: VariantPrice,
  context: PriceContext,
  groups: SymmyProductPriceGroupFacts,
): Option.Option<ResolvedPrice> => {
  const { defaults } = context.priceSource;
  const group =
    price.priceGroupCode === undefined ? undefined : groups.find(({ code }) => code === price.priceGroupCode);
  return defaults === undefined || (price.priceGroupCode !== undefined && group === undefined)
    ? Option.none()
    : Option.some({
        channelId: defaults.commercialScope.channelId,
        groupCode: price.priceGroupCode,
        marketId: defaults.commercialScope.marketId,
        price,
        priceGroupRef: group?.priceGroupRef,
        unitBasis: defaults.unitBasis,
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
  readonly currentPrices: SymmyPriceFacts['prices'];
  readonly digest: Digest<Failure>;
  readonly enrollment: Enrollment;
  readonly groups: SymmyProductPriceGroupFacts;
  readonly idempotencyKey: string;
  readonly importedAt: DateTime.Utc;
  readonly index: number;
  readonly row: SymmyProductRow;
  readonly tenantId: string;
}

interface VariantRef {
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly tenantId: string;
}
interface EffectRef {
  readonly effectKey: string;
  readonly itemKey: string;
}

/** A variant with its source record, its Variant id and the occurrence of this request. */
interface PlannedVariant {
  /** Whether this job creates the Variant: every further one of a new product, or a new SKU of a held one. */
  readonly created: boolean;
  /** What Catalog holds for this source Variant record, if it holds it. */
  readonly held: Option.Option<HeldProduct['variants'][number]>;
  /** Whether it is the Variant created with the product. Catalog decides it for a product it holds. */
  readonly initial: boolean;
  readonly occurrenceId: string;
  /** Where the body lists the variant. It orders the plan keys and never identifies an owner Variant. */
  readonly position: number;
  readonly record: string;
  readonly ref: VariantRef;
  readonly row: Variant;
}

/** A held further Variant has no create in this job, so a command on it names it. */
const heldVariantRef = (variant: PlannedVariant) => (variant.initial || variant.created ? undefined : variant.ref);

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
  product: Option.Option<HeldProduct>,
) {
  const { digest, idempotencyKey, index, tenantId } = facts;
  const record = yield* symmyNamedSourceRecordId('variant', row.identifier, digest);
  const held = product.pipe(
    Option.flatMap(({ variants }) => Option.fromUndefinedOr(variants.find(({ recordId }) => recordId === record))),
  );
  const variantId = Option.isSome(held) ? held.value.variantId : yield* newVariantId(facts, productRecord, record);
  const occurrence = yield* requestDigest(facts, 'variant-occurrence', idempotencyKey, index, position);
  return {
    created: Option.isNone(held) && (Option.isSome(product) || position > 0),
    held,
    initial: Option.match(product, {
      onNone: () => position === 0,
      onSome: ({ initialVariantId }) => initialVariantId === variantId,
    }),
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
    readonly variantParent: Option.Option<EffectRef>;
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
          ...present('variantRef', heldVariantRef(variant)),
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

/** A planned price item, defined or revised: what the plan counts of it. */
interface PlannedPriceItem {
  readonly effects: readonly object[];
  readonly itemKey: string;
}

/**
 * A price its list already holds for a variant Catalog already holds is revised, which the owner answers as
 * unchanged for the same amount; every other price is defined. A base price has no list to be read by.
 */
const writtenPrice = <Failure>(
  facts: Parameters<typeof buildPriceItem<Failure>>[0],
): Effect.Effect<Option.Option<PlannedPriceItem>, Failure> => {
  const { context, enrollment, importedAt, index, position, resolved, variant } = facts;
  const { price, priceGroupRef } = resolved;
  const current =
    priceGroupRef === undefined || Option.isNone(variant.held)
      ? Option.none<SymmyPriceFacts['prices'][number]>()
      : findSymmyCurrentPrice(facts.currentPrices, {
          channelId: resolved.channelId,
          currencyCode: price.currencyCode,
          marketId: resolved.marketId,
          priceGroupId: priceGroupRef.resourceId,
          sellingLegalEntityId: context.legalEntityId,
          unitBasis: resolved.unitBasis,
          variantId: variant.ref.resourceId,
        });
  if (Option.isNone(current) || Option.isNone(enrollment.revisions)) {
    return buildPriceItem(facts).pipe(Effect.map(Option.some));
  }
  return revisesTooEarly(price, current.value, importedAt)
    ? Effect.succeed(Option.none())
    : buildSymmyPriceRevision({
        ...facts,
        context: enrollment.revisions.value,
        current: current.value,
        itemKey: `product-${index}-variant-${position[0]}-price-${position[1]}`,
        row: { amount: price.amount, currencyCode: price.currencyCode, sku: variant.row.identifier.value },
      }).pipe(Effect.map(Option.some));
};

/** The variant item: its own create when this job creates it, and one effect per localized text and GTIN. */
const buildVariantItem = (
  facts: Pick<ProductFacts<never>, 'enrollment' | 'index' | 'idempotencyKey'> & {
    readonly evidenceRefs: readonly [string, ...string[]];
    readonly expectedProductRevision: number;
    readonly lifecycleDependency: EffectRef | undefined;
    readonly parent: EffectRef;
    readonly productRecord: string;
    readonly variant: PlannedVariant;
  },
) => {
  const { enrollment, evidenceRefs, expectedProductRevision, index, lifecycleDependency, parent } = facts;
  const { productRecord, variant } = facts;
  const { created, position } = variant;
  const { mappingRevision, routeScope, source } = enrollment;
  const correlation = (recordId: string) => ({
    issuerId: source.issuerId,
    mappingRevision,
    recordId,
    recordNamespace: source.sourceNamespace,
    routeScope,
  });
  const own = created ? [{ effectKey: variantCreateKey, itemKey: `product-${index}-variant-${position}` }] : [];
  const named = {
    ...present('variantParent', own[0]),
    ...present('variantRef', heldVariantRef(variant)),
  };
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
              expectedProductRevision,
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
          // No read this workload may make returns the revision of a variant text, so only a missing text is written.
          expectedRevision: 0,
          facts: { ...present('description', text.description), ...present('name', text.name) },
          locale: text.locale,
          reason: SYMMY_PRODUCT_REASON,
        },
      },
      ...named,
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
              ...named,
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

const hintBranches = (kinds: readonly (SymmyProductHintKind | 'PriceHint')[]) =>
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

const routeCategories = ({ catalogCategories }: SymmyFixtureExecutionPlan): Enrollment['catalogCategories'] =>
  catalogCategories ?? [];

/** One assignment per Category of the route. Catalog answers a product already in it as unchanged. */
const categoryAssignmentEffects = (categories: Enrollment['catalogCategories'], parent: EffectRef) =>
  categories.map((categoryRef, position) => ({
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
 * The first effect of a product, whose receipt names the Product and its initial Variant for every dependent one. A
 * new product is created. A held one is bound to the record of its initial Variant: a binding that exists changes
 * nothing, and unlike a create it needs none of the facts the product was created with.
 */
const rootEffect = <Failure>(
  facts: ProductFacts<Failure>,
  input: {
    readonly evidenceRef: string;
    readonly held: Option.Option<HeldProduct>;
    readonly initialRecord: string;
    readonly productRecord: string;
    readonly variantRef: VariantRef;
  },
) => {
  const { enrollment, row } = facts;
  const { evidenceRef, held, initialRecord, productRecord, variantRef } = input;
  const { mappingRevision, routeScope, source } = enrollment;
  const correlation = {
    issuerId: source.issuerId,
    mappingRevision,
    recordId: productRecord,
    recordNamespace: source.sourceNamespace,
    routeScope,
  };
  return Option.match(held, {
    onNone: () => ({
      effectKey: productCreateKey,
      intent: {
        _tag: 'CatalogCreateProduct',
        payload: {
          classification: { kind: 'INDEPENDENT_PRODUCT' },
          ...present('description', row.description),
          name: row.name,
          reason: SYMMY_PRODUCT_REASON,
          sourceCorrelation: { ...correlation, initialVariantRecordId: initialRecord },
          variantId: variantRef.resourceId,
        },
      },
      operation: createProductOperation,
    }),
    onSome: (product) => ({
      effectKey: productBindKey,
      intent: {
        _tag: 'CatalogBindInitialVariantSource',
        payload: {
          evidenceRef,
          expectedCreateInvocationId: product.createInvocationId,
          initialVariantRecordId: initialRecord,
          productSource: correlation,
        },
      },
      operation: bindInitialVariantOperation,
      originalTarget: product.productRef,
    }),
  });
};

/**
 * The correction of a held product whose name or description the ERP changed, or nothing. A description the body does
 * not send stays as it is: Catalog is asked only for what differs.
 */
const correctionEffects = (
  row: SymmyProductRow,
  held: Option.Option<HeldProduct>,
  input: { readonly dependsOn: readonly unknown[]; readonly evidenceRefs: readonly [string, ...string[]] },
) => {
  if (Option.isNone(held)) {
    return [];
  }
  const { description, name, productRef, revision } = held.value;
  const renamed = row.name !== name;
  const described = row.description !== undefined && row.description !== (description ?? '');
  if (!renamed && !described) {
    return [];
  }
  return [
    {
      dependsOn: input.dependsOn,
      effectKey: productCorrectKey,
      intent: {
        _tag: 'CatalogCorrectProduct',
        payload: {
          classification: {
            affectsOpenSelection: described,
            evidenceRefs: input.evidenceRefs,
            kind: 'COSMETIC_CORRECTION',
            productRef,
            reason: SYMMY_PRODUCT_REASON,
          },
          ...present('description', described ? row.description : undefined),
          expectedRevision: revision,
          ...present('name', renamed ? row.name : undefined),
          productRef,
          reason: SYMMY_PRODUCT_REASON,
        },
      },
      operation: correctProductOperation,
      originalTarget: productRef,
    },
  ];
};

/** One product: its item, the items of its variants and prices, and the unsupported groups it names. */
const buildProduct = Effect.fn('SymmyProductPlan.product')(function* buildProduct<Failure>(
  facts: ProductFacts<Failure>,
) {
  const { digest, enrollment, groups, idempotencyKey, index, row, tenantId } = facts;
  const { prices, source } = enrollment;
  const productItemKey = `product-${index}`;
  const [productOccurrence, productRecord] = yield* Effect.all(
    [
      requestDigest(facts, 'product-occurrence', idempotencyKey, index),
      symmyNamedSourceRecordId('product', row.identifier, digest),
    ],
    { concurrency: 2 },
  );
  const held = Option.fromUndefinedOr(enrollment.catalogProducts.find(({ recordId }) => recordId === productRecord));
  const rootKey = Option.isSome(held) ? productBindKey : productCreateKey;
  const parent = { effectKey: rootKey, itemKey: productItemKey };
  // The evidence names the source record, not the request: a product sent again under a new key is then the same
  // business intent, which the owner answers as a semantic replay instead of a conflict.
  const evidence = yield* digest(`evidence\u0000${tenantId}\u0000${productRecord}`);
  const evidenceRefs = [`symmy-product:${evidence}`] as const;
  const variants = yield* Effect.forEach(
    [...row.variants.entries()],
    ([position, variant]) => plannedVariant(facts, position, variant, productRecord, held),
    { concurrency: 1 },
  );
  // Binding names the record of the initial Variant, which this request need not list.
  const initialRecord = Option.match(held, {
    onNone: () => variants[0]?.record,
    onSome: ({ initialVariantId, variants: records }) =>
      records.find(({ variantId }) => variantId === initialVariantId)?.recordId,
  });
  const [first] = variants;
  if (initialRecord === undefined || first === undefined) {
    return Option.none();
  }
  const root = rootEffect(facts, {
    evidenceRef: evidenceRefs[0],
    held,
    initialRecord,
    productRecord,
    variantRef: first.ref,
  });
  const categoryEffects = categoryAssignmentEffects(enrollment.catalogCategories, parent);
  const currentRevision = Option.match(held, { onNone: () => 1, onSome: ({ revision }) => revision });
  const currentLifecycle = Option.match(held, { onNone: () => 'DRAFT', onSome: ({ lifecycle }) => lifecycle });
  // The readiness chain needs the facts a product is created with, so it runs for a new product only.
  const readinessPolicy = Option.isSome(held) ? undefined : enrollment.catalogReadiness;
  const readinessIneligible = readinessIneligibleFor(row, readinessPolicy);
  const updates = !readinessIneligible && row.lifecycle !== undefined && row.lifecycle !== currentLifecycle;
  const ready = row.lifecycle === 'ACTIVE' && !readinessIneligible ? readinessPolicy : undefined;
  // A product Catalog already holds may refuse the lifecycle change (it is not ready, and the readiness chain runs
  // for a new product only). Its prices and GTIN must then still get their own answer from their owners, so on a held
  // product nothing waits for the lifecycle change.
  const lifecycleGates = Option.isNone(held) && updates;
  const lifecycleDependency = Option.getOrUndefined(productLifecycleDependency(ready, lifecycleGates, productItemKey));
  const variantPlans = variants.map((variant) => ({
    ...buildVariantItem({
      ...facts,
      enrollment,
      evidenceRefs,
      expectedProductRevision: currentRevision,
      lifecycleDependency,
      parent,
      productRecord,
      variant,
    }),
    variant,
  }));
  // Every create of a further Variant expects the current revision, so the writes that move it come after them.
  const createdVariants = variantPlans.flatMap(({ created }) => created);
  const corrections = correctionEffects(row, held, { dependsOn: [parent, ...createdVariants], evidenceRefs });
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
            dependsOn: [rootKey, ...createdVariants, ...corrections.map(({ effectKey }) => effectKey)],
            effectKey: productUpdateKey,
            intent: {
              _tag: 'CatalogProductDependentEffect',
              parent,
              request: {
                _tag: 'UpdateProduct',
                payload: {
                  expectedRevision: currentRevision + corrections.length,
                  reason: SYMMY_PRODUCT_REASON,
                  targetLifecycle: row.lifecycle,
                },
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
    ...(ready === undefined && lifecycleGates ? [{ effectKey: productUpdateKey, itemKey: productItemKey }] : []),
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
                  writtenPrice({
                    ...facts,
                    context,
                    dependsOn: priceDependencies(created),
                    parent,
                    position: [variant.position, pricePosition],
                    resolved,
                    variant,
                    variantParent: Option.fromNullishOr(created[0]),
                  }),
              }),
            ),
          { concurrency: 1 },
        ),
    }),
  );
  const planned = yield* priceItems;
  const written = planned.length - planned.filter(Option.isNone).length;
  // No route writes a variant lifecycle, so only one that already is what the ERP says needs no report.
  const lifecycleUnwritten = variants.some(
    ({ held: record, row: { lifecycle } }) =>
      lifecycle !== undefined &&
      lifecycle !== Option.match(record, { onNone: () => 'WORK_IN_PROGRESS', onSome: (value) => value.lifecycle }),
  );
  const unsupported = [
    ...new Set([
      ...row.unsupported,
      ...(readinessIneligible && row.variants.length > 1 ? ['ClassificationHint' as const] : []),
      ...(lifecycleUnwritten ? ['VariantUpdateHint' as const] : []),
    ]),
    ...(written < row.variants.reduce((total, { prices: variantPrices }) => total + variantPrices.length, 0)
      ? ['PriceHint' as const]
      : []),
  ];
  const provisionEffects =
    enrollment.inventorySource === undefined
      ? []
      : variantPlans.map(({ created, variant }) => ({
          dependsOn: [parent, ...created],
          effectKey: `inventory-provision-${variant.position}`,
          intent: {
            _tag: 'CatalogProductDependentEffect',
            parent,
            request: {
              _tag: 'ProvisionSourceStockItem',
              itemKey: variant.row.identifier.value,
              source: enrollment.inventorySource,
            },
            ...present('variantParent', created[0]),
            ...present('variantRef', heldVariantRef(variant)),
          },
          operation: provisionStockItemOperation,
        }));
  const productItem = {
    effects: [root, ...corrections, ...updateEffect, ...categoryEffects, ...readinessEffects, ...provisionEffects],
    itemKey: productItemKey,
    source: {
      entityKind: 'PRODUCT',
      issuerId: source.issuerId,
      sourceNamespace: source.sourceNamespace,
      sourceRecordId: productRecord,
    },
    sourceOccurrenceId: uuidFromDigest(productOccurrence),
    ...present('unsupportedBranches', unsupported.length === 0 ? undefined : hintBranches(unsupported)),
  };
  return Option.some([
    productItem,
    ...variantPlans.flatMap(({ item }) => (Option.isSome(item) ? [item.value] : [])),
    ...planned.flatMap((item) => (Option.isSome(item) ? [item.value] : [])),
  ]);
});

export interface SymmyProductPlanInput<Failure> {
  /** What Catalog holds for the products, read from the route's own source when the request arrived. */
  readonly catalog: SymmyProductCatalogFacts | undefined;
  /** The prices the named lists hold for variants Catalog already holds, read when the request arrived. */
  readonly currentPrices: SymmyPriceFacts['prices'];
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
 * Maps the public products to one internal plan. A product is an item with its create (or, when Catalog holds it,
 * the binding of its initial Variant and only what differs),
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
  if (routeCategories(template).some((ref) => ref.tenantId !== tenantId)) {
    return Option.none();
  }
  const routeScope = template.sourceRouteId ?? route.routeId;
  // Facts read from another source than the route enrolls say nothing about these records, and a product without
  // facts has not been asked about.
  const source = catalogSource(rows, template, catalog).pipe(
    Option.filter(
      ({ issuerId, sourceNamespace }) =>
        catalog !== undefined &&
        issuerId === catalog.issuerId &&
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
    catalogCategories: routeCategories(template),
    catalogProducts: catalog?.products ?? [],
    catalogReadiness: template.catalogReadiness,
    inventorySource: template.inventorySource,
    legalEntityId,
    mappingRevision: template.sourceMappingVersion ?? route.mappingVersion,
    prices,
    revisions: priceContextOf(template, legalEntityId, reviseOperation),
    routeScope,
    source: source.value,
  };
  const products = yield* Effect.forEach(
    rows,
    (row, index) =>
      buildProduct({
        currentPrices: input.currentPrices,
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
    items.length > SYMMY_BATCH_MAX_PLAN_ITEMS ||
    items.some(({ effects }) => effects.length > SYMMY_PRODUCT_MAX_EFFECTS)
  ) {
    return yield* new SymmyProductPlanLimitError({ reason: SYMMY_PRODUCT_PLAN_LIMIT_REASON });
  }
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items });
});
