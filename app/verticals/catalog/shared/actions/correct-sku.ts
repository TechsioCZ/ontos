import { Schema } from 'effect';
import { CatalogSourceCorrelationSchema } from '../domain/catalog-source-correlation.ts';
import { ProductEvidenceReferenceSchema, ProductReasonSchema } from '../domain/product.ts';
import { SkuCodeSchema, SkuTargetSchema } from './assign-sku.ts';

export const CorrectSkuPayloadSchema = Schema.Struct({
  code: SkuCodeSchema,
  evidenceRefs: Schema.NonEmptyArray(ProductEvidenceReferenceSchema),
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  previousTarget: SkuTargetSchema,
  reason: ProductReasonSchema,
  /** Staff verified the same item under two ERP Variant records. An ordinary correction does not carry shop identity. */
  sourceContinuation: Schema.optionalKey(
    Schema.Struct({
      /** When the replacement already has a different Current code, retain it and reserve the corrected code as history. */
      keepTargetSku: Schema.optionalKey(
        Schema.Struct({ code: SkuCodeSchema, expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
      ),
      previousRecordId: CatalogSourceCorrelationSchema.fields.recordId,
      recordId: CatalogSourceCorrelationSchema.fields.recordId,
    }),
  ),
  target: SkuTargetSchema,
});
export type CorrectSkuPayload = typeof CorrectSkuPayloadSchema.Type;
export const CorrectSkuResultSchema = Schema.Struct({ revision: Schema.Int });
