import { MediaImageUploadSchema } from '@app/core-runtime/media/image-contract';
import { EntityIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Schema } from 'effect';
import {
  ApplyCommandResultSchema,
  ApplyImportNativeRowsCommandSchema,
  ApplyUpsertSourceProductCommandSchema,
  ApplyUpsertSourceProductsCommandSchema,
  ChangeProductImagesPayloadSchema,
  MerchandiseCommandPayloadSchema,
} from './apply-command.ts';

/**
 * Separate from human catalog management and storefront checkout. A caller must hold the dedicated import
 * capability in the selected company. Product edits require a native id and version; commercial updates remain separate.
 */
export const ImportSourceCatalogPayloadSchema = Schema.Struct({
  command: Schema.Union([
    /** The native catalog routes: any number of new products, versioned product edits and new categories. */
    ApplyImportNativeRowsCommandSchema,
    /** Symmy products: one idempotent upsert per accepted import (product, price-only, stock-only) and the backfill. */
    ApplyUpsertSourceProductCommandSchema,
    /** The same upsert for a small group of products in one transaction, answered product by product. */
    ApplyUpsertSourceProductsCommandSchema,
    Schema.TaggedStruct('ChangeProductImages', {
      change: Schema.TaggedStruct('Upload', { image: MediaImageUploadSchema }),
      id: ChangeProductImagesPayloadSchema.fields.command.fields.id,
    }),
  ]),
  expectedRevision: MerchandiseCommandPayloadSchema.fields.expectedRevision,
  /** Binds every receipt to the whole ordered source request, without changing its retry key. */
  sourceRequestDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export type ImportSourceCatalogPayload = typeof ImportSourceCatalogPayloadSchema.Type;

/** What one saved row of `ImportNativeRows` left: its record, the catalog revision after it, an edit's new version. */
export const ImportedNativeRowSchema = Schema.Struct({
  entityId: EntityIdSchema,
  revision: Schema.Int,
  updatedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
});
export type ImportedNativeRow = typeof ImportedNativeRowSchema.Type;

export const ImportSourceCatalogResultSchema = Schema.Struct({
  ...ApplyCommandResultSchema.fields,
  /** ImportNativeRows: the saved rows in request order; fewer than were sent when a later row was not saved. */
  rows: ImportedNativeRowSchema.pipe(Schema.Array, Schema.optionalKey),
});
export { QUANTITY_DECIMAL_PLACES } from '@app/merchandise-storefront-contracts/order-quantity';
export {
  ApplyUpsertSourceProductCommandSchema,
  ImportNativeRowSchema,
  SOURCE_UPSERT_GROUP_PRODUCTS,
  SOURCE_UPSERT_GROUP_VARIANTS,
} from './apply-command.ts';
export type { ImportNativeRow } from './apply-command.ts';
export { ImportImageUrlSchema } from '../domain/import-image-url.ts';
export { MediaImageReferenceSchema, isMediaImageReference } from '@app/merchandise-storefront-contracts/product-images';

export {
  NativeNewVariantsSchema,
  NativeProductContentSchema,
  UpdateNativeProductCommandSchema,
} from '../domain/native-product.ts';
