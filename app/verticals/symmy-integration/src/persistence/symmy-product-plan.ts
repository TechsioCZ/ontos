import { SYMMY_BATCH_MAX_PLAN_ITEMS, symmyNamedSourceRecordId } from '@app/shared-contracts/symmy';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  symmyEnrollmentEntityKind,
  SYMMY_PRODUCT_MAX_EFFECTS,
  SYMMY_PRODUCT_PLAN_LIMIT_REASON,
  SYMMY_PRODUCT_REASON,
  SymmyProductPlanLimitError,
} from '../../shared/domain/symmy-product-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyPriceFacts } from '../../shared/domain/symmy-price-batch.ts';
import { SYMMY_PRICE_REASON } from '../../shared/domain/symmy-price-list-batch.ts';
import type {
  SymmyProductCatalogFacts,
  SymmyProductHintKind,
  SymmyProductPriceGroupFacts,
  SymmyProductRow,
  SymmyProductRows,
} from '../../shared/domain/symmy-product-batch.ts';
import { decodeSymmyGtinCandidate } from '../../shared/domain/symmy-gtin-candidate.ts';
import { uuidFromDigest } from './derived-identity.ts';
import { catalogMediaOperations, symmyProductMediaPlan } from './symmy-product-media-plan.ts';
import { setSourceProductVisibilityOperation, symmyProductVisibilityPlan } from './symmy-product-visibility-plan.ts';
import {
  buildSymmyHeldPriceItem,
  enrolledItem,
  instant,
  priceContextOf,
  priceOperation,
  reviseOperation,
} from './symmy-price-list-plan.ts';
import { findSymmyHeldPrice, symmyOriginalPriceAssertion, symmyPriceRecordVersion } from './symmy-price-write.ts';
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

const [governAxesOperation, confirmCombinationOperation, productTextsOperation, , unitOperation, untypedOperation] =
  readinessOperations;
export const supplementaryFactsOperation = readinessOperation('set-product-supplementary-facts');
export const createProductUnitOperation = readinessOperation('create-product-unit');
export const setCategoriesOperation = readinessOperation('set-product-category-assignments');
export const retireGtinOperation = readinessOperation('retire-gtin');
export const reactivateProductOperation = readinessOperation('reactivate-product');
export const reactivateVariantOperation = readinessOperation('reactivate-variant');
export const retireProductOperation = readinessOperation('retire-product');
export const retireVariantOperation = readinessOperation('retire-variant');
export const removeVariantTextOperation = readinessOperation('remove-variant-localized-facts');

/** Operations a plan uses only when the row and what Catalog holds need them: the route must then enroll them. */
const operationsEnrolledOnDemand: ReadonlySet<string> = new Set(
  [
    ...readinessOperations,
    supplementaryFactsOperation,
    createProductUnitOperation,
    setCategoriesOperation,
    retireGtinOperation,
    reactivateProductOperation,
    reactivateVariantOperation,
    retireProductOperation,
    retireVariantOperation,
    removeVariantTextOperation,
    ...catalogMediaOperations,
    setSourceProductVisibilityOperation,
  ].map(({ entrypointKey }) => entrypointKey),
);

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
const readinessActivateKey = 'readiness-activate';
const readinessUntypedKey = 'readiness-untyped';
const variantConfirmKey = 'variant-confirm';
const productRetireKey = 'product-retire';
const variantRetireKey = 'variant-retire';
const productReactivateKey = 'product-reactivate';
const variantReactivateKey = 'variant-reactivate';
/** The most GTINs one import retires from a Variant, so its item stays within its effects. */
const retiredGtinsPerImport = 4;
const priceDefineKey = 'price-define';

type Source = Pick<SymmyFixtureExecutionPlan['items'][number]['source'], 'issuerId' | 'sourceNamespace'>;
type Variant = SymmyProductRow['variants'][number];
type VariantPrice = Variant['prices'][number];
type PriceDefaults = NonNullable<PriceContext['priceSource']['defaults']>;
type HeldProduct = SymmyProductCatalogFacts['products'][number];

/** A literal key that only exists when it has a value, so no absent value is ever written as undefined. */
const present = <Value>(key: string, value: Value | undefined): Readonly<Record<string, Value>> =>
  value === undefined ? {} : { [key]: value };

type ImportState = NonNullable<HeldProduct['importState']>;
type CategoryRef = NonNullable<HeldProduct['categoryRefs']>[number];
type UnitRef = NonNullable<SymmyFixtureExecutionPlan['catalogReadiness']>['unitRef'];

/** What the route enrolls for the products: where each kind of record lives, and the price grants when it has them. */
interface Enrollment {
  /** The Categories the route assigns every product to; none when it configures none. */
  readonly catalogCategories: NonNullable<SymmyFixtureExecutionPlan['catalogCategories']> | readonly [];
  /** What Catalog holds for the source product records, read when the request arrived. */
  readonly catalogProducts: SymmyProductCatalogFacts['products'];
  readonly catalogReadiness: SymmyFixtureExecutionPlan['catalogReadiness'];
  /** The categories of the ERP ids of the request; none when the categories route is not enrolled. */
  readonly categories: SymmyProductCatalogFacts['categories'];
  /** The commercial scope of each e-shop code the ERP may send; none when the route configures none. */
  readonly eshops: NonNullable<SymmyFixtureExecutionPlan['catalogEshops']>;
  /** The URL prefixes images may be fetched from; none when the route configures none. */
  readonly imageSources: readonly string[];
  readonly inventorySource: SymmyFixtureExecutionPlan['inventorySource'];
  /** The company the route is enrolled for, when it is. */
  readonly legalEntityId: string | undefined;
  readonly mappingRevision: string;
  readonly prices: Option.Option<PriceContext>;
  /** The enrollment of the price revision, without which a price is only ever defined. */
  readonly revisions: Option.Option<PriceContext>;
  readonly routeScope: string;
  readonly source: Source;
  readonly taxCategories: SymmyFixtureExecutionPlan['catalogTaxCategories'];
  /** The Units the request names: known ones, and the ones this job creates. */
  readonly units: ReadonlyMap<string, PlannedUnit>;
}

interface PlannedUnit {
  /** The effect that creates a Unit Catalog does not hold; none for a known one. */
  readonly created: Option.Option<EffectRef>;
  readonly ref: UnitRef;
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
/** An effect a Variant item takes from the plan of its Product. */
interface PlannedEffect {
  readonly dependsOn: readonly unknown[];
  readonly effectKey: string;
  readonly intent: object;
  readonly operation: typeof provisionStockItemOperation | ReturnType<typeof readinessOperation>;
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
                ...symmyOriginalPriceAssertion(price, resolved.unitBasis, priceSource.sourceAuthority),
                sourceAssertionId: occurrenceId,
                sourceAuthority: priceSource.sourceAuthority,
                sourceRecord: {
                  // Version 1 is the initial source fact, not this delivery's occurrence.
                  sourceChangeCorrelation: `initial:${record}`,
                  sourceRecordRef: recordId,
                  sourceRecordVersion: symmyPriceRecordVersion('1', price.amountWithVat),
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
  readonly effects: readonly { readonly dependsOn?: readonly unknown[]; readonly effectKey: string }[];
  readonly itemKey: string;
}

/**
 * A price Pricing holds for a variant Catalog already holds, in a price list or outside one, is kept or written by what
 * the row says; every other price is defined. None when Pricing has no way to hold what the row says.
 */
const writtenPrice = Effect.fn('SymmyProductPlan.writtenPrice')(function* written<Failure>(
  facts: Parameters<typeof buildPriceItem<Failure>>[0] & {
    readonly productRef: Option.Option<HeldProduct['productRef']>;
  },
) {
  const { context, enrollment, index, position, resolved, variant } = facts;
  const { price, priceGroupRef } = resolved;
  const held = Option.all({ productRef: facts.productRef, record: variant.held }).pipe(
    Option.flatMap(({ productRef }) =>
      findSymmyHeldPrice(facts.currentPrices, {
        catalogSelection: {
          productRef,
          variantRef: {
            moduleId: 'commerce.catalog',
            resourceId: variant.ref.resourceId,
            resourceType: 'commerce.catalog.variant',
            tenantId: productRef.tenantId,
          },
        },
        commercialScope: {
          channelId: resolved.channelId,
          marketId: resolved.marketId,
          sellingLegalEntityId: context.legalEntityId,
        },
        currencyCode: price.currencyCode,
        priceGroupSelector: priceGroupRef === undefined ? { kind: 'NO_GROUP' } : { kind: 'PRICE_GROUP', priceGroupRef },
        unitBasis: resolved.unitBasis,
      }),
    ),
  );
  if (Option.isNone(held)) {
    return Option.some<PlannedPriceItem>(yield* buildPriceItem(facts));
  }
  // A route that does not enroll the revision cannot change a price that exists.
  if (Option.isNone(enrollment.revisions)) {
    return Option.none<PlannedPriceItem>();
  }
  const record = yield* requestDigest(facts, 'product-price-record', priceIdentity(variant.record, resolved));
  return yield* buildSymmyHeldPriceItem({
    ...facts,
    context: enrollment.revisions.value,
    held: held.value,
    itemKey: `product-${index}-variant-${position[0]}-price-${position[1]}`,
    money: price,
    recordRef: `symmy-price:${record}`,
  });
});

type LocalizedText = Variant['localized'][number];

interface StatedText {
  readonly description?: string;
  readonly name?: string;
  readonly shortDescription?: string;
}
const sameText = (held: StatedText | undefined, wanted: StatedText) =>
  held?.description === wanted.description &&
  held?.name === wanted.name &&
  held?.shortDescription === wanted.shortDescription;

/** The texts of a variant Catalog does not state as the row does, each fenced on the revision it holds. */
const variantTexts = (localized: readonly LocalizedText[], held: ImportState['variants'][number] | undefined) =>
  localized.flatMap((text) => {
    const current = held?.localized.find(({ locale }) => locale === text.locale);
    const facts = { ...present('description', text.description), ...present('name', text.name) };
    return sameText(current, facts) ? [] : [{ expectedRevision: current?.revision ?? 0, facts, locale: text.locale }];
  });

type GtinAssignment = NonNullable<HeldProduct['gtins']>[number];

/** The retirement of a code this source confirmed on a Variant that no longer states it. */
interface GtinRelease {
  readonly assignment: GtinAssignment;
  readonly effect: EffectRef;
}

/** The releases of one request, by code and by the plan item that writes them. */
interface GtinReleases {
  readonly byCode: ReadonlyMap<string, GtinRelease>;
  readonly byItem: ReadonlyMap<string, readonly GtinRelease[]>;
}

const sentCode = (row: Variant) =>
  row.gtin === undefined
    ? Effect.succeed(Option.none<string>())
    : decodeSymmyGtinCandidate(row.gtin.candidateJson).pipe(Effect.option);

/**
 * Whether a card stays retired once the job ran: the ERP states it retired, or Catalog holds it retired and nothing
 * reactivates it. Such a card keeps no code, so another Product can take it.
 */
const staysRetired = ({ held, row }: PlannedVariant) =>
  row.lifecycle === 'RETIRED' || Option.exists(held, ({ lifecycle }) => lifecycle === 'RETIRED');

/**
 * Whether the code a Variant states has to be confirmed, from which revision, and after which release. A code this
 * source holds on another Variant of the request is released first; a retired code is taken from its own revision.
 */
const gtinConfirmation = Effect.fn('SymmyProductPlan.gtin')(function* gtin(
  row: Variant,
  assignments: readonly GtinAssignment[] | undefined,
  gtins: { readonly codes: readonly GtinAssignment[]; readonly releases: GtinReleases },
) {
  const code = Option.getOrUndefined(yield* sentCode(row));
  const own = assignments?.find((assignment) => assignment.code === code);
  if (row.gtin === undefined || own?.state === 'CONFIRMED') {
    return Option.none();
  }
  const release = code === undefined ? undefined : gtins.releases.byCode.get(code);
  const held = own ?? gtins.codes.find((assignment) => assignment.code === code);
  const retiredRevisionOfCode = held?.state === 'RETIRED' ? held.revision : undefined;
  return Option.some({
    ...row.gtin,
    after: release === undefined ? [] : [release.effect],
    expectedRevision: release === undefined ? retiredRevisionOfCode : release.assignment.revision + 1,
  });
});

const releaseEffect = (
  { assignment, effect }: GtinRelease,
  input: {
    readonly dependsOn: readonly unknown[];
    readonly effectiveAt: string;
    readonly evidenceRefs: readonly [string, ...string[]];
    readonly named: object;
    readonly parent: EffectRef;
  },
) => ({
  dependsOn: input.dependsOn,
  effectKey: effect.effectKey,
  intent: {
    _tag: 'CatalogProductDependentEffect',
    parent: input.parent,
    request: {
      _tag: 'RetireVariantGtin',
      payload: {
        attributionEvidenceRef: input.evidenceRefs[0],
        code: assignment.code,
        effectiveAt: input.effectiveAt,
        expectedRevision: assignment.revision,
        previousTarget: assignment.target,
        reason: SYMMY_PRODUCT_REASON,
        supersededEvidenceRef: assignment.attributionEvidenceRef,
      },
    },
    ...input.named,
  },
  operation: retireGtinOperation,
});

/**
 * The text a Variant holds in the route's locale and the ERP no longer sends. The ERP's texts of a locale the route
 * configures are whole statements, so Catalog must not keep one the row leaves out.
 */
const removedVariantText = (
  localized: readonly LocalizedText[],
  held: ImportState['variants'][number] | undefined,
  locale: ImportState['localized'][number]['locale'] | undefined,
) =>
  Option.fromUndefinedOr(
    localized.some((text) => text.locale === locale)
      ? undefined
      : held?.localized.find(
          (text) => text.locale === locale && (text.name !== undefined || text.description !== undefined),
        ),
  );

/** Whether the ERP sells this card: it states it live, or says nothing about its lifecycle. */
const sold = ({ row: { lifecycle } }: PlannedVariant) => lifecycle === undefined || lifecycle === 'ACTIVE';

/** The revision a held Variant the row states as retired is retired from; none when there is nothing to retire. */
const retiredRevision = (variant: PlannedVariant, held: ImportState['variants'][number] | undefined) =>
  Option.fromUndefinedOr(
    variant.row.lifecycle === 'RETIRED' && held !== undefined && held.lifecycle !== 'RETIRED'
      ? held.revision
      : undefined,
  );

const retireVariantEffect = (input: {
  readonly dependsOn: readonly unknown[];
  readonly evidenceRefs: readonly [string, ...string[]];
  readonly productRef: HeldProduct['productRef'] | undefined;
  readonly revision: number;
  readonly variantRef: VariantRef;
}) => ({
  dependsOn: input.dependsOn,
  effectKey: variantRetireKey,
  intent: {
    _tag: 'CatalogRetireVariant',
    payload: {
      expectedVariantRevision: input.revision,
      reason: SYMMY_PRODUCT_REASON,
      variantRef: input.variantRef,
    },
    ...present('productRef', input.productRef),
  },
  operation: retireVariantOperation,
  originalTarget: input.variantRef,
});

/**
 * The Variants of a held Product this source created and the row no longer lists. The ERP sends whole products, so
 * such a card is no longer sold. A Variant of another source, or of none, is not listed here and stays.
 */
const omittedVariants = (held: Option.Option<HeldProduct>, planned: readonly PlannedVariant[]) =>
  Option.match(held, {
    onNone: () => [],
    onSome: ({ importState, variants }) => {
      const listed = new Set(planned.map(({ record }) => record));
      return variants.flatMap(({ lifecycle, recordId, variantId }) => {
        const state = importState?.variants.find(({ variantRef }) => variantRef.resourceId === variantId);
        return listed.has(recordId) || lifecycle === 'RETIRED' || state === undefined || state.lifecycle === 'RETIRED'
          ? []
          : [{ recordId, revision: state.revision, variantRef: state.variantRef }];
      });
    },
  });

/**
 * A held Variant the row does not list and this job writes: one it retires, or one that releases a code another
 * Variant of the request states.
 */
interface UnlistedVariant {
  readonly recordId: string;
  /** The revision it is retired from; null when it is retired already. */
  readonly revision: number | null;
  readonly variantRef: VariantRef;
}

/** One item for each unlisted Variant, since a source record belongs to one item. */
const unlistedVariantItems = <Failure>(
  facts: ProductFacts<Failure>,
  input: {
    readonly evidenceRefs: readonly [string, ...string[]];
    readonly parent: EffectRef;
    readonly productRef: HeldProduct['productRef'] | undefined;
    readonly releases: GtinReleases;
    readonly unlisted: readonly UnlistedVariant[];
  },
) =>
  Effect.forEach(
    [...input.unlisted.entries()],
    Effect.fnUntraced(function* unlistedItem([position, unlisted]: readonly [number, UnlistedVariant]) {
      const { enrollment, idempotencyKey, importedAt, index } = facts;
      const { source } = enrollment;
      const itemKey = `product-${index}-retired-variant-${position}`;
      const occurrence = yield* requestDigest(facts, 'variant-retirement', idempotencyKey, index, unlisted.recordId);
      const released = (input.releases.byItem.get(itemKey) ?? []).map((release) =>
        releaseEffect(release, {
          dependsOn: [input.parent],
          effectiveAt: DateTime.formatIso(importedAt),
          evidenceRefs: input.evidenceRefs,
          named: { variantRef: unlisted.variantRef },
          parent: input.parent,
        }),
      );
      const retirement =
        unlisted.revision === null
          ? []
          : [
              retireVariantEffect({
                dependsOn: [input.parent, ...released.map(({ effectKey }) => effectKey)],
                evidenceRefs: input.evidenceRefs,
                productRef: input.productRef,
                revision: unlisted.revision,
                variantRef: unlisted.variantRef,
              }),
            ];
      return {
        effects: [...released, ...retirement],
        itemKey,
        source: {
          entityKind: 'VARIANT',
          issuerId: source.issuerId,
          sourceNamespace: source.sourceNamespace,
          sourceRecordId: unlisted.recordId,
        },
        sourceOccurrenceId: uuidFromDigest(occurrence),
      };
    }),
    { concurrency: 1 },
  );

/**
 * The variant item: its own create when this job creates it, its reactivation, one effect per changed text and GTIN,
 * and the writes of the job a further Variant owns itself.
 */
const buildVariantItem = Effect.fn('SymmyProductPlan.variantItem')(function* variantItem(
  facts: Pick<ProductFacts<never>, 'enrollment' | 'importedAt' | 'index'> & {
    /** What the confirmation of this Variant waits for; none when this item does not confirm it. */
    readonly confirmAfter: Option.Option<readonly EffectRef[]>;
    readonly evidenceRefs: readonly [string, ...string[]];
    readonly expectedProductRevision: number;
    /** The Unit and stock writes of a further Variant, which wait for its create. */
    readonly further: readonly PlannedEffect[];
    readonly gtins: { readonly codes: readonly GtinAssignment[]; readonly releases: GtinReleases };
    readonly held: Option.Option<HeldProduct>;
    readonly lifecycleDependency: EffectRef | undefined;
    readonly parent: EffectRef;
    readonly productRecord: string;
    readonly productRef: Option.Option<HeldProduct['productRef']>;
    /** The revision a retired held Variant is reactivated from; none for every other Variant. */
    readonly reactivatedFrom: Option.Option<number>;
    readonly variant: PlannedVariant;
  },
) {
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
  const heldVariant = facts.held.pipe(
    Option.flatMap(({ importState }) => Option.fromUndefinedOr(importState)),
    Option.flatMap(({ variants }) =>
      Option.fromUndefinedOr(variants.find(({ variantRef }) => variantRef.resourceId === variant.ref.resourceId)),
    ),
  );
  const reactivate = Option.toArray(facts.reactivatedFrom).map((expectedVariantRevision) => ({
    dependsOn: [parent],
    effectKey: variantReactivateKey,
    intent: {
      _tag: 'CatalogReactivateVariant',
      payload: { evidenceRefs, expectedVariantRevision, reason: SYMMY_PRODUCT_REASON, variantRef: variant.ref },
      ...present('productRef', Option.getOrUndefined(facts.productRef)),
    },
    operation: reactivateVariantOperation,
    originalTarget: variant.ref,
  }));
  const afterReactivation = reactivate.map(({ effectKey }) => effectKey);
  const removals = Option.all({
    productRef: facts.productRef,
    text: removedVariantText(
      variant.row.localized,
      Option.getOrUndefined(heldVariant),
      enrollment.catalogReadiness?.locale,
    ),
  }).pipe(Option.toArray);
  const removed = removals.map(({ productRef, text }) => ({
    dependsOn: [parent, ...afterReactivation],
    effectKey: 'variant-facts-remove',
    intent: {
      _tag: 'CatalogRemoveVariantLocalizedFacts',
      payload: {
        evidenceRefs,
        expectedRevision: text.revision,
        locale: text.locale,
        productRef,
        reason: SYMMY_PRODUCT_REASON,
        variantRef: variant.ref,
      },
    },
    operation: removeVariantTextOperation,
    originalTarget: variant.ref,
  }));
  const texts = variantTexts(variant.row.localized, Option.getOrUndefined(heldVariant)).map((text, textIndex) => ({
    dependsOn: created ? [parent, variantCreateKey] : [parent, ...afterReactivation],
    effectKey: `variant-facts-${textIndex}`,
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: {
        _tag: 'SetVariantLocalizedFacts',
        payload: { ...text, evidenceRefs, reason: SYMMY_PRODUCT_REASON },
      },
      ...named,
    },
    operation: variantFactsOperation,
  }));
  const assignments = facts.held.pipe(
    Option.flatMap(({ gtins }) => Option.fromUndefinedOr(gtins)),
    Option.map((gtins) => gtins.filter(({ variantRef }) => variantRef.resourceId === variant.ref.resourceId)),
  );
  const confirmation = staysRetired(variant)
    ? Option.none()
    : yield* gtinConfirmation(variant.row, Option.getOrUndefined(assignments), facts.gtins);
  const gtinDependencies = [
    ...(created ? [parent, variantCreateKey] : [parent, ...afterReactivation]),
    ...(Option.isSome(facts.confirmAfter) ? [variantConfirmKey] : []),
    ...(lifecycleDependency === undefined ? [] : [lifecycleDependency]),
  ];
  const retired = (facts.gtins.releases.byItem.get(`product-${index}-variant-${position}`) ?? []).map((release) =>
    releaseEffect(release, {
      dependsOn: gtinDependencies,
      effectiveAt: variant.row.gtin?.effectiveAt ?? DateTime.formatIso(facts.importedAt),
      evidenceRefs,
      named,
      parent,
    }),
  );
  const confirm = Option.toArray(confirmation).map((stated) => ({
    dependsOn: [...gtinDependencies, ...retired.map(({ effectKey }) => effectKey), ...stated.after],
    effectKey: 'variant-gtin',
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: {
        _tag: 'ConfirmVariantGtin',
        payload: {
          attributionEvidenceRef: evidenceRefs[0],
          candidateJson: stated.candidateJson,
          effectiveAt: stated.effectiveAt,
          ...present('expectedRevision', stated.expectedRevision),
          reason: SYMMY_PRODUCT_REASON,
        },
      },
      ...named,
    },
    operation: confirmGtinOperation,
  }));
  const combination = Option.toArray(facts.confirmAfter).map((after) => ({
    dependsOn: [parent, ...own, ...afterReactivation, ...after],
    effectKey: variantConfirmKey,
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: { _tag: 'HeldCatalogReadiness', evidenceRefs, step: 'CONFIRM' },
      ...named,
    },
    operation: confirmCombinationOperation,
  }));
  const written = [...texts, ...removed, ...retired, ...confirm];
  const retirement = retiredRevision(variant, Option.getOrUndefined(heldVariant)).pipe(Option.toArray, (revisions) =>
    revisions.map((revision) =>
      retireVariantEffect({
        dependsOn: [parent, ...written.map(({ effectKey }) => effectKey)],
        evidenceRefs,
        productRef: Option.getOrUndefined(facts.productRef),
        revision,
        variantRef: variant.ref,
      }),
    ),
  );
  const effects = [...create, ...reactivate, ...combination, ...written, ...retirement, ...facts.further];
  const inThisItem = (planned: readonly { readonly effectKey: string }[]) =>
    planned.map(({ effectKey }) => ({ effectKey, itemKey: `product-${index}-variant-${position}` }));
  return {
    confirmed: inThisItem(combination),
    created: own,
    item:
      effects.length === 0
        ? Option.none()
        : Option.some({
            effects,
            itemKey: `product-${index}-variant-${position}`,
            source: {
              entityKind: 'VARIANT',
              issuerId: source.issuerId,
              sourceNamespace: source.sourceNamespace,
              sourceRecordId: variant.record,
            },
            sourceOccurrenceId: variant.occurrenceId,
          }),
    reactivated: inThisItem(reactivate),
    retired: inThisItem(retirement),
  };
});

const hintBranches = (
  kinds: readonly (SymmyProductHintKind | 'AssortmentHint' | 'CategoryHint' | 'PriceHint' | 'TaxHint')[],
) => kinds.map((kind) => ({ branchKey: kind, kind }));

/** Whether the row states attributes or a classification, which the axis-free untyped readiness cannot describe. */
const beyondReadiness = (row: SymmyProductRow) =>
  row.unsupported.includes('AttributeHint') || row.unsupported.includes('ClassificationHint');

const readinessIneligibleFor = (row: SymmyProductRow, policy: Enrollment['catalogReadiness']) =>
  row.lifecycle === 'ACTIVE' && policy !== undefined && beyondReadiness(row);

const productLifecycleDependency = (
  ready: Enrollment['catalogReadiness'],
  updates: boolean,
  itemKey: string,
): Option.Option<{ readonly effectKey: string; readonly itemKey: string }> => {
  if (ready !== undefined) {
    return Option.some({ effectKey: readinessActivateKey, itemKey });
  }
  if (updates) {
    return Option.some({ effectKey: productUpdateKey, itemKey });
  }
  return Option.none();
};

const routeCategories = ({ catalogCategories }: SymmyFixtureExecutionPlan): Enrollment['catalogCategories'] =>
  catalogCategories ?? [];

const sameCategory = (left: CategoryRef, right: CategoryRef) => left.resourceId === right.resourceId;

/**
 * The Category writes of one Product. A row that names ERP categories makes the Product's direct assignments exactly
 * those, in one command: nothing changes when one of them is unknown or the assignments of a held Product cannot be
 * read, which is reported. A row that names none keeps the route's Categories and assigns only what is missing.
 */
const categoryChanges = (
  row: SymmyProductRow,
  held: Option.Option<HeldProduct>,
  enrollment: Pick<Enrollment, 'catalogCategories' | 'categories'>,
) => {
  const none: readonly CategoryRef[] = [];
  const current = Option.match(held, { onNone: () => none, onSome: ({ categoryRefs }) => categoryRefs });
  const missing = (wanted: readonly CategoryRef[]) =>
    wanted.filter((ref) => !(current ?? []).some((assigned) => sameCategory(assigned, ref)));
  if (row.categories === undefined) {
    return {
      add: missing(enrollment.catalogCategories),
      set: Option.none<readonly CategoryRef[]>(),
      unsupported: false,
    };
  }
  const wanted = row.categories.map((id) => enrollment.categories?.find(({ categoryId }) => categoryId === id));
  const known = wanted.flatMap((category) => (category === undefined ? [] : [category.categoryRef]));
  if (current === undefined || known.length !== row.categories.length) {
    return { add: [], set: Option.none<readonly CategoryRef[]>(), unsupported: true };
  }
  const unchanged = missing(known).length === 0 && current.length === known.length;
  return { add: [], set: unchanged ? Option.none() : Option.some(known), unsupported: false };
};

const categoryEffectsOf = (changes: ReturnType<typeof categoryChanges>, parent: EffectRef) => [
  ...changes.add.map((categoryRef, position) => ({
    dependsOn: [parent],
    effectKey: `category-assign-${position}`,
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: { _tag: 'AddProductCategoryAssignment', payload: { categoryRef, reason: SYMMY_PRODUCT_REASON } },
    },
    operation: categoryAssignmentOperation,
  })),
  ...Option.toArray(changes.set).map((categoryRefs) => ({
    dependsOn: [parent],
    effectKey: 'category-set',
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: { _tag: 'SetProductCategories', payload: { categoryRefs, reason: SYMMY_PRODUCT_REASON } },
    },
    operation: setCategoriesOperation,
  })),
];

const trimRate = (rate: string) => (rate.includes('.') ? trimTrailingZeros(rate) : rate);

/**
 * The supplementary facts of a Product as one whole statement, or nothing when Catalog already states them. A VAT
 * rate the route maps to no tax category is reported and keeps the tax category Catalog holds.
 */
const supplementaryStatement = (
  row: SymmyProductRow,
  state: ImportState['supplementaryFacts'] | undefined,
  taxCategories: Enrollment['taxCategories'],
) => {
  const mapped =
    row.vatRate === undefined
      ? undefined
      : Object.entries(taxCategories ?? {}).find(([rate]) => trimRate(rate) === trimRate(row.vatRate ?? ''))?.[1];
  const unknownRate = row.vatRate !== undefined && mapped === undefined;
  // A route that maps no rate says nothing about tax categories, so Catalog keeps the one it holds.
  const kept = unknownRate || Object.keys(taxCategories ?? {}).length === 0;
  const wanted = {
    ...present('internalDescription', row.internalDescription),
    ...present('taxCategory', kept ? state?.taxCategory : mapped),
    ...present('volumeUnit', row.volumeUnit),
    ...present('warrantyMonths', row.warrantyMonths),
  };
  const changed =
    state?.internalDescription !== row.internalDescription ||
    state?.taxCategory !== wanted['taxCategory'] ||
    state?.volumeUnit !== row.volumeUnit ||
    state?.warrantyMonths !== row.warrantyMonths;
  return {
    statement: changed ? Option.some({ ...wanted, expectedRevision: state?.revision ?? 0 }) : Option.none(),
    unknownRate,
  };
};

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
 * not send is removed: the ERP's product is a whole statement.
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
  const described = row.description !== description;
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
          ...present('clearDescription', described && row.description === undefined ? true : undefined),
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

/**
 * The localized statement of a Product in the route's locale, or nothing when Catalog already states it. The
 * readiness of a new Product writes it in its NAME step, and a new Product already has its name and description, so
 * without a readiness only a short description is worth a write of its own.
 */
const productTexts = (
  row: SymmyProductRow,
  held: Option.Option<HeldProduct>,
  locale: ImportState['localized'][number]['locale'] | undefined,
) => {
  const facts = {
    name: row.name,
    ...present('description', row.description),
    ...present('shortDescription', row.shortDescription),
  };
  const entry = held.pipe(
    Option.flatMap(({ importState }) => Option.fromUndefinedOr(importState)),
    Option.flatMap(({ localized }) => Option.fromUndefinedOr(localized.find((text) => text.locale === locale))),
    Option.getOrUndefined,
  );
  const stated = Option.isSome(held) ? sameText(entry, facts) : row.shortDescription === undefined;
  return locale === undefined || stated
    ? Option.none<{ readonly expectedRevision: number; readonly facts: typeof facts; readonly locale: string }>()
    : Option.some({ expectedRevision: entry?.revision ?? 0, facts, locale });
};

/**
 * The Variant a held draft is activated with. Under the route's axis-free readiness Catalog holds at most one ACTIVE
 * Variant of a Product, because two would have the same (empty) combination: the initial one, or the first the row
 * lists when the initial one is retired or not listed. A retired Variant is never confirmed.
 */
const activatingVariant = (state: ImportState, variants: readonly PlannedVariant[]): Option.Option<PlannedVariant> => {
  const usable = variants.filter((variant) => {
    const current = state.variants.find(({ variantRef }) => variantRef.resourceId === variant.ref.resourceId);
    return current !== undefined && current.lifecycle !== 'RETIRED';
  });
  return Option.fromUndefinedOr(usable.find(({ initial }) => initial) ?? usable[0]);
};

const anyActive = (state: ImportState) => state.variants.some(({ lifecycle }) => lifecycle === 'ACTIVE');

/** The readiness a held draft needs for the ERP to have it ACTIVE, step by step from what Catalog holds. */
const heldReadinessSteps = (state: ImportState) => [
  ...(state.axisRevision === 0 ? (['AXES'] as const) : []),
  ...(anyActive(state) ? [] : (['CONFIRM'] as const)),
];

const needsUntypedDecision = (state: ImportState) =>
  !state.productTypeAssigned && state.untypedDecision.state !== 'CONFIRMED';

/**
 * The Variants their own items confirm, so every card the ERP sells ends ACTIVE in the job that imports it. A new
 * Product's initial Variant, and the one a held draft is activated with, are confirmed by the Product item. `left`
 * says a sold card stays unconfirmed: the route cannot confirm it, or Catalog needs Variant axes for it.
 */
const furtherConfirmations = (input: {
  readonly held: Option.Option<HeldProduct>;
  readonly lifecycle: LifecyclePlan;
  readonly policy: Enrollment['catalogReadiness'];
  readonly row: SymmyProductRow;
  readonly variants: readonly PlannedVariant[];
}) => {
  const { held, lifecycle, policy, row, variants } = input;
  const nothing = { left: false, positions: new Set<number>() };
  const confirming = (chosen: readonly PlannedVariant[]) => ({
    left: false,
    positions: new Set(chosen.map(({ position }) => position)),
  });
  if (Option.isNone(held)) {
    return lifecycle.ready === undefined
      ? nothing
      : confirming(variants.filter((variant) => !variant.initial && sold(variant)));
  }
  const state = held.value.importState;
  const live = row.lifecycle === undefined || row.lifecycle === 'ACTIVE';
  if (state === undefined || !live || (state.lifecycle !== 'ACTIVE' && Option.isNone(lifecycle.heldState))) {
    return nothing;
  }
  const pending = variants.filter((variant) => {
    const current = state.variants.find(({ variantRef }) => variantRef.resourceId === variant.ref.resourceId);
    return sold(variant) && (current === undefined || current.lifecycle === 'WORK_IN_PROGRESS');
  });
  if (policy === undefined || beyondReadiness(row) || state.productTypeAssigned) {
    return { ...nothing, left: pending.length > 0 };
  }
  const activated = lifecycle.heldState.pipe(
    Option.filter((draft) => !anyActive(draft)),
    Option.flatMap((draft) => activatingVariant(draft, variants)),
  );
  return confirming(
    pending.filter(({ ref }) => !Option.exists(activated, (variant) => variant.ref.resourceId === ref.resourceId)),
  );
};

/**
 * Whether an ACTIVE untyped Product must have its decision stated: the decision is bound to the Product revision and
 * the Variant inventory, so a correction, a new, confirmed, retired or reactivated Variant leaves it stale, and a job
 * that stopped before stating it left none.
 */
const staleUntypedDecision = (
  held: Option.Option<HeldProduct>,
  moved: number,
  input: Pick<ProductWrites, 'row'> & { readonly policy: Enrollment['catalogReadiness'] },
) =>
  input.policy !== undefined &&
  input.row.lifecycle !== 'RETIRED' &&
  held.pipe(
    Option.flatMap(({ importState }) => Option.fromUndefinedOr(importState)),
    Option.exists(
      (state) =>
        state.lifecycle === 'ACTIVE' &&
        !state.productTypeAssigned &&
        (state.untypedDecision.state === 'CONFIRMED'
          ? moved > 0
          : input.row.lifecycle !== 'DRAFT' && !beyondReadiness(input.row)),
    ),
  );

const heldDraftReady = (
  row: SymmyProductRow,
  held: Option.Option<HeldProduct>,
  variants: readonly PlannedVariant[],
  policy: Enrollment['catalogReadiness'],
): Option.Option<ImportState> =>
  held.pipe(
    Option.flatMap(({ importState }) => Option.fromUndefinedOr(importState)),
    Option.filter(
      (state) =>
        policy !== undefined &&
        row.lifecycle === 'ACTIVE' &&
        !beyondReadiness(row) &&
        state.lifecycle === 'DRAFT' &&
        Option.isSome(activatingVariant(state, variants)),
    ),
  );

/** Whether a Variant Catalog holds already has the Unit the ERP names, or the route's one. */
const hasUnit = (
  variant: ImportState['variants'][number] | undefined,
  ref: UnitRef,
  policy: Enrollment['catalogReadiness'],
) =>
  variant?.unit !== undefined &&
  variant.unit.unitRef.resourceId === ref.resourceId &&
  (policy === undefined || variant.unit.divisible === policy.divisible);

interface UnitWrite {
  readonly divisible: boolean;
  readonly variant: PlannedVariant;
}

/**
 * The Unit writes of a held Product: each ACTIVE Variant of an ACTIVE Product, and the one a draft this job
 * activates is activated with, that has another Unit. Catalog accepts a Unit only there, so a Unit the row names for any other
 * Variant is reported.
 */
const heldUnitWrites = (input: {
  /** The Variant this job makes ACTIVE; none when it activates nothing. */
  readonly activating: Option.Option<PlannedVariant>;
  /** The positions of the Variants their own items confirm. */
  readonly confirmed: ReadonlySet<number>;
  readonly policy: Enrollment['catalogReadiness'];
  readonly ref: UnitRef;
  readonly row: SymmyProductRow;
  readonly state: ImportState | undefined;
  readonly variants: readonly PlannedVariant[];
}) => {
  const { activating, confirmed, policy, ref, row, state, variants } = input;
  const active = state?.lifecycle === 'ACTIVE' && (row.lifecycle === undefined || row.lifecycle === 'ACTIVE');
  const writes: UnitWrite[] = [];
  let skipped = false;
  for (const variant of variants) {
    const current = state?.variants.find(({ variantRef }) => variantRef.resourceId === variant.ref.resourceId);
    const activated =
      confirmed.has(variant.position) || Option.exists(activating, (chosen) => chosen.position === variant.position);
    // A Variant the row retires gets no Unit.
    const held = current?.lifecycle === 'ACTIVE' && (active || Option.isSome(activating)) && sold(variant);
    if (activated || held) {
      if (!hasUnit(current, ref, policy)) {
        writes.push({ divisible: policy?.divisible ?? current?.unit?.divisible ?? false, variant });
      }
    } else if (row.unit !== undefined) {
      skipped = true;
    }
  }
  return { skipped, writes };
};

/**
 * How a product reaches the lifecycle the ERP states: a new one through the readiness of its creation, a held draft
 * through the steps Catalog still asks for, and any other change as a plain update.
 */
const lifecyclePlan = (
  row: SymmyProductRow,
  held: Option.Option<HeldProduct>,
  variants: readonly PlannedVariant[],
  policy: Enrollment['catalogReadiness'],
  itemKey: string,
) => {
  const currentRevision = Option.match(held, { onNone: () => 1, onSome: ({ revision }) => revision });
  const currentLifecycle = Option.match(held, { onNone: () => 'DRAFT', onSome: ({ lifecycle }) => lifecycle });
  const readinessPolicy = Option.isSome(held) ? undefined : policy;
  const heldState = heldDraftReady(row, held, variants, policy);
  const readinessIneligible = readinessIneligibleFor(row, readinessPolicy);
  const ready = row.lifecycle === 'ACTIVE' && !readinessIneligible ? readinessPolicy : undefined;
  const updates =
    Option.isNone(heldState) &&
    !readinessIneligible &&
    row.lifecycle !== undefined &&
    row.lifecycle !== currentLifecycle;
  // A product Catalog already holds may refuse the lifecycle change. Its prices and GTIN must then still get their
  // own answer from their owners, so on a held product nothing waits for a plain lifecycle change.
  const lifecycleGates = Option.isNone(held) && updates && row.lifecycle !== 'RETIRED';
  const lifecycleDependency = Option.isSome(heldState)
    ? { effectKey: readinessActivateKey, itemKey }
    : Option.getOrUndefined(productLifecycleDependency(ready, lifecycleGates, itemKey));
  return { currentRevision, heldState, lifecycleDependency, lifecycleGates, readinessIneligible, ready, updates };
};
type LifecyclePlan = ReturnType<typeof lifecyclePlan>;

const effectKeysOf = (effects: readonly { readonly effectKey: string }[]) => effects.map(({ effectKey }) => effectKey);
const inItem = (effects: readonly { readonly effectKey: string }[], itemKey: string) =>
  effects.map(({ effectKey }) => ({ effectKey, itemKey }));

interface ProductWrites {
  readonly evidenceRefs: readonly [string, ...string[]];
  readonly itemKey: string;
  readonly parent: EffectRef;
  readonly row: SymmyProductRow;
}

const newReadinessEffects = (
  { evidenceRefs, itemKey, parent, row }: ProductWrites,
  ready: LifecyclePlan['ready'],
  unit: PlannedUnit | undefined,
  further: {
    /** The creates of the further Variants, which expect the revision the activation moves. */
    readonly creates: readonly EffectRef[];
    /** Their confirmations and Units, which the decision that no Product Type is needed comes after. */
    readonly writes: readonly EffectRef[];
  },
) => {
  const steps = ['AXES', 'CONFIRM', 'NAME', 'ACTIVATE', 'UNIT', 'UNTYPED'] as const;
  return ready === undefined
    ? []
    : steps.map((step, position) => {
        const dependsOn = [
          parent,
          ...steps
            .slice(0, position)
            .map((previous) => ({ effectKey: `readiness-${previous.toLowerCase()}`, itemKey })),
          ...(step === 'UNIT' ? Option.toArray(unit?.created ?? Option.none()) : []),
          ...(step === 'ACTIVATE' ? further.creates : []),
        ];
        // With further Variants the decision names each of them, so it reads them when it runs.
        const readsInventory = step === 'UNTYPED' && further.creates.length > 0;
        return {
          dependsOn: readsInventory ? [...dependsOn, ...further.writes] : dependsOn,
          effectKey: `readiness-${step.toLowerCase()}`,
          intent: {
            _tag: 'CatalogProductDependentEffect',
            parent,
            request: readsInventory
              ? { _tag: 'HeldCatalogReadiness', evidenceRefs, step: 'UNTYPED' }
              : {
                  _tag: 'CatalogReadiness',
                  ...ready,
                  ...present('description', step === 'NAME' ? row.description : undefined),
                  evidenceRefs,
                  name: row.name,
                  ...present('shortDescription', step === 'NAME' ? row.shortDescription : undefined),
                  step,
                  unitRef: unit?.ref ?? ready.unitRef,
                },
          },
          operation: readinessOperations[position],
        };
      });
};

const textEffectsOf = (
  { evidenceRefs, parent }: ProductWrites,
  texts: ReturnType<typeof productTexts>,
  after: readonly string[],
) =>
  Option.toArray(texts).map((statement) => ({
    dependsOn: [parent, ...after],
    effectKey: 'product-texts',
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: {
        _tag: 'SetProductLocalizedFacts',
        payload: { ...statement, evidenceRefs, reason: SYMMY_PRODUCT_REASON },
      },
    },
    operation: productTextsOperation,
  }));

const heldStepEffect = (
  { evidenceRefs, parent }: ProductWrites,
  step: 'AXES' | 'CONFIRM' | 'ACTIVATE' | 'RETIRE' | 'UNTYPED',
  operation: (typeof readinessOperations)[number],
  after: readonly string[],
  variant?: PlannedVariant,
) => ({
  dependsOn: [parent, ...after],
  effectKey: `readiness-${step.toLowerCase()}`,
  intent: {
    _tag: 'CatalogProductDependentEffect',
    parent,
    request: { _tag: 'HeldCatalogReadiness', evidenceRefs, step },
    ...present('variantRef', variant === undefined ? undefined : heldVariantRef(variant)),
  },
  operation,
});

/** The Unit writes of a product Catalog holds, and whether a Unit the row names could not be given to a Variant. */
const unitChanges = (
  input: Pick<ProductWrites, 'row'> & {
    readonly confirmed: ReadonlySet<number>;
    readonly held: Option.Option<HeldProduct>;
    readonly lifecycle: LifecyclePlan;
    readonly policy: Enrollment['catalogReadiness'];
    readonly unitRef: UnitRef | undefined;
    readonly variants: readonly PlannedVariant[];
  },
) => {
  const { confirmed, held, lifecycle, policy, row, unitRef, variants } = input;
  if (unitRef === undefined) {
    return { skipped: false, writes: [] };
  }
  // The readiness of a new Product writes the initial Variant's Unit; each further one gets the same from here.
  if (lifecycle.ready !== undefined) {
    const { divisible } = lifecycle.ready;
    return {
      skipped: false,
      writes: variants.flatMap((variant) => (confirmed.has(variant.position) ? [{ divisible, variant }] : [])),
    };
  }
  if (Option.isNone(held)) {
    return { skipped: row.unit !== undefined, writes: [] };
  }
  return heldUnitWrites({
    activating: lifecycle.heldState.pipe(
      Option.filter((state) => !anyActive(state)),
      Option.flatMap((state) => activatingVariant(state, variants)),
    ),
    confirmed,
    policy,
    ref: unitRef,
    row,
    state: held.value.importState,
    variants,
  });
};

/**
 * The writes that make a held product as the ERP states it, in the order a held draft becomes ready: its axes and
 * combination, its texts, the activation, the Units of its Variants and the untyped decision.
 */
const heldProductEffects = (
  writes: ProductWrites,
  input: {
    /** The confirmations in the items of the Variants, by the Variant's position. */
    readonly confirmations: ReadonlyMap<number, EffectRef>;
    readonly corrections: readonly { readonly effectKey: string }[];
    readonly createdVariants: readonly EffectRef[];
    readonly lifecycle: LifecyclePlan;
    /** Whether the decision must be stated again, and the writes of other items it then waits for. */
    readonly restate: { readonly needed: boolean; readonly variantWrites: readonly EffectRef[] };
    readonly texts: ReturnType<typeof productTexts>;
    readonly unit: PlannedUnit | undefined;
    readonly unitRef: UnitRef | undefined;
    readonly unitWrites: ReturnType<typeof unitChanges>['writes'];
    readonly variants: readonly PlannedVariant[];
  },
) => {
  const { evidenceRefs, itemKey, parent } = writes;
  const { confirmations, corrections, createdVariants, lifecycle, restate, texts, unit, unitRef, unitWrites } = input;
  const { heldState } = lifecycle;
  const corrected = effectKeysOf(corrections);
  // A further Variant is created on the revision the request read, so what moves it waits for the creates.
  const afterCreates = <Step extends { readonly dependsOn: readonly unknown[] }>(effect: Step) => ({
    ...effect,
    dependsOn: [...effect.dependsOn, ...createdVariants],
  });
  const steps = Option.match(heldState, { onNone: () => [], onSome: heldReadinessSteps });
  const confirmed = Option.getOrUndefined(
    heldState.pipe(Option.flatMap((state) => activatingVariant(state, input.variants))),
  );
  const preparation = steps.map((step, position) =>
    afterCreates(
      heldStepEffect(
        writes,
        step,
        step === 'AXES' ? governAxesOperation : confirmCombinationOperation,
        [...corrected, ...steps.slice(0, position).map((previous) => `readiness-${previous.toLowerCase()}`)],
        step === 'CONFIRM' ? confirmed : undefined,
      ),
    ),
  );
  const textEffects = textEffectsOf(writes, texts, effectKeysOf(preparation));
  const activation = Option.toArray(heldState).map(() =>
    afterCreates(
      heldStepEffect(writes, 'ACTIVATE', updateProductOperation, [
        ...corrected,
        ...effectKeysOf([...preparation, ...textEffects]),
      ]),
    ),
  );
  // A further Variant's Unit write belongs to the Variant's own item; the initial one's to the Product's.
  const unitWrite = ({ divisible, variant }: UnitWrite) =>
    Option.fromUndefinedOr(unitRef).pipe(
      Option.map((ref) => ({
        dependsOn: [
          parent,
          ...inItem(corrections, itemKey),
          ...createdVariants,
          ...inItem(activation, itemKey),
          ...(lifecycle.ready === undefined ? [] : [{ effectKey: readinessActivateKey, itemKey }]),
          ...Option.toArray(Option.fromUndefinedOr(confirmations.get(variant.position))),
          ...Option.toArray(unit?.created ?? Option.none()),
        ],
        effectKey: `unit-${variant.position}`,
        intent: {
          _tag: 'CatalogProductDependentEffect',
          parent,
          request: { _tag: 'SetVariantUnit', divisible, evidenceRefs, unitRef: ref },
          ...present(
            'variantParent',
            createdVariants.find((created) => created.itemKey === `${itemKey}-variant-${variant.position}`),
          ),
          ...present('variantRef', heldVariantRef(variant)),
        },
        operation: unitOperation,
      })),
    );
  const unitEffects = unitWrites.flatMap((write) =>
    Option.toArray(write.variant.initial ? unitWrite(write) : Option.none()),
  );
  const furtherUnits = unitWrites.flatMap((write) =>
    Option.toArray(write.variant.initial ? Option.none() : unitWrite(write)).map((effect) => ({
      effect,
      position: write.variant.position,
    })),
  );
  const decides = Option.exists(heldState, needsUntypedDecision) || restate.needed;
  const untyped = (decides ? [[...corrected, ...effectKeysOf([...activation, ...unitEffects])]] : []).map((after) => {
    const effect = heldStepEffect(writes, 'UNTYPED', untypedOperation, after);
    return { ...effect, dependsOn: [...effect.dependsOn, ...createdVariants, ...restate.variantWrites] };
  });
  const effects = [...preparation, ...textEffects, ...activation, ...unitEffects, ...untyped];
  return {
    effects,
    furtherUnits,
    /** What the prices of a held draft wait for: its last readiness write. */
    readinessTail: Option.isSome(heldState) ? [...activation, ...unitEffects, ...untyped].at(-1) : undefined,
  };
};

const updateEffectsOf = (
  { evidenceRefs, itemKey, parent, row }: ProductWrites,
  input: {
    readonly categories: readonly { readonly effectKey: string }[];
    readonly corrections: readonly { readonly effectKey: string }[];
    readonly createdVariants: readonly EffectRef[];
    readonly lifecycle: LifecyclePlan;
    readonly rootKey: string;
  },
) => {
  const { categories, corrections, createdVariants, lifecycle, rootKey } = input;
  if (lifecycle.updates && row.lifecycle === 'RETIRED') {
    // Catalog's Product update retires nothing. The retirement reads the revision when it runs, after the creates it
    // would otherwise refuse.
    return [
      {
        ...heldStepEffect(
          { evidenceRefs, itemKey, parent, row },
          'RETIRE',
          retireProductOperation,
          effectKeysOf([...corrections, ...categories]),
        ),
        dependsOn: [parent, ...createdVariants, ...effectKeysOf([...corrections, ...categories])],
        effectKey: productRetireKey,
      },
    ];
  }
  return lifecycle.updates && lifecycle.ready === undefined
    ? [
        {
          dependsOn: [rootKey, ...createdVariants, ...effectKeysOf(corrections)],
          effectKey: productUpdateKey,
          intent: {
            _tag: 'CatalogProductDependentEffect',
            parent,
            request: {
              _tag: 'UpdateProduct',
              payload: {
                expectedRevision: lifecycle.currentRevision + corrections.length,
                reason: SYMMY_PRODUCT_REASON,
                targetLifecycle: row.lifecycle,
              },
            },
          },
          operation: updateProductOperation,
        },
      ]
    : [];
};

const supplementaryEffectsOf = (
  { evidenceRefs, parent }: ProductWrites,
  { statement }: ReturnType<typeof supplementaryStatement>,
) =>
  Option.toArray(statement).map((facts) => ({
    dependsOn: [parent],
    effectKey: 'product-supplementary',
    intent: {
      _tag: 'CatalogProductDependentEffect',
      parent,
      request: {
        _tag: 'SetProductSupplementaryFacts',
        payload: { ...facts, evidenceRefs, reason: SYMMY_PRODUCT_REASON },
      },
    },
    operation: supplementaryFactsOperation,
  }));

/** The stock item of one Variant: the initial one's is the Product item's write, a further one's its own item's. */
const provisionEffectsOf = (
  parent: EffectRef,
  source: Enrollment['inventorySource'],
  variant: PlannedVariant,
  created: readonly EffectRef[],
  confirmed: Option.Option<EffectRef>,
) =>
  source === undefined
    ? []
    : [
        {
          dependsOn: [parent, ...created, ...Option.toArray(confirmed)],
          effectKey: `inventory-provision-${variant.position}`,
          intent: {
            _tag: 'CatalogProductDependentEffect',
            parent,
            request: { _tag: 'ProvisionSourceStockItem', itemKey: variant.row.identifier.value, source },
            ...present('variantParent', created[0]),
            ...present('variantRef', heldVariantRef(variant)),
          },
          operation: provisionStockItemOperation,
        },
      ];

/** Whether the ERP sends a retired record again as a live one; a record it states as retired or unfinished stays. */
const revives = (
  held: HeldProduct['lifecycle'] | HeldProduct['variants'][number]['lifecycle'],
  wanted: string | undefined,
) => held === 'RETIRED' && (wanted === undefined || wanted === 'ACTIVE');

/**
 * What Catalog holds once the retired Product and Variants the ERP sends again are reactivated, which is what every
 * later write of the job compares with and fences on, and the revisions the reactivations themselves are fenced on.
 */
const reactivation = (row: SymmyProductRow, held: Option.Option<HeldProduct>, planned: readonly PlannedVariant[]) => {
  const none = {
    held,
    product: Option.none<HeldProduct>(),
    variantRevisions: new Map<string, number>(),
    variants: planned,
  };
  return Option.match(held, {
    onNone: () => none,
    onSome: (current) => {
      const state = current.importState;
      const revivesProduct = revives(current.lifecycle, row.lifecycle);
      // Catalog reactivates no Variant of a Product that stays retired.
      if (state === undefined || (current.lifecycle === 'RETIRED' && !revivesProduct)) {
        return none;
      }
      const sent = new Set(
        planned.flatMap(({ held: record, ref, row: { lifecycle: wanted } }) =>
          Option.isSome(record) && revives(record.value.lifecycle, wanted) ? [ref.resourceId] : [],
        ),
      );
      const variantRevisions = new Map(
        state.variants.flatMap(({ revision, variantRef }): [string, number][] =>
          sent.has(variantRef.resourceId) ? [[variantRef.resourceId, revision]] : [],
        ),
      );
      const bump = revivesProduct ? 1 : 0;
      const active = <Held extends { readonly lifecycle: HeldProduct['variants'][number]['lifecycle'] }>(
        variantId: string,
        variant: Held,
      ) => (variantRevisions.has(variantId) ? { ...variant, lifecycle: 'ACTIVE' as const } : variant);
      return {
        held: Option.some({
          ...current,
          importState: {
            ...state,
            lifecycle: revivesProduct ? ('ACTIVE' as const) : state.lifecycle,
            revision: state.revision + bump,
            variants: state.variants.map((variant) =>
              variantRevisions.has(variant.variantRef.resourceId)
                ? { ...variant, lifecycle: 'ACTIVE' as const, revision: variant.revision + 1 }
                : variant,
            ),
          },
          lifecycle: revivesProduct ? ('ACTIVE' as const) : current.lifecycle,
          revision: current.revision + bump,
          variants: current.variants.map((variant) => active(variant.variantId, variant)),
        }),
        product: revivesProduct ? Option.some(current) : Option.none<HeldProduct>(),
        variantRevisions,
        variants: planned.map((variant) => ({
          ...variant,
          held: variant.held.pipe(Option.map((record) => active(variant.ref.resourceId, record))),
        })),
      };
    },
  });
};

const reactivateProductEffects = (
  product: Option.Option<HeldProduct>,
  parent: EffectRef,
  untypedEvidenceRefs: readonly [string, ...string[]] | undefined,
) =>
  Option.toArray(product).map(({ productRef, revision }) => ({
    dependsOn: [parent],
    effectKey: productReactivateKey,
    intent: {
      _tag: 'CatalogReactivateProduct',
      payload: {
        expectedRevision: revision,
        productRef,
        reason: SYMMY_PRODUCT_REASON,
        ...present('untypedEvidenceRefs', untypedEvidenceRefs),
      },
    },
    operation: reactivateProductOperation,
    originalTarget: productRef,
  }));

interface GatedItem {
  readonly effects: readonly { readonly dependsOn?: readonly unknown[]; readonly effectKey: string }[];
  readonly itemKey: string;
}

/** Everything a job writes on a retired Product waits for its reactivation; only the source binding comes before. */
const afterReactivation = <Item extends GatedItem>(items: readonly Item[], itemKey: string, rootKey: string) =>
  items.map((item) => ({
    ...item,
    effects: item.effects.map((effect) =>
      effect.effectKey === rootKey || effect.effectKey === productReactivateKey
        ? effect
        : { ...effect, dependsOn: [...(effect.dependsOn ?? []), { effectKey: productReactivateKey, itemKey }] },
    ),
  }));

/** Every part of a product the plan does not write, each group named once. */
const unsupportedKinds = (input: {
  /** The positions of the Variants this job makes ACTIVE. */
  readonly activated: ReadonlySet<number>;
  readonly categories: ReturnType<typeof categoryChanges>;
  readonly policy: Enrollment['catalogReadiness'];
  readonly row: SymmyProductRow;
  readonly supplementary: ReturnType<typeof supplementaryStatement>;
  /** Whether a sold card stays unconfirmed. */
  readonly unconfirmed: boolean;
  readonly unfetched: boolean;
  readonly unitSkipped: boolean;
  readonly unlisted: boolean;
  readonly unpriced: boolean;
  readonly variants: readonly PlannedVariant[];
}) => {
  const { activated, categories, policy, row, supplementary, unconfirmed, unfetched, unitSkipped } = input;
  const { unlisted, unpriced, variants } = input;
  // Only a lifecycle the job writes, or one Catalog already has, needs no report.
  const lifecycleUnwritten = variants.some(({ held: record, position, row: { lifecycle: wanted } }) => {
    const held = Option.match(record, { onNone: () => 'WORK_IN_PROGRESS', onSome: (value) => value.lifecycle });
    const written = (wanted === 'ACTIVE' && activated.has(position)) || (wanted === 'RETIRED' && Option.isSome(record));
    return wanted !== undefined && wanted !== held && !written;
  });
  const flags = [
    [
      'VariantUpdateHint',
      lifecycleUnwritten ||
        unitSkipped ||
        unconfirmed ||
        variants.some((variant) => variant.row.gtin !== undefined && staysRetired(variant)),
    ],
    ['CategoryHint', categories.unsupported],
    ['MediaHint', unfetched],
    ['AssortmentHint', unlisted],
    ['TaxHint', supplementary.unknownRate],
    ['DescriptiveHint', row.shortDescription !== undefined && policy === undefined],
  ] as const;
  return [
    ...new Set([...row.unsupported, ...flags.flatMap(([kind, applies]) => (applies ? [kind] : []))]),
    ...(unpriced ? ['PriceHint' as const] : []),
  ];
};

/** Who a row is: its source records, what Catalog holds for them and the Variants it lists. */
const identifyProduct = Effect.fn('SymmyProductPlan.identity')(function* identify<Failure>(
  facts: ProductFacts<Failure>,
) {
  const { digest, enrollment, idempotencyKey, index, row, tenantId } = facts;
  const [productOccurrence, productRecord] = yield* Effect.all(
    [
      requestDigest(facts, 'product-occurrence', idempotencyKey, index),
      symmyNamedSourceRecordId('product', row.identifier, digest),
    ],
    { concurrency: 2 },
  );
  const found = Option.fromUndefinedOr(enrollment.catalogProducts.find(({ recordId }) => recordId === productRecord));
  // The evidence names the source record, not the request: a product sent again under a new key is then the same
  // business intent, which the owner answers as a semantic replay instead of a conflict.
  const evidence = yield* digest(`evidence\u0000${tenantId}\u0000${productRecord}`);
  const evidenceRefs = [`symmy-product:${evidence}`] as const;
  const sent = yield* Effect.forEach(
    [...row.variants.entries()],
    ([position, variant]) => plannedVariant(facts, position, variant, productRecord, found),
    { concurrency: 1 },
  );
  const revival = reactivation(row, found, sent);
  const { held, variants } = revival;
  // Binding names the record of the initial Variant, which this request need not list.
  const initialRecord = Option.match(held, {
    onNone: () => variants[0]?.record,
    onSome: ({ initialVariantId, variants: records }) =>
      records.find(({ variantId }) => variantId === initialVariantId)?.recordId,
  });
  const [first] = variants;
  return initialRecord === undefined || first === undefined
    ? Option.none()
    : Option.some({
        evidenceRefs,
        facts,
        first,
        found,
        initialRecord,
        productOccurrence,
        productRecord,
        revival,
      });
});
type ProductIdentity<Failure> = Option.Option.Value<Effect.Success<ReturnType<typeof identifyProduct<Failure>>>>;

/**
 * The held Variants a row does not list that this job writes: the ones it retires, then the ones retired already that
 * still hold a code.
 */
const unlistedVariants = (
  held: Option.Option<HeldProduct>,
  planned: readonly PlannedVariant[],
  releasing: ReadonlySet<string>,
): readonly UnlistedVariant[] => {
  const omitted = omittedVariants(held, planned);
  const retiring = new Set(omitted.map(({ variantRef }) => variantRef.resourceId));
  const listed = new Set(planned.map(({ ref }) => ref.resourceId));
  const released = Option.match(held, {
    onNone: () => [],
    onSome: ({ importState, variants }) =>
      variants.flatMap(({ recordId, variantId }) => {
        const state = importState?.variants.find(({ variantRef }) => variantRef.resourceId === variantId);
        return state === undefined || !releasing.has(variantId) || listed.has(variantId) || retiring.has(variantId)
          ? []
          : [{ recordId, revision: null, variantRef: state.variantRef }];
      }),
  });
  return [...omitted, ...released];
};

/** The releases one plan item writes: the codes its Variant drops, those another row states first. */
const releasesOn = (
  held: { readonly own: readonly GtinAssignment[]; readonly stated: ReadonlySet<string> },
  item: { readonly itemKey: string; readonly variantId: string },
  drops: (code: string) => boolean,
): readonly (readonly [string, GtinRelease])[] =>
  held.own
    .filter(({ code, variantRef }) => variantRef.resourceId === item.variantId && drops(code))
    .toSorted((left, right) => Number(held.stated.has(right.code)) - Number(held.stated.has(left.code)))
    .slice(0, retiredGtinsPerImport)
    .map((assignment, position) => [
      item.itemKey,
      { assignment, effect: { effectKey: `variant-gtin-retire-${position}`, itemKey: item.itemKey } },
    ]);

/**
 * The codes this request takes away from the Variants of one held Product: only codes this source confirmed, which
 * its evidence names. A retired Variant, listed or not, releases all of them; another one releases what its row no
 * longer states. The codes another row states come first, and the next import of the Product releases what is over the
 * cap of one.
 */
const productReleases = Effect.fn('SymmyProductPlan.releases')(function* releases<Failure>(
  identity: ProductIdentity<Failure>,
  stated: ReadonlySet<string>,
) {
  const { evidenceRefs, facts, revival } = identity;
  const { held, variants } = revival;
  const own = held.pipe(
    Option.flatMap(({ gtins }) => Option.fromUndefinedOr(gtins)),
    Option.getOrElse((): readonly GtinAssignment[] => []),
    (gtins) =>
      gtins.filter(
        ({ attributionEvidenceRef, state }) => state === 'CONFIRMED' && attributionEvidenceRef === evidenceRefs[0],
      ),
  );
  const listed = yield* Effect.forEach(
    variants,
    (variant) =>
      sentCode(variant.row).pipe(
        Effect.map((sent) =>
          releasesOn(
            { own, stated },
            { itemKey: `product-${facts.index}-variant-${variant.position}`, variantId: variant.ref.resourceId },
            (code) => staysRetired(variant) || !Option.contains(sent, code),
          ),
        ),
      ),
    { concurrency: 1 },
  );
  // Every held Variant the row does not list is retired by this job or retired already.
  const unlisted = unlistedVariants(held, variants, new Set(own.map(({ variantRef }) => variantRef.resourceId)));
  return [
    ...listed.flat(),
    ...unlisted.flatMap(({ variantRef }, position) =>
      releasesOn(
        { own, stated },
        { itemKey: `product-${facts.index}-retired-variant-${position}`, variantId: variantRef.resourceId },
        () => true,
      ),
    ),
  ];
});

/** The releases of every row together: a code one row states may be released by another. */
const requestReleases = Effect.fn('SymmyProductPlan.requestReleases')(function* releases<Failure>(
  identities: readonly ProductIdentity<Failure>[],
  rows: SymmyProductRows,
) {
  const sent = yield* Effect.forEach(
    rows.flatMap(({ variants }) => variants),
    sentCode,
    { concurrency: 1 },
  );
  const stated = new Set(sent.flatMap(Option.toArray));
  const planned = yield* Effect.forEach(identities, (identity) => productReleases(identity, stated), {
    concurrency: 1,
  });
  const all = planned.flat();
  return {
    byCode: new Map(all.map(([, release]) => [release.assignment.code, release])),
    byItem: new Map(
      [...Map.groupBy(all, ([itemKey]) => itemKey)].map(([itemKey, entries]) => [
        itemKey,
        entries.map(([, release]) => release),
      ]),
    ),
  } satisfies GtinReleases;
});

/** One product: its item, the items of its variants and prices, and the unsupported groups it names. */
const buildProduct = Effect.fn('SymmyProductPlan.product')(function* buildProduct<Failure>(
  identity: ProductIdentity<Failure>,
  gtins: { readonly codes: readonly GtinAssignment[]; readonly releases: GtinReleases },
) {
  const { evidenceRefs, facts, first, found, initialRecord, productOccurrence, productRecord, revival } = identity;
  const { enrollment, groups, index, row } = facts;
  const { prices, source } = enrollment;
  const productItemKey = `product-${index}`;
  const rootKey = Option.isSome(found) ? productBindKey : productCreateKey;
  const parent = { effectKey: rootKey, itemKey: productItemKey };
  const { held, variants } = revival;
  const root = rootEffect(facts, {
    evidenceRef: evidenceRefs[0],
    held,
    initialRecord,
    productRecord,
    variantRef: first.ref,
  });
  const categories = categoryChanges(row, held, enrollment);
  const categoryEffects = categoryEffectsOf(categories, parent);
  const lifecycle = lifecyclePlan(row, held, variants, enrollment.catalogReadiness, productItemKey);
  const { currentRevision, lifecycleDependency, lifecycleGates, readinessIneligible, ready } = lifecycle;
  // Every create of a further Variant expects the current revision, so the writes that move it come after them.
  const createdVariants = variants.flatMap(({ created, position }) =>
    created ? [{ effectKey: variantCreateKey, itemKey: `product-${index}-variant-${position}` }] : [],
  );
  const corrections = correctionEffects(row, held, { dependsOn: [parent, ...createdVariants], evidenceRefs });
  const unit = row.unit === undefined ? undefined : enrollment.units.get(row.unit);
  const unitRef = unit?.ref ?? enrollment.catalogReadiness?.unitRef;
  const writes = { evidenceRefs, itemKey: productItemKey, parent, row };
  const further = furtherConfirmations({ held, lifecycle, policy: enrollment.catalogReadiness, row, variants });
  const variantItemKey = (position: number) => `product-${index}-variant-${position}`;
  const confirmations = new Map<number, EffectRef>(
    [...further.positions].map((position) => [
      position,
      { effectKey: variantConfirmKey, itemKey: variantItemKey(position) },
    ]),
  );
  // A further Variant is confirmed on the axes the Product item governs, when this job does that.
  const governsAxes =
    ready !== undefined || Option.exists(lifecycle.heldState, ({ axisRevision }) => axisRevision === 0);
  const confirmAfter = governsAxes ? [{ effectKey: 'readiness-axes', itemKey: productItemKey }] : [];
  const units = unitChanges({
    confirmed: further.positions,
    held,
    lifecycle,
    policy: enrollment.catalogReadiness,
    row,
    unitRef,
    variants,
  });
  const unlisted = unlistedVariants(
    held,
    variants,
    new Set(
      [...gtins.releases.byItem.values()].flatMap((releases) =>
        releases.map(({ assignment }) => assignment.variantRef.resourceId),
      ),
    ),
  );
  const retiring = variants.filter((variant) =>
    Option.isSome(
      retiredRevision(
        variant,
        held
          .pipe(Option.getOrUndefined)
          ?.importState?.variants.find(({ variantRef }) => variantRef.resourceId === variant.ref.resourceId),
      ),
    ),
  );
  const variantWrites = [
    ...variants.flatMap(({ position, ref }) =>
      revival.variantRevisions.has(ref.resourceId)
        ? [{ effectKey: variantReactivateKey, itemKey: variantItemKey(position) }]
        : [],
    ),
    ...confirmations.values(),
    ...retiring.map(({ position }) => ({ effectKey: variantRetireKey, itemKey: variantItemKey(position) })),
    ...unlisted.flatMap(({ revision }, position) =>
      revision === null
        ? []
        : [{ effectKey: variantRetireKey, itemKey: `product-${index}-retired-variant-${position}` }],
    ),
  ];
  const heldWrites = heldProductEffects(writes, {
    confirmations,
    corrections,
    createdVariants,
    lifecycle,
    restate: {
      needed: staleUntypedDecision(held, corrections.length + createdVariants.length + variantWrites.length, {
        policy: enrollment.catalogReadiness,
        row,
      }),
      variantWrites,
    },
    texts: ready === undefined ? productTexts(row, held, enrollment.catalogReadiness?.locale) : Option.none(),
    unit,
    unitRef,
    unitWrites: units.writes,
    variants,
  });
  const heldProductRef = held.pipe(Option.map(({ productRef }) => productRef));
  const variantPlans = yield* Effect.forEach(
    variants,
    (variant) => {
      const created = createdVariants.filter(({ itemKey }) => itemKey === variantItemKey(variant.position));
      const confirmed = Option.fromUndefinedOr(confirmations.get(variant.position));
      return buildVariantItem({
        ...facts,
        confirmAfter: confirmed.pipe(Option.map(() => confirmAfter)),
        enrollment,
        evidenceRefs,
        expectedProductRevision: currentRevision,
        further: variant.initial
          ? []
          : [
              ...heldWrites.furtherUnits.flatMap(({ effect, position }) =>
                position === variant.position ? [effect] : [],
              ),
              ...provisionEffectsOf(parent, enrollment.inventorySource, variant, created, confirmed),
            ],
        gtins,
        held,
        lifecycleDependency,
        parent,
        productRecord,
        productRef: heldProductRef,
        reactivatedFrom: Option.fromUndefinedOr(revival.variantRevisions.get(variant.ref.resourceId)),
        variant,
      }).pipe(Effect.map((plan) => ({ ...plan, variant })));
    },
    { concurrency: 1 },
  );
  const media = symmyProductMediaPlan({
    held: Option.isSome(held),
    images: row.images,
    legalEntityId: enrollment.legalEntityId,
    parent,
    sources: enrollment.imageSources,
  });
  const visibility = symmyProductVisibilityPlan({
    eshops: enrollment.eshops,
    legalEntityId: enrollment.legalEntityId,
    parent,
    sourceRef: `${source.issuerId}/${source.sourceNamespace}`,
    visibleIn: row.visibleIn,
  });
  const supplementary = supplementaryStatement(
    row,
    held.pipe(Option.getOrUndefined)?.importState?.supplementaryFacts,
    enrollment.taxCategories,
  );
  const priceDependencies = (created: (typeof variantPlans)[number]['created']) => [
    parent,
    ...inItem(heldWrites.readinessTail === undefined ? [] : [heldWrites.readinessTail], productItemKey),
    ...inItem(categoryEffects, productItemKey),
    ...created,
    ...(ready === undefined && lifecycleGates ? [{ effectKey: productUpdateKey, itemKey: productItemKey }] : []),
    ...(ready === undefined ? [] : [{ effectKey: readinessUntypedKey, itemKey: productItemKey }]),
  ];
  const priceItems = (readinessIneligible ? Option.none<PriceContext>() : prices).pipe(
    Option.match({
      onNone: () => Effect.succeed([]),
      onSome: (context) =>
        Effect.forEach(
          variantPlans.flatMap(({ confirmed, created, reactivated, variant }) =>
            variant.row.prices.map((price, pricePosition) => ({
              confirmed,
              created,
              price,
              pricePosition,
              reactivated,
              variant,
            })),
          ),
          ({ confirmed, created, price, pricePosition, reactivated, variant }) =>
            resolvePrice(price, context, groups).pipe(
              Option.match({
                onNone: () => Effect.succeed(Option.none()),
                onSome: (resolved) =>
                  writtenPrice({
                    ...facts,
                    context,
                    dependsOn: [...priceDependencies(created), ...reactivated, ...confirmed],
                    parent,
                    position: [variant.position, pricePosition],
                    productRef: heldProductRef,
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
  const activating = lifecycle.heldState.pipe(Option.flatMap((state) => activatingVariant(state, variants)));
  const unsupported = unsupportedKinds({
    activated: new Set([
      ...further.positions,
      ...(ready === undefined ? [] : [first.position]),
      ...Option.toArray(activating).map(({ position }) => position),
    ]),
    categories,
    policy: enrollment.catalogReadiness,
    row,
    supplementary,
    unconfirmed: further.left,
    unfetched: media.unsupported,
    unitSkipped: units.skipped,
    unlisted: visibility.unsupported,
    unpriced: written < row.variants.reduce((total, { prices: variantPrices }) => total + variantPrices.length, 0),
    variants,
  });
  const productItem = {
    effects: [
      root,
      ...reactivateProductEffects(
        revival.product,
        parent,
        enrollment.catalogReadiness === undefined ? undefined : evidenceRefs,
      ),
      ...corrections,
      ...updateEffectsOf(writes, { categories: categoryEffects, corrections, createdVariants, lifecycle, rootKey }),
      ...categoryEffects,
      ...media.effects,
      ...visibility.effects,
      ...newReadinessEffects(writes, ready, unit, {
        creates: createdVariants,
        writes: [
          ...confirmations.values(),
          ...units.writes.flatMap(({ variant }) =>
            variant.initial
              ? []
              : [{ effectKey: `unit-${variant.position}`, itemKey: variantItemKey(variant.position) }],
          ),
        ],
      }),
      ...heldWrites.effects,
      ...supplementaryEffectsOf(writes, supplementary),
      ...variantPlans.flatMap(({ created, variant }) =>
        variant.initial
          ? provisionEffectsOf(
              parent,
              enrollment.inventorySource,
              variant,
              created,
              Option.fromUndefinedOr(confirmations.get(variant.position)),
            )
          : [],
      ),
    ],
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
  const retirements = yield* unlistedVariantItems(facts, {
    evidenceRefs,
    parent,
    productRef: Option.getOrUndefined(heldProductRef),
    releases: gtins.releases,
    unlisted,
  });
  const items = [
    productItem,
    ...retirements,
    ...variantPlans.flatMap(({ item }) => (Option.isSome(item) ? [item.value] : [])),
    ...planned.flatMap((item) => (Option.isSome(item) ? [item.value] : [])),
  ];
  return Option.isSome(revival.product) ? afterReactivation(items, productItemKey, rootKey) : items;
});

/**
 * The Units the rows name: the ones Catalog holds, and for every other code one create effect of the job, placed in
 * the item of the first product that names it. A new Unit's id is a fact of the tenant and the code, so a later job
 * that still finds it unknown states the same Unit. None when the route cannot read Units and a row names one.
 */
const plannedUnits = Effect.fn('SymmyProductPlan.units')(function* units<Failure>(
  input: SymmyProductPlanInput<Failure>,
) {
  const { catalog, digest, rows, template, tenantId } = input;
  const named = new Map<string, number>();
  for (const [index, { unit: code }] of rows.entries()) {
    if (code !== undefined && !named.has(code)) {
      named.set(code, index);
    }
  }
  const held = new Map((catalog?.units ?? []).map((candidate) => [candidate.code, candidate.unitRef]));
  if (named.size > 0 && catalog?.units === undefined) {
    return Option.none();
  }
  const planned = yield* Effect.forEach(
    [...named.entries()].map(([code, index], position) => ({ code, index, position })),
    Effect.fn('SymmyProductPlan.unit')(function* plannedUnit({ code, index, position }) {
      const known = held.get(code);
      if (known !== undefined) {
        return { code, creation: Option.none(), unit: { created: Option.none<EffectRef>(), ref: known } };
      }
      const hash = yield* digest(lengthPrefixed(['symmy-unit:v1', tenantId, code]));
      const ref = {
        moduleId: catalogModule,
        resourceId: uuidFromDigest(hash),
        resourceType: 'commerce.catalog.product-unit',
        tenantId,
      } as const;
      const created = { effectKey: `unit-create-${position}`, itemKey: `product-${index}` };
      const effect = {
        dependsOn: [],
        effectKey: created.effectKey,
        intent: {
          _tag: 'CatalogCreateProductUnit',
          payload: {
            code,
            evidenceRefs: [`symmy-unit:${hash}`],
            label: code,
            reason: SYMMY_PRODUCT_REASON,
            rule: { rounding: 'HALF_UP', step: template.catalogReadiness?.divisible === true ? '0.001' : '1' },
            unitRef: ref,
          },
        },
        operation: createProductUnitOperation,
        originalTarget: ref,
      };
      return {
        code,
        creation: Option.some({ effect, itemKey: created.itemKey }),
        unit: { created: Option.some(created), ref },
      };
    }),
    { concurrency: 1 },
  );
  const creations = Map.groupBy(
    planned.flatMap(({ creation }) => Option.toArray(creation)),
    ({ itemKey }) => itemKey,
  );
  return Option.some({
    creations,
    units: new Map<string, PlannedUnit>(planned.map(({ code, unit }) => [code, unit])),
  });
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

/** Whether the route's Inventory policy, when it has one, can provision the stock items of its products. */
const inventoryServes = (template: SymmyFixtureExecutionPlan, tenantId: string) =>
  template.inventorySource === undefined ||
  (template.inventorySource.policyRef.tenantId === tenantId &&
    template.inventoryBackendId === template.inventorySource.issuer.backendId &&
    Option.isSome(enrolledItem(template, 'PRODUCT', provisionStockItemOperation)));

/** Whether the route's readiness policy, when it has one, can take the ACTIVE rows to readiness. */
const readinessServes = (template: SymmyFixtureExecutionPlan, rows: SymmyProductRows, tenantId: string) =>
  template.catalogReadiness === undefined ||
  (template.catalogReadiness.unitRef.tenantId === tenantId &&
    (!rows.some(({ lifecycle }) => lifecycle === 'ACTIVE') ||
      readinessOperations.every((operation) => Option.isSome(enrolledItem(template, 'PRODUCT', operation)))));

/**
 * The ERP sells every card it sends, so a product row that states no lifecycle is ACTIVE wherever the route can make
 * it so. A route without a readiness cannot activate a Product and leaves its lifecycle alone.
 */
const offeredRows = (rows: SymmyProductRows, template: SymmyFixtureExecutionPlan): SymmyProductRows => {
  const offered = (row: SymmyProductRow): SymmyProductRow =>
    row.lifecycle === undefined && template.catalogReadiness !== undefined ? { ...row, lifecycle: 'ACTIVE' } : row;
  const [first, ...further] = rows;
  return [offered(first), ...further.map(offered)];
};

/** Who holds each code Catalog was asked about, and what this request releases. */
const requestGtins = Effect.fn('SymmyProductPlan.requestGtins')(function* gtins<Failure>(
  catalog: SymmyProductCatalogFacts | undefined,
  identities: readonly ProductIdentity<Failure>[],
  rows: SymmyProductRows,
) {
  return {
    codes: [...(catalog?.gtinCodes ?? []), ...(catalog?.products.flatMap((product) => product.gtins ?? []) ?? [])],
    releases: yield* requestReleases(identities, rows),
  };
});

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
  const { catalog, digest, idempotencyKey, legalEntityId, priceGroups, receivedAt, route, template, tenantId } = input;
  const rows = offeredRows(input.rows, template);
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
  if (
    Option.isNone(source) ||
    (priced && Option.isNone(prices)) ||
    !inventoryServes(template, tenantId) ||
    !readinessServes(template, rows, tenantId)
  ) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  if (catalog?.products.some(({ importState }) => importState === undefined) === true) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const units = yield* plannedUnits({ ...input, rows });
  if (Option.isNone(units)) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const enrollment = {
    catalogCategories: routeCategories(template),
    catalogProducts: catalog?.products ?? [],
    catalogReadiness: template.catalogReadiness,
    categories: catalog?.categories,
    eshops: template.catalogEshops ?? [],
    imageSources: template.catalogImageSources ?? [],
    inventorySource: template.inventorySource,
    legalEntityId,
    mappingRevision: template.sourceMappingVersion ?? route.mappingVersion,
    prices,
    revisions: priceContextOf(template, legalEntityId, reviseOperation),
    routeScope,
    source: source.value,
    taxCategories: template.catalogTaxCategories,
    units: units.value.units,
  };
  const identified = yield* Effect.forEach(
    rows,
    (row, index) =>
      identifyProduct({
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
  const identities = Option.all(identified);
  if (Option.isNone(identities)) {
    return Option.none<SymmyFixtureExecutionPlan>();
  }
  const gtins = yield* requestGtins(catalog, identities.value, rows);
  const planned = yield* Effect.forEach(identities.value, (identity) => buildProduct(identity, gtins), {
    concurrency: 1,
  });
  const items = planned.flat().map((item) => {
    const creations = units.value.creations.get(item.itemKey);
    return creations === undefined
      ? item
      : { ...item, effects: [...item.effects, ...creations.map(({ effect }) => effect)] };
  });
  if (
    items.length > SYMMY_BATCH_MAX_PLAN_ITEMS ||
    items.some(({ effects }) => effects.length > SYMMY_PRODUCT_MAX_EFFECTS)
  ) {
    return yield* new SymmyProductPlanLimitError({ reason: SYMMY_PRODUCT_PLAN_LIMIT_REASON });
  }
  // A route that does not enroll a write the rows need yields no plan, so nothing is silently left undone.
  return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items }).pipe(
    Option.filter((plan) =>
      plan.items.every(({ effects, source: itemSource }) =>
        effects.every(
          ({ operation }) =>
            !operationsEnrolledOnDemand.has(operation.entrypointKey) ||
            Option.isSome(
              enrolledItem(template, symmyEnrollmentEntityKind(itemSource.entityKind, operation), operation),
            ),
        ),
      ),
    ),
  );
});
