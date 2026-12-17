import { Schema } from 'effect';

import { ContentIdSchema } from './domain/identity.ts';
import { ContentLanguageSchema } from './domain/language.ts';
import { UseKeySchema } from './domain/use.ts';

/*
 * Content's owner-published SQL reads for Search's Content projection (DATABASE_TRUST_BOUNDARIES, "Owner-published
 * read functions"). Each is STABLE, invoker rights, executable by `ontos_runtime` only and answers the session Tenant
 * only. Content keeps the rule of what a visitor may read: a Tenant-wide use determination in the exact language that
 * selects a VARIANT, PUBLISHED in the current document format, of a searchable page kind. Its public search text is
 * the published revision's title and its seo `summary` and `description` entries; the body is never handed over.
 */

/**
 * `content.published_search_documents(p_language text, p_after_use_key text, p_use_keys text[], p_limit integer)`: one
 * inventory page by use key, or a keyed re-read that leaves out the uses no longer published. At most `p_limit` rows,
 * never more than `PUBLISHED_SEARCH_KEY_LIMIT`.
 */
export const CONTENT_PUBLISHED_SEARCH_DOCUMENTS_FUNCTION = '"content"."published_search_documents"';
/** Rows one inventory page of the projection runner reads. */
export const PUBLISHED_SEARCH_DOCUMENT_PAGE = 100;
/** Most uses one keyed re-read names, and most changes one change read covers; more means a rebuild. */
export const PUBLISHED_SEARCH_KEY_LIMIT = 1000;

/** One published page use with the texts Search may index. A title or text that is not a string is absent. */
export const PublishedSearchDocumentRowSchema = Schema.Struct({
  contentId: ContentIdSchema,
  revisionId: ContentIdSchema,
  texts: Schema.Array(Schema.String),
  title: Schema.OptionFromNullOr(Schema.String),
  useKey: UseKeySchema,
  variantId: ContentIdSchema,
});
export type PublishedSearchDocumentRow = typeof PublishedSearchDocumentRowSchema.Type;

/**
 * `content.published_search_changes(p_after_position bigint, p_limit integer) RETURNS jsonb`: the Tenant-wide uses (per
 * language) whose published page may have changed since Search covered `p_after_position`: selection changes, and the
 * current determinations of a variant whose publication or reference binding changed.
 */
export const CONTENT_PUBLISHED_SEARCH_CHANGES_FUNCTION = '"content"."published_search_changes"';

const PositionSchema = Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d*)$/u));

/** The jsonb object of `published_search_changes`; null when the session names no Tenant. */
export const PublishedSearchChangesRowSchema = Schema.Struct({
  /** Changes after `watermark` were not read: call again from it. */
  more: Schema.Boolean,
  /** The committed change position. */
  position: PositionSchema,
  /** The history cannot be followed: the caller rebuilds from the inventory. */
  restart: Schema.Boolean,
  uses: Schema.Array(Schema.Struct({ language: ContentLanguageSchema, useKey: UseKeySchema })),
  /** The position the answer covers completely. */
  watermark: PositionSchema,
});
export type PublishedSearchChangesRow = typeof PublishedSearchChangesRowSchema.Type;

/**
 * `content.published_page_hits(p_language text, p_use_keys text[], p_variant_ids uuid[], p_revision_ids uuid[],
 * p_covered_position bigint) RETURNS jsonb`: keyed only, for the storefront fence statement; it never reads a
 * document. The presented uses (each with the variant and revision Search indexed) still published exactly so, in
 * presented order, and when the first change after `p_covered_position` was recorded, in epoch milliseconds.
 */
export const CONTENT_PUBLISHED_PAGE_HITS_FUNCTION = '"content"."published_page_hits"';

/** The jsonb object of `published_page_hits`; null when the session names no Tenant. */
export const PublishedPageHitsRowSchema = Schema.Struct({
  oldestChangeAt: Schema.OptionFromNullOr(Schema.Int),
  position: PositionSchema,
  useKeys: Schema.Array(UseKeySchema),
});
export type PublishedPageHitsRow = typeof PublishedPageHitsRowSchema.Type;
