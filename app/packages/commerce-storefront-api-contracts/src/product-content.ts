/**
 * Published Content (D23) as the storefront reads it: the Tenant's own published text of one use in one actual
 * language, and the discovery page and change feed a storefront keeps held Content current with.
 *
 * Rules the edge keeps:
 * - Only the Tenant context is read: a storefront client is answered no Channel or Storefront context (D23-G16).
 * - Content is a statement about one change position. It grants no visibility, price, availability or file right; a
 *   Catalog reference in it is the stored identity, not a statement that the Product exists or is offered.
 * - A unit (block, table row or column, attribution, SEO entry) that names a Product the storefront's public
 *   visibility does not show is withheld whole, and nothing tells that or how many were withheld. A text whose subject
 *   or title names one is not answered at all. A Variant is shown only as a Variant of the Product the route names.
 * - Linked article images carry a path; serving bytes still requires the current publication.
 * - No fallback: another language, variant or context never answers instead.
 */
import { Schema } from 'effect';

import { ChangePositionSchema, ContentKindSchema } from './published-content/domain/content.ts';
import { ContentLanguageSchema } from './published-content/domain/language.ts';
import { UseKeySchema } from './published-content/domain/use.ts';
import {
  HostKeySchema,
  PublishedContentSchema,
  PublishedDependenciesSchema,
} from './published-content/public/published-projection.ts';

/** A content language: a canonical BCP 47 tag, never inferred. */
export { ContentLanguageSchema as StorefrontContentLanguageSchema } from './published-content/domain/language.ts';
export { UseKeySchema as StorefrontContentUseKeySchema } from './published-content/domain/use.ts';

const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const contentId = Schema.toEncoded(selector.pipe(Schema.brand('ContentId')));
const productId = Schema.toEncoded(selector.pipe(Schema.brand('ProductId')));
const variantId = Schema.toEncoded(selector.pipe(Schema.brand('VariantId')));
const productCategoryId = Schema.toEncoded(selector.pipe(Schema.brand('ProductCategoryId')));

/** What a text or a use is about, as public selectors. */
export const StorefrontContentSubjectSchema = Schema.Union([
  Schema.Struct({ productId }),
  Schema.Struct({ variantId }),
  Schema.Struct({ productCategoryId }),
]);
export type StorefrontContentSubject = typeof StorefrontContentSubjectSchema.Type;

const { attribution, blocks, legal, seo, title } = PublishedContentSchema.fields;

/** One published text, with Content's own public projection of its blocks and every withheld unit left out. */
export const StorefrontContentSchema = Schema.Struct({
  attribution,
  blocks,
  coverImage: PublishedContentSchema.fields.coverImage,
  ogImage: PublishedContentSchema.fields.ogImage,
  /** The Tenant's change position the text was read at; a later change feed entry can make it stale. */
  changePosition: ChangePositionSchema,
  contentId,
  /** What the text depends on; a change feed entry naming any of it makes the held text stale. */
  dependencies: PublishedDependenciesSchema,
  kind: ContentKindSchema,
  language: ContentLanguageSchema,
  legal,
  revisionId: contentId,
  seo,
  subject: Schema.optionalKey(StorefrontContentSubjectSchema),
  title,
  useKey: UseKeySchema,
  variantId: contentId,
}).annotate({ identifier: 'StorefrontContent' });
export type StorefrontContent = typeof StorefrontContentSchema.Type;

const entryKey = {
  language: ContentLanguageSchema,
  subject: Schema.optionalKey(StorefrontContentSubjectSchema),
  useKey: UseKeySchema,
};
const determined = { ...entryKey, contentId, variantId: contentId };

/** What one use the Tenant determined shows now; a use about a Product the storefront does not show is left out. */
export const StorefrontContentEntrySchema = Schema.Union([
  Schema.Struct({
    ...determined,
    dependencies: PublishedDependenciesSchema,
    outcome: Schema.Literal('PUBLISHED'),
    revisionId: contentId,
  }),
  Schema.Struct({ ...determined, outcome: Schema.Literals(['SELECTED_NOT_PUBLISHED', 'SELECTED_WITHDRAWN']) }),
  Schema.Struct({ ...entryKey, outcome: Schema.Literals(['NO_SELECTION', 'CONFIGURATION_CONFLICT']) }),
]);
export type StorefrontContentEntry = typeof StorefrontContentEntrySchema.Type;

/** Opaque: sealed by this edge for the exact storefront, company and filters it answered. */
export const StorefrontContentCursorSchema = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^[\w-]+$/u),
);

/**
 * One page of the uses the Tenant determined. Keep the first page's `changePosition`, follow `nextCursor` and then read
 * the change feed after the kept position. `complete` is true only on a last page of a traversal no change interrupted;
 * only then may a held use nobody names be dropped.
 */
export const StorefrontContentPageSchema = Schema.Struct({
  changePosition: ChangePositionSchema,
  complete: Schema.Boolean,
  entries: Schema.Array(StorefrontContentEntrySchema),
  nextCursor: Schema.optionalKey(StorefrontContentCursorSchema),
});
export type StorefrontContentPage = typeof StorefrontContentPageSchema.Type;

/** One fact that changed, as ids and keys only. It says what to read again, never what a read will answer. */
export const StorefrontContentChangeSchema = Schema.Union([
  Schema.Struct({
    changePosition: ChangePositionSchema,
    contentId,
    kind: Schema.Literals(['PUBLICATION_CHANGED', 'REFERENCE_BINDING_CHANGED']),
    revisionId: contentId,
    variantId: contentId,
  }),
  Schema.Struct({
    changePosition: ChangePositionSchema,
    contentId: Schema.optionalKey(contentId),
    kind: Schema.Literal('SELECTION_CHANGED'),
    language: ContentLanguageSchema,
    previousVariantId: Schema.optionalKey(contentId),
    subject: Schema.optionalKey(StorefrontContentSubjectSchema),
    useKey: UseKeySchema,
    variantId: Schema.optionalKey(contentId),
  }),
  Schema.Struct({
    changePosition: ChangePositionSchema,
    /** The SHA-256 of a linked host, so a held text can be matched without the host being stated. */
    hostKey: HostKeySchema,
    kind: Schema.Literal('EXTERNAL_DOMAIN_CHANGED'),
  }),
]);
export type StorefrontContentChange = typeof StorefrontContentChangeSchema.Type;

/** The changes after a position, in position order; continue from `nextPosition` until `complete`. */
export const StorefrontContentChangesPageSchema = Schema.Struct({
  changes: Schema.Array(StorefrontContentChangeSchema),
  complete: Schema.Boolean,
  nextPosition: ChangePositionSchema,
});
export type StorefrontContentChangesPage = typeof StorefrontContentChangesPageSchema.Type;
