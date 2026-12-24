import { NativeNewVariantsSchema, UpdateNativeProductCommandSchema } from '../domain/native-product.ts';

import { MediaImageUploadSchema } from '@app/core-runtime/media/image-contract';
import { Schema } from 'effect';
import { ImportImageUrlSchema } from '../domain/import-image-url.ts';
import {
  ApplyCommandPayloadSchema,
  ApplyCreateCategoryCommandSchema,
  ApplyUpsertSourceProductCommandSchema,
  ChangeProductImagesPayloadSchema,
  MerchandiseCommandPayloadSchema,
} from './apply-command.ts';

/**
 * Separate from human catalog management and storefront checkout. A caller must hold the dedicated import
 * capability in the selected company. Product edits require a native id and version; commercial updates remain separate.
 */
export const ImportSourceCatalogPayloadSchema = Schema.Struct({
  command: Schema.Union([
    Schema.TaggedStruct('CreateProduct', {
      ...ApplyCommandPayloadSchema.fields.command.fields,
      images: Schema.optionalKey(Schema.Array(ImportImageUrlSchema).check(Schema.isMaxLength(20))),
      imageSrc: Schema.optionalKey(ImportImageUrlSchema),
      variants: Schema.optionalKey(NativeNewVariantsSchema),
    }),
    UpdateNativeProductCommandSchema,
    ApplyCreateCategoryCommandSchema,
    /** Symmy products: one idempotent upsert per accepted import (product, price-only, stock-only) and the backfill. */
    ApplyUpsertSourceProductCommandSchema,
    Schema.TaggedStruct('ChangeProductImages', {
      change: Schema.TaggedStruct('Upload', { image: MediaImageUploadSchema }),
      id: ChangeProductImagesPayloadSchema.fields.command.fields.id,
    }),
  ]),
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
  /** Binds every item receipt to the whole ordered source request, without changing its retry key. */
  sourceRequestDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export type ImportSourceCatalogPayload = typeof ImportSourceCatalogPayloadSchema.Type;
export { QUANTITY_DECIMAL_PLACES } from '@app/merchandise-storefront-contracts/order-quantity';
export { ApplyCommandResultSchema as ImportSourceCatalogResultSchema } from './apply-command.ts';
export { ImportImageUrlSchema } from '../domain/import-image-url.ts';
export { MediaImageReferenceSchema, isMediaImageReference } from '@app/merchandise-storefront-contracts/product-images';

export {
  NativeNewVariantsSchema,
  UpdateNativeProductCommandSchema,
  nativeContentFields,
} from '../domain/native-product.ts';
