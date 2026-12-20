import { Schema } from 'effect';

import {
  ProductEvidenceReferenceSchema,
  ProductReasonSchema,
  ProductSchema,
  ProductRevisionSchema,
} from '../domain/product.ts';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';

export const ReactivateProductPayloadSchema = Schema.Struct({
  expectedRevision: ProductRevisionSchema,
  productRef: ProductRefSchema,
  reason: ProductReasonSchema,
  /**
   * The evidence on which a confirmed "needs no Product Type" decision is stated again for the reactivated revision.
   * The decision is bound to a Product revision and the reactivation moves it, so no earlier statement can prove the
   * reactivated Product ready.
   */
  untypedEvidenceRefs: ProductEvidenceReferenceSchema.pipe(Schema.NonEmptyArray, Schema.optionalKey),
});
export type ReactivateProductPayload = typeof ReactivateProductPayloadSchema.Type;

export const ReactivateProductResultSchema = Schema.Struct({
  product: ProductSchema,
});
export type ReactivateProductResult = typeof ReactivateProductResultSchema.Type;
