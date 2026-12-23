import { Schema } from 'effect';

import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { ProductEvidenceReferenceSchema, ProductReasonSchema } from '../domain/product.ts';

export const SupplementaryInternalDescriptionSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4000),
);
export const SupplementaryWarrantyMonthsSchema = Schema.Int.check(Schema.isBetween({ maximum: 600, minimum: 0 }));
export const SupplementaryVolumeUnitSchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80));
export const SupplementaryTaxCategorySchema = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(200));
export const SupplementaryRevisionSchema = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** The values are a whole statement: an omitted value is cleared. */
export const SetProductSupplementaryFactsPayloadSchema = Schema.Struct({
  evidenceRefs: Schema.Array(ProductEvidenceReferenceSchema),
  expectedRevision: SupplementaryRevisionSchema,
  internalDescription: Schema.optionalKey(SupplementaryInternalDescriptionSchema),
  productRef: ProductRefSchema,
  reason: ProductReasonSchema,
  /** The classification code Tax classifies the Product's sale by, such as `cz.vat.standard`. */
  taxCategory: Schema.optionalKey(SupplementaryTaxCategorySchema),
  volumeUnit: Schema.optionalKey(SupplementaryVolumeUnitSchema),
  warrantyMonths: Schema.optionalKey(SupplementaryWarrantyMonthsSchema),
});
export type SetProductSupplementaryFactsPayload = typeof SetProductSupplementaryFactsPayloadSchema.Type;

export const SetProductSupplementaryFactsResultSchema = Schema.Struct({
  changed: Schema.Boolean,
  revision: SupplementaryRevisionSchema,
});
export type SetProductSupplementaryFactsResult = typeof SetProductSupplementaryFactsResultSchema.Type;

export class ProductSupplementaryFactsActionError extends Schema.TaggedError<ProductSupplementaryFactsActionError>()(
  'ProductSupplementaryFactsActionError',
  {
    code: Schema.Literals([
      'product_supplementary_facts_not_found',
      'product_supplementary_facts_stale',
      'product_supplementary_facts_unavailable',
    ]),
    reason: Schema.String,
  },
) {}
