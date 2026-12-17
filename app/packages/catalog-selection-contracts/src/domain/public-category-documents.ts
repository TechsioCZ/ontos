import { Schema } from 'effect';

import { ProductCategoryRefSchema } from '../resources/product-category.ts';
import { CatalogSearchEpochSchema, CatalogSearchIncarnationSchema } from './catalog-search-basis.ts';

/*
 * Catalog's owner-published SQL reads for Search's Category projection (DATABASE_TRUST_BOUNDARIES, "Owner-published
 * read functions"). Each is STABLE, invoker rights, executable by `ontos_runtime` only and answers the session Tenant
 * only. Catalog keeps the rule of what a visitor may see: a Category is public while it is ACTIVE and its identity
 * (DISPLAY) and its label in the exact locale (DISPLAY and MATCH) are granted for B2C guest discovery now; its
 * document is the whole current APPROVED label. Search projects what these reads return and nothing else.
 */

/**
 * `catalog.public_category_documents(p_locale text, p_after uuid, p_ids uuid[], p_limit integer)`: one inventory page by
 * Category id after `p_after`, or a keyed re-read of `p_ids` that leaves out the Categories no longer public. At most
 * `p_limit` rows, never more than `PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT`.
 */
export const CATALOG_PUBLIC_CATEGORY_DOCUMENTS_FUNCTION = '"catalog"."public_category_documents"';
/** Rows one inventory page of the projection runner reads. */
export const PUBLIC_CATEGORY_DOCUMENT_PAGE = 500;
/** Most Categories one change read or one keyed re-read names; more means a rebuild. */
export const PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT = 1000;

const CategoryIdSchema = ProductCategoryRefSchema.fields.resourceId;
const LabelSchema = Schema.String.check(Schema.isMinLength(1));

/** One public Category: its whole current approved label in the locale and the label's revision. */
export const PublicCategoryDocumentRowSchema = Schema.Struct({
  categoryId: CategoryIdSchema,
  label: LabelSchema,
  labelRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type PublicCategoryDocumentRow = typeof PublicCategoryDocumentRowSchema.Type;

/**
 * `catalog.public_category_changes(p_after_epoch bigint, p_edges_after timestamptz, p_limit integer) RETURNS jsonb`:
 * the Categories whose public document may have changed since Search covered `p_after_epoch` (keyed source impacts)
 * and the edges up to `p_edges_after` (grant revisions that took or lost effect since), with the epoch and the
 * instant the answer covers, the next future edge and whether the history can be followed at all.
 */
export const CATALOG_PUBLIC_CATEGORY_CHANGES_FUNCTION = '"catalog"."public_category_changes"';

/** The jsonb object of `public_category_changes`; the function returns null when the session names no Tenant. */
export const PublicCategoryChangesRowSchema = Schema.Struct({
  categoryIds: Schema.Array(CategoryIdSchema).check(Schema.isMaxLength(2 * PUBLIC_CATEGORY_DOCUMENT_KEY_LIMIT + 2)),
  /** The statement instant the edges are covered to (microseconds in the row; a caller keeps milliseconds). */
  edgesAt: Schema.DateTimeUtcFromString,
  incarnation: CatalogSearchIncarnationSchema,
  /** The epochs after `watermark` were not read: call again from it. */
  more: Schema.Boolean,
  /**
   * The nearest later effective edge of any discovery grant revision of the Tenant, or null: no Category edge comes
   * earlier, and an edge that changes no Category names none when it is read.
   */
  nextEdge: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  /** The history cannot be followed: the caller rebuilds from the inventory. */
  restart: Schema.Boolean,
  sourceEpoch: CatalogSearchEpochSchema,
  /** The epoch the answer covers completely. */
  watermark: Schema.String.check(Schema.isPattern(/^-?\d+$/u)),
});
export type PublicCategoryChangesRow = typeof PublicCategoryChangesRowSchema.Type;

/**
 * `catalog.public_category_hits(p_locale text, p_ids uuid[], p_label_revisions integer[], p_covered_epoch bigint)
 * RETURNS jsonb`: keyed only, for the storefront fence statement. Of the presented Categories (each with the label
 * revision Search indexed) the ones public now with exactly that revision, in presented order, with their whole label,
 * and the start of the oldest source change after `p_covered_epoch` in epoch milliseconds.
 */
export const CATALOG_PUBLIC_CATEGORY_HITS_FUNCTION = '"catalog"."public_category_hits"';

/** The jsonb object of `public_category_hits`; null when the session names no Tenant. */
export const PublicCategoryHitsRowSchema = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ categoryId: CategoryIdSchema, label: LabelSchema })),
  incarnation: CatalogSearchIncarnationSchema,
  oldestImpactAt: Schema.OptionFromNullOr(Schema.Int),
  sourceEpoch: CatalogSearchEpochSchema,
});
export type PublicCategoryHitsRow = typeof PublicCategoryHitsRowSchema.Type;
