import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import type { ProductRef } from '@app/catalog-selection-contracts/resources/product';
import { ProductImportStateResponseSchema } from '../../shared/apis/product-import-state.ts';
import type { ProductImportStateResponse } from '../../shared/apis/product-import-state.ts';
import {
  productLocalizedFacts,
  products,
  productSupplementaryFacts,
  productTypeAssignments,
  productTypeUntypedDecisions,
  productVariantAxisEvents,
  productVariants,
  variantLocalizedFacts,
  variantUnitDivisibility,
} from '../database/schema.ts';
import { effectiveAttributeValueReadsForScope } from './effective-attribute-value-reads.ts';
import { untypedDecisionRevisionTokens } from './product-type-untyped-decision-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export class ProductImportStateUnavailable extends Schema.TaggedError<ProductImportStateUnavailable>()(
  'ProductImportStateUnavailable',
  { code: Schema.Literal('product_import_state_unavailable'), reason: Schema.String },
) {}

const unavailable = (cause?: unknown) => {
  const failure = new ProductImportStateUnavailable({
    code: 'product_import_state_unavailable',
    reason: 'The Current Product facts are temporarily unavailable',
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

const present = (values: Readonly<Record<string, number | string | null | undefined>>) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== null && value !== undefined));

const variantState = (
  tenantId: string,
  variant: typeof productVariants.$inferSelect,
  localized: readonly (typeof variantLocalizedFacts.$inferSelect)[],
  unit: typeof variantUnitDivisibility.$inferSelect | undefined,
) => {
  const state = {
    lifecycle: variant.lifecycleState,
    localized: localized.flatMap((row) =>
      row.variantId === variant.variantId
        ? [
            {
              locale: row.locale,
              revision: row.currentRevision,
              ...present({ description: row.description, name: row.name }),
            },
          ]
        : [],
    ),
    revision: variant.currentRevision,
    variantRef: {
      moduleId: 'commerce.catalog',
      resourceId: variant.variantId,
      resourceType: 'commerce.catalog.variant',
      tenantId,
    },
  };
  if (unit !== undefined) {
    Object.assign(state, {
      unit: {
        divisible: unit.divisible,
        revision: unit.currentRevision,
        unitRef: {
          moduleId: 'commerce.catalog',
          resourceId: unit.unitId,
          resourceType: 'commerce.catalog.product-unit',
          tenantId,
        },
      },
    });
  }
  return state;
};

/** Private owner service: everything a source re-import compares against and fences its writes with. */
export const productImportStateReadsForScope = Effect.fn('productImportStateReadsForScope')(
  function* productImportStateReads(transaction: ScopedTransaction, scope: OperationalScope) {
    const { tenantId } = scope;
    const valueReads = yield* effectiveAttributeValueReadsForScope(transaction, scope);
    const find = Effect.fn('ProductImportStateReads.find')(function* find(
      productRef: ProductRef,
    ): Effect.fn.Return<Option.Option<ProductImportStateResponse>, ProductImportStateUnavailable> {
      if (productRef.tenantId !== tenantId) {
        return Option.none();
      }
      const productId = productRef.resourceId;
      const [product] = yield* transaction
        .select({ lifecycleState: products.lifecycleState, revision: products.currentRevision })
        .from(products)
        .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)))
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (product === undefined) {
        return Option.none();
      }
      const variants = yield* transaction
        .select()
        .from(productVariants)
        .where(and(eq(productVariants.tenantId, tenantId), eq(productVariants.productId, productId)))
        .orderBy(asc(productVariants.createdAt), asc(productVariants.variantId))
        .pipe(Effect.mapError(unavailable));
      const variantIds = variants.map((variant) => variant.variantId);
      const [localized, variantLocalized, units, supplementary, axes, decisions, assignments, inventory] =
        yield* Effect.all(
          [
            transaction
              .select()
              .from(productLocalizedFacts)
              .where(and(eq(productLocalizedFacts.tenantId, tenantId), eq(productLocalizedFacts.productId, productId)))
              .orderBy(asc(productLocalizedFacts.locale))
              .pipe(Effect.mapError(unavailable)),
            transaction
              .select()
              .from(variantLocalizedFacts)
              .where(and(eq(variantLocalizedFacts.tenantId, tenantId), eq(variantLocalizedFacts.productId, productId)))
              .orderBy(asc(variantLocalizedFacts.locale))
              .pipe(Effect.mapError(unavailable)),
            transaction
              .select()
              .from(variantUnitDivisibility)
              .where(
                and(
                  eq(variantUnitDivisibility.tenantId, tenantId),
                  inArray(variantUnitDivisibility.variantId, variantIds),
                ),
              )
              .pipe(Effect.mapError(unavailable)),
            transaction
              .select()
              .from(productSupplementaryFacts)
              .where(
                and(
                  eq(productSupplementaryFacts.tenantId, tenantId),
                  eq(productSupplementaryFacts.productId, productId),
                ),
              )
              .limit(1)
              .pipe(Effect.mapError(unavailable)),
            transaction
              .select({ axisRevision: productVariantAxisEvents.axisRevision })
              .from(productVariantAxisEvents)
              .where(
                and(eq(productVariantAxisEvents.tenantId, tenantId), eq(productVariantAxisEvents.productId, productId)),
              )
              .orderBy(desc(productVariantAxisEvents.axisRevision))
              .limit(1)
              .pipe(Effect.mapError(unavailable)),
            transaction
              .select({
                revision: productTypeUntypedDecisions.decisionRevision,
                state: productTypeUntypedDecisions.decisionState,
              })
              .from(productTypeUntypedDecisions)
              .where(
                and(
                  eq(productTypeUntypedDecisions.tenantId, tenantId),
                  eq(productTypeUntypedDecisions.productId, productId),
                ),
              )
              .orderBy(desc(productTypeUntypedDecisions.decisionRevision))
              .limit(1)
              .pipe(Effect.mapError(unavailable)),
            transaction
              .select({ productId: productTypeAssignments.productId })
              .from(productTypeAssignments)
              .where(
                and(eq(productTypeAssignments.tenantId, tenantId), eq(productTypeAssignments.productId, productId)),
              )
              .limit(1)
              .pipe(Effect.mapError(unavailable)),
            valueReads.readProductTypeValidity([productId]).pipe(Effect.mapError(unavailable)),
          ],
          { concurrency: 1 },
        );
      if (!inventory.complete) {
        return yield* unavailable();
      }
      const tokens = untypedDecisionRevisionTokens(
        inventory,
        variants.filter((variant) => variant.lifecycleState !== 'RETIRED'),
      );
      const [facts] = supplementary;
      const [decision] = decisions;
      const state = yield* Schema.decodeUnknownEffect(ProductImportStateResponseSchema)({
        axisRevision: axes[0]?.axisRevision ?? 0,
        hasLocalizedName: localized.some((row) => row.state === 'SET' && row.name !== null),
        lifecycle: product.lifecycleState,
        localized: localized.map((row) => ({
          locale: row.locale,
          revision: row.currentRevision,
          ...present({ description: row.description, name: row.name, shortDescription: row.shortDescription }),
        })),
        productRef: yield* Schema.encodeEffect(ProductRefSchema)(productRef).pipe(Effect.mapError(unavailable)),
        productTypeAssigned: assignments.length > 0,
        revision: product.revision,
        supplementaryFacts: {
          revision: facts?.currentRevision ?? 0,
          ...present({
            internalDescription: facts?.internalDescription ?? null,
            taxCategory: facts?.taxCategory ?? null,
            volumeUnit: facts?.volumeUnit ?? null,
            warrantyMonths: facts?.warrantyMonths ?? null,
          }),
        },
        untypedDecision: {
          expectedValueRevisionTokens: tokens.valueRevisionTokens,
          expectedVariantRevisionTokens: tokens.variantRevisionTokens,
          revision: decision?.revision ?? 0,
          ...present({ state: decision?.state }),
        },
        variants: variants.map((variant) =>
          variantState(
            tenantId,
            variant,
            variantLocalized,
            units.find((row) => row.variantId === variant.variantId),
          ),
        ),
      }).pipe(Effect.mapError(unavailable));
      return Option.some(state);
    });
    return { find };
  },
);
