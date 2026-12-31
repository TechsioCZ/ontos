import {
  BULK_OWNER_ACTION_ITEM_LIMIT,
  BulkOwnerActionItemKeySchema,
  BulkOwnerActionUnavailableSchema,
} from '@app/shared-contracts/bulk-owner-action';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { Schema } from 'effect';

import {
  ConfirmVariantCombinationPayloadSchema,
  ConfirmVariantCombinationResultSchema,
} from './confirm-variant-combination.ts';
import {
  DecideProductTypeUnnecessaryPayloadSchema,
  DecideProductTypeUnnecessaryResultSchema,
} from './decide-product-type-unnecessary.ts';
import { GovernVariantAxesPayloadSchema, GovernVariantAxesResultSchema } from './govern-variant-axes.ts';
import { LocalizedFactsChangeResultSchema, SetProductLocalizedFactsPayloadSchema } from './localized-facts.ts';
import {
  SetProductUnitTargetDivisibilityPayloadSchema,
  SetProductUnitTargetDivisibilityResultSchema,
} from './set-product-unit-target-divisibility.ts';
import { UpdateProductPayloadSchema, UpdateProductResultSchema } from './update-product.ts';

/** Every step states the creation it prepares, so Catalog proves the source of the Product under its lock. */
const ofSourceProduct = Schema.makeFilter(({ sourceProduct }: { readonly sourceProduct?: unknown }) =>
  sourceProduct === undefined ? 'A readiness step names the source creation of its Product' : undefined,
);
/**
 * One readiness step of a Product a source created, as the payload of its single Action. The steps take no more than
 * readiness needs: axes are only initialized and a Product is only activated.
 */
export const SourceProductReadinessStepSchema = Schema.Union([
  Schema.Struct({
    command: GovernVariantAxesPayloadSchema.check(
      ofSourceProduct,
      Schema.makeFilter(({ classification }) =>
        classification?.kind === 'AXIS_INITIALIZATION' ? undefined : 'Readiness only initializes Variant axes',
      ),
    ),
    step: Schema.Literal('AXES'),
  }),
  Schema.Struct({
    command: ConfirmVariantCombinationPayloadSchema.check(ofSourceProduct),
    step: Schema.Literal('CONFIRM'),
  }),
  Schema.Struct({
    command: SetProductLocalizedFactsPayloadSchema.check(ofSourceProduct),
    step: Schema.Literal('NAME'),
  }),
  Schema.Struct({
    command: UpdateProductPayloadSchema.check(
      ofSourceProduct,
      Schema.makeFilter(({ targetLifecycle }) =>
        targetLifecycle === 'ACTIVE' ? undefined : 'Readiness only activates a Product',
      ),
    ),
    step: Schema.Literal('ACTIVATE'),
  }),
  Schema.Struct({
    command: SetProductUnitTargetDivisibilityPayloadSchema.check(ofSourceProduct),
    step: Schema.Literal('UNIT'),
  }),
  Schema.Struct({
    command: DecideProductTypeUnnecessaryPayloadSchema.check(ofSourceProduct),
    step: Schema.Literal('UNTYPED'),
  }),
]);
export type SourceProductReadinessStep = typeof SourceProductReadinessStepSchema.Type;

/** Several readiness steps in one call, of any step and Product; `bulk-owner-action.ts` states what an item is promised. */
export const PrepareSourceProductsBulkPayloadSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({ itemKey: BulkOwnerActionItemKeySchema, payload: SourceProductReadinessStepSchema }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(BULK_OWNER_ACTION_ITEM_LIMIT),
    Schema.makeFilter((items) =>
      new Set(items.map(({ itemKey }) => itemKey)).size === items.length ? undefined : 'Bulk item keys must be unique',
    ),
  ),
});
export type PrepareSourceProductsBulkPayload = typeof PrepareSourceProductsBulkPayloadSchema.Type;

/** What the single Action of the step answers; a confirmation always states the revision its later steps name. */
export const SourceProductReadinessResultSchema = Schema.Union([
  Schema.Struct({ result: GovernVariantAxesResultSchema, step: Schema.Literal('AXES') }),
  Schema.Struct({
    result: Schema.Struct({
      ...ConfirmVariantCombinationResultSchema.fields,
      variantRevision: CatalogRevisionNumberSchema,
    }),
    step: Schema.Literal('CONFIRM'),
  }),
  Schema.Struct({ result: LocalizedFactsChangeResultSchema, step: Schema.Literal('NAME') }),
  Schema.Struct({ result: UpdateProductResultSchema, step: Schema.Literal('ACTIVATE') }),
  Schema.Struct({ result: SetProductUnitTargetDivisibilityResultSchema, step: Schema.Literal('UNIT') }),
  Schema.Struct({ result: DecideProductTypeUnnecessaryResultSchema, step: Schema.Literal('UNTYPED') }),
]);
export type SourceProductReadinessResult = typeof SourceProductReadinessResultSchema.Type;

/**
 * The final refusal of a step: the code its single Action refuses with, and whether that Action answers it as a
 * conflict (409), a missing record (404) or an ineligible request (422).
 */
export class SourceProductReadinessRefused extends Schema.TaggedError<SourceProductReadinessRefused>()(
  'SourceProductReadinessRefused',
  {
    code: Schema.Literals([
      'localized_facts_conflict',
      'localized_facts_not_found',
      'product_lifecycle_conflict',
      'product_not_catalog_ready',
      'product_not_found',
      'product_revision_conflict',
      'product_type_untyped_decision_rejected',
      'product_unit_invalid',
      'product_unit_stale',
      'variant_action_not_found',
      'variant_axis_write_conflict',
      'variant_combination_conflict',
    ]),
    kind: Schema.Literals(['CONFLICT', 'INELIGIBLE', 'NOT_FOUND']),
    reason: Schema.String,
  },
) {}

export const PrepareSourceProductsBulkResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        itemKey: BulkOwnerActionItemKeySchema,
        outcome: Schema.Literal('COMPLETED'),
        result: SourceProductReadinessResultSchema,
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
export type PrepareSourceProductsBulkResult = typeof PrepareSourceProductsBulkResultSchema.Type;
