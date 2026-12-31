import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { Schema } from 'effect';

import { ConfirmVariantCombinationPayloadSchema } from './confirm-variant-combination.ts';
import { CreateProductPayloadSchema } from './create-product.ts';
import { DecideProductTypeUnnecessaryPayloadSchema } from './decide-product-type-unnecessary.ts';
import { SetProductLocalizedFactsPayloadSchema } from './localized-facts.ts';
import { SourceProductReadinessRefused } from './prepare-source-products-bulk.ts';
import { SetProductUnitTargetDivisibilityPayloadSchema } from './set-product-unit-target-divisibility.ts';
import { ProductNameSchema } from '../domain/product.ts';

const { evidenceRefs, expectedVariantRevision, productRef, reason, variantRef } =
  ConfirmVariantCombinationPayloadSchema.fields;
/**
 * The whole readiness of one Product a source created with one Variant: what `prepare-source-products-bulk` takes in
 * six steps. It is done as a whole or not at all.
 */
export const CompleteSourceProductPayloadSchema = Schema.Struct({
  divisible: SetProductUnitTargetDivisibilityPayloadSchema.fields.divisible,
  evidenceRefs,
  /** The revisions the creation answered. */
  expectedProductRevision: DecideProductTypeUnnecessaryPayloadSchema.fields.expectedProductRevision,
  expectedVariantRevision,
  locale: SetProductLocalizedFactsPayloadSchema.fields.locale,
  /** Given to a Product that has no name in the locale; a name it has stays. */
  name: ProductNameSchema,
  productRef,
  reason,
  /** The creation as Catalog recorded it for the source, which proves whose Product this is. */
  sourceProduct: CreateProductPayloadSchema,
  unitRef: SetProductUnitTargetDivisibilityPayloadSchema.fields.target.fields.unit,
  variantRef,
}).check(
  Schema.makeFilter(({ productRef: product, unitRef, variantRef: variant }) =>
    product.tenantId === variant.tenantId && product.tenantId === unitRef.tenantId
      ? undefined
      : 'Product, Variant and Unit must share one Tenant',
  ),
  Schema.makeFilter(({ sourceProduct }) =>
    sourceProduct.sourceCorrelation === undefined ? 'The creation names its source record' : undefined,
  ),
);
export type CompleteSourceProductPayload = typeof CompleteSourceProductPayloadSchema.Type;

/** Several Products in one call; `bulk-owner-action.ts` states what an item is promised. */
export const CompleteSourceProductsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: CompleteSourceProductPayloadSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type CompleteSourceProductsBulkPayload = typeof CompleteSourceProductsBulkPayloadSchema.Type;

/** An active Product; `changed` is false for one that was active before, of which nothing is written. */
export const CompleteSourceProductResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  lifecycle: Schema.Literal('ACTIVE'),
  productRef,
  productRevision: DecideProductTypeUnnecessaryPayloadSchema.fields.expectedProductRevision,
});
export type CompleteSourceProductResult = typeof CompleteSourceProductResultSchema.Type;

/** The refusal is that of the step which would have refused; no step before it is kept. */
export const CompleteSourceProductsBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: CompleteSourceProductResultSchema,
      }),
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('REFUSED'),
        refusal: SourceProductReadinessRefused,
      }),
      BulkOwnerActionUnavailableSchema,
    ]),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT)),
});
export type CompleteSourceProductsBulkResult = typeof CompleteSourceProductsBulkResultSchema.Type;
