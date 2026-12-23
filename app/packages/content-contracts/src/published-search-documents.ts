import { defineScopedRoutine } from '@app/core-runtime';
import { Schema } from 'effect';

import { ContentIdSchema } from './domain/identity.ts';
import { ContentLanguageSchema } from './domain/language.ts';
import { UseKeySchema } from './domain/use.ts';

/*
 * Content's owner-published SQL reads for Search's Content projection (DATABASE_TRUST_BOUNDARIES, "Owner-published
 * read functions"). Each is STABLE, invoker rights, executable by `ontos_runtime` only and answers the session Tenant
 * only. Content keeps the rule of what a visitor may read: a Tenant-wide use determination in the exact language that
 * selects a VARIANT, PUBLISHED in the current document format, of a searchable page kind. Its public search text is
 * the published revision's title and its seo `summary` and `description` entries; the body is never handed over. An seo
 * entry that names a Catalog Product or Variant is left out, and `namedCatalog` states the Products and Variants the
 * title unit names (the revision without its blocks, attribution and seo, and its banners), as the storefront's
 * withholding reads it. A Product named only in plain words is Content's published text and is named nowhere here.
 * The two runner reads are scoped routines: Core passes the verified Tenant as their first argument through the
 * runner's routine invoker, and they answer only when it is the session Tenant. The fence's keyed hit read is called
 * inside Search's own statement and reads the Tenant from the session.
 */

/**
 * `content.published_search_documents(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[],
 * p_limit integer)`: one inventory page by use key, or a keyed re-read that leaves out the uses no longer published. At
 * most `p_limit` rows, never more than `PUBLISHED_SEARCH_KEY_LIMIT`.
 */
/** The owner of every routine here. */
const CONTENT_MODULE = 'commerce.content';

/** Rows one inventory page of the projection runner reads. */
export const PUBLISHED_SEARCH_DOCUMENT_PAGE = 100;
/** Most uses one keyed re-read names, and most changes one change read covers; more means a rebuild. */
export const PUBLISHED_SEARCH_KEY_LIMIT = 1000;

const CatalogRecordId = Schema.toEncoded(Schema.String.pipe(Schema.brand('CatalogRecordId')));

/** One published page use with the texts Search may index. A title or text that is not a string is absent. */
export const PublishedSearchDocumentRowSchema = Schema.Struct({
  contentId: ContentIdSchema,
  namedCatalog: Schema.Struct({ productIds: Schema.Array(CatalogRecordId), variantIds: Schema.Array(CatalogRecordId) }),
  revisionId: ContentIdSchema,
  texts: Schema.Array(Schema.String),
  title: Schema.OptionFromNullOr(Schema.String),
  useKey: UseKeySchema,
  variantId: ContentIdSchema,
});
export type PublishedSearchDocumentRow = typeof PublishedSearchDocumentRowSchema.Type;

/**
 * The runner's inventory page or keyed re-read. Rows come back undecoded: the reader decodes each one with
 * `PublishedSearchDocumentRowSchema` on its own, so one bad row is skipped alone.
 */
export const publishedSearchDocumentsRoutine = defineScopedRoutine({
  name: 'published_search_documents',
  ownerModuleKey: CONTENT_MODULE,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text[]' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({
    contentId: Schema.Unknown,
    namedCatalog: Schema.Unknown,
    revisionId: Schema.Unknown,
    texts: Schema.Unknown,
    title: Schema.Unknown,
    useKey: Schema.Unknown,
    variantId: Schema.Unknown,
  }),
  routineKey: 'commerce.content.published-search-documents',
  schema: 'content',
});

/**
 * `content.published_search_changes(p_tenant_id uuid, p_after_position bigint, p_limit integer) RETURNS jsonb`: the
 * Tenant-wide uses (per language) whose published page may have changed since Search covered `p_after_position`:
 * selection changes, and the current determinations of a variant whose publication or reference binding changed.
 * Its `position` is the committed change position a rebuild starts from.
 */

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

/** The runner's change read: one row whose `published_search_changes` is the jsonb answer, decoded by the caller. */
export const publishedSearchChangesRoutine = defineScopedRoutine({
  name: 'published_search_changes',
  ownerModuleKey: CONTENT_MODULE,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'bigint' },
    { source: 'input', type: 'integer' },
  ],
  resultSchema: Schema.Struct({ published_search_changes: Schema.Unknown }),
  routineKey: 'commerce.content.published-search-changes',
  schema: 'content',
});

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

/*
 * The storefront overloads of the three reads: the pages one storefront shows, for one exact registration. A
 * storefront's client reads three targets and nothing else: the Tenant, its channel, and its own Storefront for the
 * registration Storefront Registry confirms. Each overload answers the determinations at exactly those targets, each
 * row naming its target; none stands in for another and none is ranked, so a use determined at two of them is two
 * pages. A Storefront determination made for another registration of the application id is not read, and a call that
 * names no application, channel or registration answers nothing.
 */

/** The exact target a storefront page is determined at. */
export const PublishedSearchScopeSchema = Schema.Literals(['TENANT', 'CHANNEL', 'STOREFRONT']);
export type PublishedSearchScope = typeof PublishedSearchScopeSchema.Type;

/** The targets one storefront reads: an inventory page answers at most this many rows for each use it names. */
export const STOREFRONT_SEARCH_TARGETS = 3;

/** One page one storefront shows, with the target it is determined at. */
export const PublishedStorefrontDocumentRowSchema = Schema.Struct({
  ...PublishedSearchDocumentRowSchema.fields,
  publicationScope: PublishedSearchScopeSchema,
});
export type PublishedStorefrontDocumentRow = typeof PublishedStorefrontDocumentRowSchema.Type;

/**
 * `content.published_search_documents(p_tenant_id uuid, p_language text, p_after_use_key text, p_use_keys text[],
 * p_limit integer, p_storefront_app_id text, p_channel text, p_storefront_application_id uuid)`: an inventory page of
 * whole uses (every target of at most `p_limit` uses after `p_after_use_key`, ordered by use and target), or a keyed
 * re-read of the named uses. Rows come back undecoded, as from the Tenant read.
 */
export const publishedStorefrontDocumentsRoutine = defineScopedRoutine({
  name: 'published_search_documents',
  ownerModuleKey: CONTENT_MODULE,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text[]' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({
    contentId: Schema.Unknown,
    namedCatalog: Schema.Unknown,
    publicationScope: Schema.Unknown,
    revisionId: Schema.Unknown,
    texts: Schema.Unknown,
    title: Schema.Unknown,
    useKey: Schema.Unknown,
    variantId: Schema.Unknown,
  }),
  routineKey: 'commerce.content.published-storefront-documents',
  schema: 'content',
});

/**
 * The jsonb object of `content.published_search_changes(p_tenant_id uuid, p_after_position bigint, p_limit integer,
 * p_storefront_app_id text, p_channel text, p_storefront_application_id uuid)`: the uses (per language and target)
 * whose page the storefront shows may have changed, with the Tenant read's position, watermark and restart.
 */
export const PublishedStorefrontChangesRowSchema = Schema.Struct({
  ...PublishedSearchChangesRowSchema.fields,
  uses: Schema.Array(
    Schema.Struct({
      language: ContentLanguageSchema,
      publicationScope: PublishedSearchScopeSchema,
      useKey: UseKeySchema,
    }),
  ),
});
export type PublishedStorefrontChangesRow = typeof PublishedStorefrontChangesRowSchema.Type;

/** The storefront change read: one row whose `published_search_changes` is the jsonb answer, decoded by the caller. */
export const publishedStorefrontChangesRoutine = defineScopedRoutine({
  name: 'published_search_changes',
  ownerModuleKey: CONTENT_MODULE,
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'bigint' },
    { source: 'input', type: 'integer' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
  ],
  resultSchema: Schema.Struct({ published_search_changes: Schema.Unknown }),
  routineKey: 'commerce.content.published-storefront-changes',
  schema: 'content',
});

/**
 * The jsonb object of `content.published_page_hits(p_language text, p_publication_scopes text[], p_use_keys text[],
 * p_variant_ids uuid[], p_revision_ids uuid[], p_covered_position bigint, p_storefront_app_id text, p_channel text,
 * p_storefront_application_id uuid)`: of the presented pages (each with its target, use, variant and revision), those
 * the storefront still shows exactly so, in presented order; null when the session names no Tenant or the call names
 * no application, channel or registration.
 */
export const PublishedStorefrontHitsRowSchema = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ publicationScope: PublishedSearchScopeSchema, useKey: UseKeySchema })),
  oldestChangeAt: Schema.OptionFromNullOr(Schema.Int),
  position: PositionSchema,
});
