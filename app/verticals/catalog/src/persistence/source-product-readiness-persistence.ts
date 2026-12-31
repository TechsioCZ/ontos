import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { trustedNow } from '@app/core-runtime';
import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema, Struct } from 'effect';
import { encode as encodeHex } from 'effect/encoding/Hex';

import type { ConfirmVariantCombinationPayload } from '../../shared/actions/confirm-variant-combination.ts';
import { ConfirmVariantCombinationResultSchema } from '../../shared/actions/confirm-variant-combination.ts';
import type { DecideProductTypeUnnecessaryPayload } from '../../shared/actions/decide-product-type-unnecessary.ts';
import { DecideProductTypeUnnecessaryResultSchema } from '../../shared/actions/decide-product-type-unnecessary.ts';
import type { GovernVariantAxesPayload } from '../../shared/actions/govern-variant-axes.ts';
import { GovernVariantAxesResultSchema } from '../../shared/actions/govern-variant-axes.ts';
import {
  LocalizedFactsChangeResultSchema,
  SetProductLocalizedFactsPayloadSchema,
} from '../../shared/actions/localized-facts.ts';
import type { SetProductLocalizedFactsPayload } from '../../shared/actions/localized-facts.ts';
import type { SetProductUnitTargetDivisibilityPayload } from '../../shared/actions/set-product-unit-target-divisibility.ts';
import { SetProductUnitTargetDivisibilityResultSchema } from '../../shared/actions/set-product-unit-target-divisibility.ts';
import type { UpdateProductPayload } from '../../shared/actions/update-product.ts';
import { UpdateProductResultSchema } from '../../shared/actions/update-product.ts';
import { stableCombinationKeyContent } from '../../shared/domain/variant-axes.ts';
import {
  attributeValueSets,
  catalogSourceCorrelations,
  productLifecycleEvents,
  productLocalizedFactRevisions,
  productLocalizedFacts,
  productRevisions,
  productTypeAssignments,
  productTypeUntypedDecisions,
  productUnitRuleRevisions,
  productUnits,
  productVariantAxes,
  productVariantAxisEvents,
  productVariantRevisions,
  productVariants,
  products,
  variantUnitDivisibility,
  variantUnitDivisibilityRevisions,
} from '../database/schema.ts';
import { upsertProductStaffIndexEntry } from '../search/product.staff-index.ts';
import { productStaffIndexEntry } from '../services/catalog-staff-index.service.ts';
import { toVariant } from './catalog-persistence.ts';
import { catalogProductCreateFingerprint } from './catalog-source-product-intent.ts';
import { productStaffRowOf } from './catalog-staff-rows.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';
import { axisFreeCombinationKey } from './variant-current-basis.ts';

const PRODUCT_TYPE = 'commerce.catalog.product';
const VARIANT_TYPE = 'commerce.catalog.variant';
type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** The whole readiness of one draft a source created, as the source states it: what its six steps state between them. */
export interface SourceProductReadinessCommand {
  readonly divisible: boolean;
  readonly evidenceRefs: ConfirmVariantCombinationPayload['evidenceRefs'];
  /** The revisions the creation answered. */
  readonly expectedProductRevision: DecideProductTypeUnnecessaryPayload['expectedProductRevision'];
  readonly expectedVariantRevision: number;
  readonly locale: SetProductLocalizedFactsPayload['locale'];
  readonly name: NonNullable<SetProductLocalizedFactsPayload['facts']['name']>;
  readonly productRef: GovernVariantAxesPayload['productRef'];
  readonly reason: GovernVariantAxesPayload['reason'];
  readonly sourceProduct: NonNullable<GovernVariantAxesPayload['sourceProduct']>;
  readonly unitRef: SetProductUnitTargetDivisibilityPayload['target']['unit'];
  readonly variantRef: ConfirmVariantCombinationPayload['variantRef'];
}
export interface SourceProductReadinessItem {
  /** The id everything the item writes is recorded under, as each item of a bulk call has one of its own. */
  readonly actionInvocationId: string;
  readonly command: SourceProductReadinessCommand;
  readonly itemKey: string;
}

const ConfirmedSchema = Schema.Struct({
  ...ConfirmVariantCombinationResultSchema.fields,
  variantRevision: GovernVariantAxesResultSchema.fields.axisRevision,
});
/** What each of the six single commands answers. */
export const SourceProductReadinessSchema = Schema.Struct({
  activated: UpdateProductResultSchema,
  axes: GovernVariantAxesResultSchema,
  confirmed: ConfirmedSchema,
  measured: SetProductUnitTargetDivisibilityResultSchema,
  named: LocalizedFactsChangeResultSchema,
  untyped: DecideProductTypeUnnecessaryResultSchema,
});
export type SourceProductReadiness = typeof SourceProductReadinessSchema.Type;

/** The text a Product holds in one locale, read under its lock. */
export interface HeldProductText {
  readonly description?: string;
  readonly name?: string;
  readonly revision: SourceProductReadiness['named']['revision'];
  readonly shortDescription?: string;
}

/** The six single commands, each as its own Action runs it on the transaction of the call. */
export interface SourceProductReadinessSteps<Failure, Requirements> {
  readonly activate: (
    payload: UpdateProductPayload,
  ) => Effect.Effect<SourceProductReadiness['activated'], Failure, Requirements>;
  readonly axes: (
    payload: GovernVariantAxesPayload,
  ) => Effect.Effect<SourceProductReadiness['axes'], Failure, Requirements>;
  readonly confirm: (
    payload: ConfirmVariantCombinationPayload,
  ) => Effect.Effect<SourceProductReadiness['confirmed'], Failure, Requirements>;
  readonly measure: (
    payload: SetProductUnitTargetDivisibilityPayload,
  ) => Effect.Effect<SourceProductReadiness['measured'], Failure, Requirements>;
  readonly name: (
    payload: SetProductLocalizedFactsPayload,
  ) => Effect.Effect<SourceProductReadiness['named'], Failure, Requirements>;
  readonly untype: (
    payload: DecideProductTypeUnnecessaryPayload,
  ) => Effect.Effect<SourceProductReadiness['untyped'], Failure, Requirements>;
}

const namePayload = (
  { evidenceRefs, locale, name, productRef, reason, sourceProduct }: SourceProductReadinessCommand,
  held: HeldProductText,
): SetProductLocalizedFactsPayload => ({
  evidenceRefs,
  expectedRevision: held.revision,
  // The command writes the whole text of the locale: what it does not state is erased.
  facts: { ...Struct.omit(held, ['name', 'revision']), name },
  locale,
  productRef,
  reason,
  sourceProduct,
});

/**
 * The readiness of a Product that is no untouched draft: a resumed, an already prepared or an edited one. It runs the
 * six single commands in their order, so what is done already is adopted by the rule each command has for it, and what
 * a command refuses is refused here. The name of the command is what a Product without one in the locale gets: a name it
 * holds stays, whoever wrote it and whatever it says.
 */
export const completeSourceProductByStep = Effect.fn('SourceProductReadiness.completeByStep')(function* completeByStep<
  Failure,
  Requirements,
  ReadFailure,
>(
  command: SourceProductReadinessCommand,
  readHeldText: Effect.Effect<HeldProductText, ReadFailure>,
  steps: SourceProductReadinessSteps<Failure, Requirements>,
): Effect.fn.Return<SourceProductReadiness, Failure | ReadFailure, Requirements> {
  const { evidenceRefs, productRef, reason, sourceProduct, variantRef } = command;
  const stated = { productRef, reason, sourceProduct };
  const axes = yield* steps.axes({
    ...stated,
    axes: [],
    classification: { evidenceRefs, kind: 'AXIS_INITIALIZATION', reason },
    expectedAxisRevision: 0,
  });
  const confirmed = yield* steps.confirm({
    ...stated,
    evidenceRefs,
    expectedAxisRevision: axes.axisRevision,
    expectedVariantRevision: command.expectedVariantRevision,
    variantRef,
  });
  // Read after the axes step locked the Product.
  const held = yield* readHeldText;
  const named =
    held.name === undefined
      ? yield* steps.name(namePayload(command, held))
      : { changed: false, revision: held.revision };
  const activated = yield* steps.activate({
    ...stated,
    expectedRevision: command.expectedProductRevision,
    targetLifecycle: 'ACTIVE',
  });
  const { revision: productRevision } = activated.product;
  const [measured, untyped] = yield* Effect.all(
    [
      steps.measure({
        divisible: command.divisible,
        evidenceRefs,
        expectedSources: {
          product: { resourceRef: productRef, revision: CatalogRevisionNumberSchema.make(productRevision) },
          variant: { resourceRef: variantRef, revision: confirmed.variantRevision },
        },
        reason,
        sourceProduct,
        target: {
          targetId: variantRef.resourceId,
          targetType: VARIANT_TYPE,
          tenantId: productRef.tenantId,
          unit: command.unitRef,
        },
      }),
      steps.untype({
        ...stated,
        decisionState: 'CONFIRMED',
        evidenceRefs,
        expectedAxisRevision: axes.axisRevision,
        expectedDecisionRevision: 0,
        expectedProductRevision: productRevision,
        expectedValueRevisionTokens: [],
        expectedVariantRevisionTokens: [`${variantRef.resourceId}:${confirmed.variantRevision}`],
        structuredAttributesRequired: false,
        variantAxesRequired: false,
      }),
    ],
    { concurrency: 1 },
  );
  return { activated, axes, confirmed, measured, named, untyped };
});

/**
 * What the six commands publish for an untouched draft, in their order. The Action that completed it states exactly
 * these; `outbox` marks the events each command also sends.
 */
export const sourceProductReadinessEvents = (
  { locale, productRef }: Pick<SourceProductReadinessCommand, 'locale' | 'productRef'>,
  { activated, axes, named }: SourceProductReadiness,
) => {
  const { tenantId } = productRef;
  return [
    {
      eventType: 'commerce.catalog.variant-axes-changed.v1',
      outbox: true,
      payload: { axisRevision: axes.axisRevision, productRef, tenantId },
    },
    {
      eventType: 'commerce.catalog.product-description-changed.v1',
      outbox: true,
      payload: { locale, productRef, revision: named.revision, tenantId },
    },
    { eventType: 'commerce.catalog.product-updated.v1', outbox: false, payload: activated },
    {
      eventType: 'commerce.catalog.product-lifecycle-changed.v1',
      outbox: true,
      payload: {
        changeKind: 'ACTIVATED',
        lifecycle: 'ACTIVE',
        productRef: activated.product.productRef,
        revision: activated.product.revision,
        tenantId,
      },
    },
  ] as const;
};

/** What the six commands record as read, in their order. The measuring command records nothing. */
export const sourceProductReadinessAccesses = ({
  productRef: { resourceId: productId },
  variantRef: { resourceId: variantId },
}: Pick<SourceProductReadinessCommand, 'productRef' | 'variantRef'>) => {
  const product = { targetResourceId: productId, targetResourceType: PRODUCT_TYPE };
  return [
    { ...product, queryHash: `catalog-variant-axes:${productId}` },
    {
      queryHash: `catalog-confirm-variant-combination:${variantId}`,
      targetResourceId: variantId,
      targetResourceType: VARIANT_TYPE,
    },
    { ...product, queryHash: `catalog-localized-facts:commerce.catalog.product:${productId}` },
    { ...product, queryHash: `catalog-product:${productId}` },
    { ...product, queryHash: `catalog-product-type-untyped-decision:${productId}` },
  ] as const;
};

export interface SourceProductReadinessPersistence {
  /**
   * Completes the untouched drafts among the items in a fixed number of statements, besides the search entry each
   * Product has, and answers them by item key. An item it does not answer is no untouched draft, or not one of this
   * source: nothing was written for it, and it is decided step by step. A failure is of the whole set; the caller runs
   * the set in a savepoint of its own and then decides every item step by step, so one bad item costs no other.
   */
  readonly completeUntouched: (
    items: readonly SourceProductReadinessItem[],
  ) => Effect.Effect<
    ReadonlyMap<string, SourceProductReadiness>,
    CatalogPersistenceUnavailable,
    CoreSearchStaffWriters
  >;
  readonly readHeldText: (
    command: Pick<SourceProductReadinessCommand, 'locale' | 'productRef'>,
  ) => Effect.Effect<HeldProductText, CatalogPersistenceUnavailable>;
}

type HeldProductTextBuilder = { -readonly [Key in keyof HeldProductText]: HeldProductText[Key] };
const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'The readiness of the source Products could not be completed',
    }),
    'cause',
    { configurable: true, value: cause },
  );

type ProductRow = typeof products.$inferSelect;
type VariantRow = typeof productVariants.$inferSelect;
type SourceRow = typeof catalogSourceCorrelations.$inferSelect;
/** One draft that qualified, with the rows it was judged by. */
interface UntouchedDraft {
  readonly actionInvocationId: string;
  readonly combinationKey: string;
  readonly command: SourceProductReadinessCommand;
  readonly itemKey: string;
  readonly product: ProductRow;
  readonly rule: typeof productUnitRuleRevisions.$inferSelect;
}

const byKey = <Row>(rows: readonly Row[], keyOf: (row: Row) => string): ReadonlyMap<string, readonly Row[]> =>
  Map.groupBy(rows, keyOf);
const isNamePayload = Schema.is(SetProductLocalizedFactsPayloadSchema);
const isRounding = Schema.is(Schema.Literals(['UP', 'DOWN', 'HALF_UP']));
const decodeReadiness = Schema.decodeUnknownEffect(Schema.toType(SourceProductReadinessSchema));

/** Whether a Product and its only Variant are as the creation the command names left them. */
const isFreshDraft = (
  command: SourceProductReadinessCommand,
  product: ProductRow,
  [variant, ...further]: readonly VariantRow[],
): boolean =>
  product.lifecycleState === 'DRAFT' &&
  product.currentRevision === 1 &&
  command.expectedProductRevision === 1 &&
  variant?.variantId === command.variantRef.resourceId.toLowerCase() &&
  variant.lifecycleState === 'WORK_IN_PROGRESS' &&
  variant.currentRevision === 1 &&
  command.expectedVariantRevision === 1 &&
  further.length === 0 &&
  isNamePayload(namePayload(command, { revision: 0 }));

/** The combination identity of a Variant without axes, by the rule of `variantAxisFreeCombinationKey`. */
const combinationKeyOf = (tenantId: string, variantId: string, sources: readonly SourceRow[]): string => {
  const [source] = sources
    .filter((row) => row.entityKind === 'VARIANT' && row.variantId === variantId)
    .toSorted(
      (left, right) =>
        left.recordedAt.getTime() - right.recordedAt.getTime() || (left.recordId < right.recordId ? -1 : 1),
    );
  return source === undefined
    ? axisFreeCombinationKey()
    : encodeHex(
        sha256(
          utf8ToBytes(
            stableCombinationKeyContent([
              [tenantId, 'source-record', source.issuerId, source.routeScope, source.recordNamespace, source.recordId],
            ]),
          ),
        ),
      );
};

/** Core supplies an already Tenant-scoped transaction, which holds the company for the whole call. */
export const sourceProductReadinessPersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): SourceProductReadinessPersistence => {
  const { principalId, tenantId } = scope;

  const readHeldText = Effect.fn('SourceProductReadiness.readHeldText')(function* readHeldText({
    locale,
    productRef,
  }: Pick<SourceProductReadinessCommand, 'locale' | 'productRef'>) {
    const [row] = yield* transaction
      .select()
      .from(productLocalizedFacts)
      .where(
        and(
          eq(productLocalizedFacts.tenantId, tenantId),
          eq(productLocalizedFacts.productId, productRef.resourceId),
          eq(productLocalizedFacts.locale, locale),
        ),
      )
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (row === undefined || row.state !== 'SET') {
      return { revision: row?.currentRevision ?? 0 } satisfies HeldProductText;
    }
    const text: HeldProductTextBuilder = { revision: row.currentRevision };
    if (row.description !== null) {
      text.description = row.description;
    }
    if (row.name !== null) {
      text.name = row.name;
    }
    if (row.shortDescription !== null) {
      text.shortDescription = row.shortDescription;
    }
    return text;
  });

  /** Whether the row records exactly the creation the source states, by the rule of `catalogSourceProductIntentMatches`. */
  const statesCreation = Effect.fn('SourceProductReadiness.statesCreation')(function* statesCreation(
    { productRef, sourceProduct, variantRef }: SourceProductReadinessCommand,
    sources: readonly SourceRow[],
  ) {
    const { sourceCorrelation: source } = sourceProduct;
    if (source === undefined) {
      return false;
    }
    const row = sources.find(
      (candidate) =>
        candidate.entityKind === 'PRODUCT' &&
        candidate.issuerId === source.issuerId &&
        candidate.routeScope === source.routeScope &&
        candidate.recordNamespace === source.recordNamespace &&
        candidate.recordId === source.recordId,
    );
    return (
      row !== undefined &&
      row.actingPrincipalId === principalId &&
      row.mappingRevision === source.mappingRevision &&
      row.productId === productRef.resourceId.toLowerCase() &&
      row.variantId === variantRef.resourceId.toLowerCase() &&
      row.intentFingerprint === (yield* catalogProductCreateFingerprint(sourceProduct))
    );
  });

  /**
   * The untouched drafts, judged by rows this transaction holds. It locks the Products and then their Variants, each in
   * the order of their ids, and shares the Units, as the single commands do one Product at a time.
   */
  const lockUntouched = Effect.fn('SourceProductReadiness.lockUntouched')(function* lockUntouched(
    items: readonly SourceProductReadinessItem[],
  ) {
    const ownItems = items.filter(
      ({ command: { productRef, unitRef, variantRef } }) =>
        productRef.tenantId === tenantId && variantRef.tenantId === tenantId && unitRef.tenantId === tenantId,
    );
    const productIds = [
      ...new Set(ownItems.map(({ command }) => command.productRef.resourceId.toLowerCase())),
    ].toSorted();
    const unitIds = [...new Set(ownItems.map(({ command }) => command.unitRef.resourceId.toLowerCase()))].toSorted();
    if (productIds.length === 0) {
      return [];
    }
    const variantIds = ownItems.map(({ command }) => command.variantRef.resourceId.toLowerCase());
    // One after another: the Products are locked before their Variants. Every writer of the tables read after them holds
    // the company or the Product row, both of which are held here.
    const [locked, variants, units, rules, sources, axisEvents, axes, types, texts, values, decisions, measured] =
      yield* Effect.all(
        [
          transaction
            .select()
            .from(products)
            .where(and(eq(products.tenantId, tenantId), inArray(products.productId, productIds)))
            .orderBy(asc(products.productId))
            .for('update'),
          transaction
            .select()
            .from(productVariants)
            .where(and(eq(productVariants.tenantId, tenantId), inArray(productVariants.productId, productIds)))
            .orderBy(asc(productVariants.variantId))
            .for('update'),
          transaction
            .select()
            .from(productUnits)
            .where(and(eq(productUnits.tenantId, tenantId), inArray(productUnits.unitId, unitIds)))
            .orderBy(asc(productUnits.unitId))
            .for('share'),
          transaction
            .select()
            .from(productUnitRuleRevisions)
            .where(
              and(eq(productUnitRuleRevisions.tenantId, tenantId), inArray(productUnitRuleRevisions.unitId, unitIds)),
            ),
          transaction
            .select()
            .from(catalogSourceCorrelations)
            .where(
              and(
                eq(catalogSourceCorrelations.tenantId, tenantId),
                inArray(catalogSourceCorrelations.productId, productIds),
              ),
            ),
          transaction
            .select({ productId: productVariantAxisEvents.productId })
            .from(productVariantAxisEvents)
            .where(
              and(
                eq(productVariantAxisEvents.tenantId, tenantId),
                inArray(productVariantAxisEvents.productId, productIds),
              ),
            ),
          transaction
            .select({ productId: productVariantAxes.productId })
            .from(productVariantAxes)
            .where(and(eq(productVariantAxes.tenantId, tenantId), inArray(productVariantAxes.productId, productIds))),
          transaction
            .select({ productId: productTypeAssignments.productId })
            .from(productTypeAssignments)
            .where(
              and(eq(productTypeAssignments.tenantId, tenantId), inArray(productTypeAssignments.productId, productIds)),
            ),
          transaction
            .select({ productId: productLocalizedFacts.productId })
            .from(productLocalizedFacts)
            .where(
              and(eq(productLocalizedFacts.tenantId, tenantId), inArray(productLocalizedFacts.productId, productIds)),
            ),
          transaction
            .select({ productId: attributeValueSets.productId })
            .from(attributeValueSets)
            .where(and(eq(attributeValueSets.tenantId, tenantId), inArray(attributeValueSets.productId, productIds))),
          transaction
            .select({ productId: productTypeUntypedDecisions.productId })
            .from(productTypeUntypedDecisions)
            .where(
              and(
                eq(productTypeUntypedDecisions.tenantId, tenantId),
                inArray(productTypeUntypedDecisions.productId, productIds),
              ),
            ),
          transaction
            .select({ variantId: variantUnitDivisibility.variantId })
            .from(variantUnitDivisibility)
            .where(
              and(
                eq(variantUnitDivisibility.tenantId, tenantId),
                inArray(variantUnitDivisibility.variantId, variantIds),
              ),
            ),
        ],
        { concurrency: 1 },
      ).pipe(Effect.mapError(unavailable));

    const touchedProducts = new Set(
      [axisEvents, axes, types, texts, values, decisions].flatMap((rows) => rows.map(({ productId }) => productId)),
    );
    const measuredVariants = new Set(measured.map(({ variantId }) => variantId));
    const productById = new Map(locked.map((row) => [row.productId, row]));
    const variantsOf = byKey(variants, ({ productId }) => productId);
    const sourcesOf = byKey(sources, ({ productId }) => productId);
    const unitById = new Map(units.map((row) => [row.unitId, row]));
    const ofSource = new Set(
      yield* Effect.filter(
        ownItems,
        ({ command }) => statesCreation(command, sourcesOf.get(command.productRef.resourceId.toLowerCase()) ?? []),
        { concurrency: 1 },
      ),
    );
    const taken = new Set<string>();
    const drafts: UntouchedDraft[] = [];
    for (const item of ownItems) {
      const { actionInvocationId, command, itemKey } = item;
      const productId = command.productRef.resourceId.toLowerCase();
      const product = productById.get(productId);
      const unit = unitById.get(command.unitRef.resourceId.toLowerCase());
      const rule = rules.find(
        ({ revision, unitId }) => unitId === unit?.unitId && revision === unit.currentRuleRevision,
      );
      const variantId = command.variantRef.resourceId.toLowerCase();
      if (
        product !== undefined &&
        rule !== undefined &&
        isRounding(rule.rounding) &&
        unit?.lifecycleState === 'ACTIVE' &&
        isFreshDraft(command, product, variantsOf.get(productId) ?? []) &&
        !touchedProducts.has(productId) &&
        !measuredVariants.has(variantId) &&
        !taken.has(productId) &&
        ofSource.has(item)
      ) {
        taken.add(productId);
        const combinationKey = combinationKeyOf(tenantId, variantId, sourcesOf.get(productId) ?? []);
        drafts.push({ actionInvocationId, combinationKey, command, itemKey, product, rule });
      }
    }
    return drafts;
  });

  /** The writes of the six commands, each table once, in the order one Product after another would write them. */
  const writeAll = Effect.fn('SourceProductReadiness.writeAll')(function* writeAll(drafts: readonly UntouchedDraft[]) {
    const productIds = drafts.map(({ product }) => product.productId);
    const evidenceOf = ({ actionInvocationId, command: { evidenceRefs, reason } }: UntouchedDraft) => ({
      actingPrincipalId: principalId,
      actionInvocationId,
      evidenceRefs: [...evidenceRefs],
      reason,
      tenantId,
    });
    const variantIdOf = ({ command }: UntouchedDraft) => command.variantRef.resourceId.toLowerCase();
    const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.mapError(unavailable)));

    yield* transaction.insert(productVariantAxisEvents).values(
      drafts.map((draft) => ({
        ...evidenceOf(draft),
        attributeDefinitionIds: [],
        attributeDefinitionRevisions: [],
        axisRevision: 1,
        productId: draft.product.productId,
      })),
    );
    const keys = sql.join(
      drafts.map((draft) => sql`when ${variantIdOf(draft)}::uuid then ${draft.combinationKey}::text`),
      sql` `,
    );
    const confirmed = yield* transaction
      .update(productVariants)
      .set({
        combinationAxisRevision: 1,
        combinationKey: sql`case ${productVariants.variantId} ${keys} end`,
        currentRevision: 2,
        lifecycleState: 'ACTIVE',
        updatedAt: now,
      })
      .where(
        and(
          eq(productVariants.tenantId, tenantId),
          inArray(productVariants.variantId, drafts.map(variantIdOf)),
          eq(productVariants.currentRevision, 1),
        ),
      )
      .returning();
    yield* transaction.insert(productVariantRevisions).values(
      drafts.map((draft) => ({
        ...evidenceOf(draft),
        changeKind: 'LIFECYCLE',
        combinationAxisRevision: 1,
        combinationKey: draft.combinationKey,
        lifecycleState: 'ACTIVE',
        productId: draft.product.productId,
        revision: 2,
        variantId: variantIdOf(draft),
      })),
    );
    yield* transaction.insert(productLocalizedFacts).values(
      drafts.map(({ command: { locale, name }, product: { productId } }) => ({
        currentRevision: 1,
        description: null,
        locale,
        name,
        productId,
        shortDescription: null,
        state: 'SET',
        tenantId,
      })),
    );
    yield* transaction.insert(productLocalizedFactRevisions).values(
      drafts.map((draft) => ({
        ...evidenceOf(draft),
        description: null,
        locale: draft.command.locale,
        name: draft.command.name,
        productId: draft.product.productId,
        revision: 1,
        shortDescription: null,
        state: 'SET',
      })),
    );
    // The entry the naming command writes: of the draft and its first text. Activating a Product writes none.
    const entries = drafts.flatMap(({ command: { locale, name }, product }) =>
      Option.toArray(
        productStaffIndexEntry(
          productStaffRowOf(
            {
              description: product.description,
              lifecycleState: product.lifecycleState,
              name: product.name,
              productId: product.productId,
              revision: product.currentRevision,
            },
            [{ description: null, locale, name, revision: 1, state: 'SET' }],
          ),
        ),
      ),
    );
    yield* withStaffWriterOf(
      transaction,
      Effect.forEach(entries, (entry) => upsertProductStaffIndexEntry(entry, scope), {
        concurrency: 1,
        discard: true,
      }),
    );
    const activated = yield* transaction
      .update(products)
      .set({
        currentRevision: 2,
        lifecycleState: 'ACTIVE',
        retiredEffectiveAt: null,
        retiredReason: null,
        updatedAt: now,
      })
      .where(
        and(eq(products.tenantId, tenantId), inArray(products.productId, productIds), eq(products.currentRevision, 1)),
      )
      .returning();
    yield* transaction.insert(productRevisions).values(
      drafts.map((draft) => ({
        ...evidenceOf(draft),
        changeKind: 'LIFECYCLE',
        description: draft.product.description,
        evidenceRefs: [],
        lifecycleState: 'ACTIVE',
        name: draft.product.name,
        productId: draft.product.productId,
        revision: 2,
      })),
    );
    yield* transaction.insert(productLifecycleEvents).values(
      drafts.map(({ actionInvocationId, command: { reason }, product: { productId } }) => ({
        actingPrincipalId: principalId,
        actionInvocationId,
        effectiveAt: now,
        event: 'ACTIVATED',
        productId,
        reason,
        tenantId,
      })),
    );
    yield* transaction.insert(variantUnitDivisibility).values(
      drafts.map((draft) => ({
        currentRevision: 1,
        divisible: draft.command.divisible,
        tenantId,
        unitId: draft.rule.unitId,
        variantId: variantIdOf(draft),
      })),
    );
    yield* transaction.insert(variantUnitDivisibilityRevisions).values(
      drafts.map((draft) => ({
        ...evidenceOf(draft),
        divisible: draft.command.divisible,
        revision: 1,
        unitId: draft.rule.unitId,
        variantId: variantIdOf(draft),
      })),
    );
    yield* transaction.insert(productTypeUntypedDecisions).values(
      drafts.map((draft) => ({
        ...evidenceOf(draft),
        axisRevision: 1,
        decisionRevision: 1,
        decisionState: 'CONFIRMED',
        productId: draft.product.productId,
        productRevision: 2,
        structuredAttributesRequired: false,
        valueRevisionTokens: [],
        variantAxesRequired: false,
        variantRevisionTokens: [`${variantIdOf(draft)}:2`],
      })),
    );
    return { activated, confirmed };
  });

  const answerOf = (draft: UntouchedDraft, product: ProductRow, confirmed: VariantRow) => {
    const { combinationKey, command, rule } = draft;
    const { divisible, productRef, unitRef } = command;
    const variant = toVariant(confirmed);
    const ownText: Partial<Record<'description' | 'name', string>> = {};
    if (product.description !== null) {
      ownText.description = product.description;
    }
    if (product.name !== null) {
      ownText.name = product.name;
    }
    return decodeReadiness({
      activated: {
        changed: true,
        product: {
          // Ready only once a Product Type or the untyped decision is current, which the activation comes before.
          ...ownText,
          catalogReady: false,
          createdAt: product.createdAt.toISOString(),
          lifecycle: 'ACTIVE',
          productRef: { ...productRef, resourceId: product.productId },
          revision: product.currentRevision,
          updatedAt: product.updatedAt.toISOString(),
          variants: [variant],
        },
      },
      axes: { axisRevision: 1, changed: true, productRef },
      confirmed: {
        changed: true,
        combinationAxisRevision: 1,
        combinationKey,
        variant,
        variantRevision: confirmed.currentRevision,
      },
      measured: {
        changed: true,
        ruleRevision: { revision: rule.revision, rounding: rule.rounding, step: rule.step, unit: unitRef },
        targetDivisibility: {
          divisible,
          revision: 1,
          targetId: command.variantRef.resourceId,
          targetType: VARIANT_TYPE,
          tenantId,
          unit: unitRef,
        },
        unit: unitRef,
      },
      named: { changed: true, revision: 1 },
      untyped: { changed: true, decisionRevision: 1, decisionState: 'CONFIRMED', productRef },
    });
  };

  const completeUntouched: SourceProductReadinessPersistence['completeUntouched'] = Effect.fn(
    'SourceProductReadiness.completeUntouched',
  )(
    function* completeUntouched(items) {
      const drafts = yield* lockUntouched(items);
      if (drafts.length === 0) {
        return new Map<string, SourceProductReadiness>();
      }
      const { activated, confirmed } = yield* writeAll(drafts);
      const productById = new Map(activated.map((row) => [row.productId, row]));
      const variantByProduct = new Map(confirmed.map((row) => [row.productId, row]));
      const answers = yield* Effect.forEach(
        drafts,
        Effect.fnUntraced(function* answer(draft) {
          const product = productById.get(draft.product.productId);
          const variant = variantByProduct.get(draft.product.productId);
          // Both rows were locked at the revision the update names, so each is there.
          return product === undefined || variant === undefined
            ? yield* unavailable()
            : ([draft.itemKey, yield* answerOf(draft, product, variant)] as const);
        }),
        { concurrency: 1 },
      );
      return new Map<string, SourceProductReadiness>(answers);
    },
    Effect.mapError((failure) => (Schema.is(CatalogPersistenceUnavailable)(failure) ? failure : unavailable(failure))),
  );

  return { completeUntouched, readHeldText };
};
