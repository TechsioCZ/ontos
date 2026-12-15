/**
 * Demo divergence (demo/sales-crm only): one product image as a storefront asks Merchandise for it and the image it is
 * answered, the shape of Merchandise's governed media read. The Storefront API edge's demo media route states it.
 */
import { MediaRenditionSchema } from '@app/core-runtime/media/image-contract';
import { Schema } from 'effect';

import { ImageRefSchema, ProductIdSchema } from './domain/merchandise-model.ts';

export const StorefrontProductMediaRequestSchema = Schema.Struct({
  /** The gallery reference of the image, exactly as the product lists it. */
  image: ImageRefSchema,
  productId: ProductIdSchema,
  rendition: MediaRenditionSchema,
});
export type StorefrontProductMediaRequest = typeof StorefrontProductMediaRequestSchema.Type;

export const StorefrontProductMediaSchema = Schema.Struct({
  contentBase64: Schema.String,
  contentSha256: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  mimeType: Schema.Literals(['image/jpeg', 'image/png', 'image/webp']),
});
export type StorefrontProductMedia = typeof StorefrontProductMediaSchema.Type;
