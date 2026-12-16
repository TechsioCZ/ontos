import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import { Schema } from 'effect';

import { StorefrontSearchLinkSchema } from './storefront-link.ts';

const nonemptyText = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed());

export const CommerceSearchLanguageSchema = nonemptyText;
export const CommerceSearchContentRepresentationIdSchema = nonemptyText.pipe(
  Schema.brand('CommerceSearchContentRepresentationId'),
);
export type CommerceSearchContentRepresentationId = typeof CommerceSearchContentRepresentationIdSchema.Type;

export const CommerceSearchProductIdentitySchema = Schema.Struct({
  kind: Schema.Literal('product'),
  productRef: ProductRefSchema,
});
export type CommerceSearchProductIdentity = typeof CommerceSearchProductIdentitySchema.Type;

export const CommerceSearchCategoryIdentitySchema = Schema.Struct({
  categoryRef: ProductCategoryRefSchema,
  kind: Schema.Literal('category'),
});
export type CommerceSearchCategoryIdentity = typeof CommerceSearchCategoryIdentitySchema.Type;

/**
 * Content has no published owner identity/selection schema in this checkout. Retain its complete
 * owner-qualified reference instead of inventing a Content module ID. This is a consumer handoff
 * shape only: a Content adapter must establish the actual owner, Current publication and exact
 * language/use selection. Decoding it proves none of those facts.
 */
export const CommerceSearchContentIdentitySchema = Schema.Struct({
  contentRef: CoreSearchResourceRefSchema,
  kind: Schema.Literal('content'),
  language: CommerceSearchLanguageSchema,
  pageUse: nonemptyText,
  publicationRevision: nonemptyText,
  representationId: CommerceSearchContentRepresentationIdSchema,
});
export type CommerceSearchContentIdentity = typeof CommerceSearchContentIdentitySchema.Type;

export const CommerceSearchResultIdentitySchema = Schema.Union([
  CommerceSearchProductIdentitySchema,
  CommerceSearchCategoryIdentitySchema,
  CommerceSearchContentIdentitySchema,
]);
export type CommerceSearchResultIdentity = typeof CommerceSearchResultIdentitySchema.Type;

// These fields must come from owner-authorized public text, never from an arbitrary index document.
export const CommerceSearchProductHitSchema = Schema.Struct({
  identity: CommerceSearchProductIdentitySchema,
  title: nonemptyText,
});
export type CommerceSearchProductHit = typeof CommerceSearchProductHitSchema.Type;

export const CommerceSearchCategoryHitSchema = Schema.Struct({
  identity: CommerceSearchCategoryIdentitySchema,
  link: Schema.optionalKey(StorefrontSearchLinkSchema),
  title: nonemptyText,
});
export type CommerceSearchCategoryHit = typeof CommerceSearchCategoryHitSchema.Type;

export const CommerceSearchContentHitSchema = Schema.Struct({
  identity: CommerceSearchContentIdentitySchema,
  link: Schema.optionalKey(StorefrontSearchLinkSchema),
  title: nonemptyText,
});
export type CommerceSearchContentHit = typeof CommerceSearchContentHitSchema.Type;
