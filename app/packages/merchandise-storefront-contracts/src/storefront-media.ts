/**
 * Demo divergence (demo/sales-crm only): one product image, or the PDF of an order's ERP document, as a storefront asks
 * Merchandise for it and what it is answered, the shapes of Merchandise's governed media read. The Storefront API edge's
 * demo media and order-document routes state them.
 */
import { MediaRenditionSchema } from '@app/core-runtime/media/image-contract';
import { Schema } from 'effect';

import {
  ClientRequestIdSchema,
  ErpDocumentNumberSchema,
  ImageRefSchema,
  OrderErpDocumentKindSchema,
  OrderIdSchema,
  ProductIdSchema,
} from './domain/merchandise-model.ts';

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

/**
 * The PDF of one ERP document of a storefront order, as the order's own shopper asks for it: the order and its secret
 * submission id (`clientRequestId`, which only the shopper's browser, account and order e-mails know) and the document
 * by kind and number.
 */
export const StorefrontOrderDocumentRequestSchema = Schema.Struct({
  clientRequestId: ClientRequestIdSchema.check(Schema.isMinLength(8), Schema.isMaxLength(120)),
  kind: OrderErpDocumentKindSchema,
  number: ErpDocumentNumberSchema,
  orderId: OrderIdSchema,
});
export type StorefrontOrderDocumentRequest = typeof StorefrontOrderDocumentRequestSchema.Type;

export const StorefrontOrderDocumentSchema = Schema.Struct({
  contentBase64: Schema.String,
  contentSha256: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  filename: Schema.String,
  mimeType: Schema.Literal('application/pdf'),
});
export type StorefrontOrderDocument = typeof StorefrontOrderDocumentSchema.Type;
