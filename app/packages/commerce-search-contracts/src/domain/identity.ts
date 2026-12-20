import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { CoreSearchResourceRefSchema } from '@app/core-runtime';
import {
  StorefrontApplicationIdSchema,
  StorefrontChannelSchema,
} from '@app/storefront-registry-contracts/current-storefront-application';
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
 * The exact target a page was determined at: the Tenant, the asking storefront's channel, or its own Storefront. The
 * storefront's address of the page is asked for exactly this target.
 */
const CommerceSearchContentScopeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('TENANT') }),
  Schema.Struct({ channel: StorefrontChannelSchema, kind: Schema.Literal('CHANNEL') }),
  Schema.Struct({
    channel: StorefrontChannelSchema,
    kind: Schema.Literal('STOREFRONT'),
    storefrontAppId: StorefrontApplicationIdSchema,
  }),
]);

/** The Content reader establishes the publication and language; decoding a reference alone proves neither. */
export const CommerceSearchContentIdentitySchema = Schema.Struct({
  contentRef: CoreSearchResourceRefSchema,
  kind: Schema.Literal('content'),
  language: CommerceSearchLanguageSchema,
  pageUse: nonemptyText,
  publicationRevision: nonemptyText,
  /** The subjectless selection's exact target. Absence establishes no scope. */
  publicationScope: Schema.optionalKey(CommerceSearchContentScopeSchema),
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
