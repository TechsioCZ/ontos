import { Match, Schema } from 'effect';

import { ProductRefSchema } from '../resources/product.ts';
import { CatalogRevisionInstantSchema } from './catalog-resource-reference.ts';
import { StoredCatalogLocaleSchema } from './product-current.ts';

/** Largest number of Product identities one build page or one currentness check may name. */
export const CATALOG_SEARCH_REF_LIMIT = 30;

const counter = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u),
  Schema.makeFilter(
    (value) => value.length < 19 || value <= '9223372036854775807' || 'Counter exceeds PostgreSQL bigint',
  ),
);

const isCanonicalIdentity = (value: string): boolean => value === value.toLowerCase();

/**
 * PostgreSQL treats both hex cases as one uuid. These contracts compare and order identities as
 * text, so they accept only the lowercase spelling PostgreSQL itself emits; text order then equals
 * uuid order and text equality equals uuid equality.
 */
const canonicalIdentity = Schema.makeFilter(
  (value: string) => isCanonicalIdentity(value) || 'An identity must use the lowercase uuid spelling',
);

/** Tenant binding of a discovery basis, in canonical spelling. */
export const CatalogSearchTenantIdSchema = ProductRefSchema.fields.tenantId.check(canonicalIdentity);
export type CatalogSearchTenantId = typeof CatalogSearchTenantIdSchema.Type;

/** Product identity that an interval, a cursor or a uniqueness rule compares, in canonical spelling. */
export const CatalogSearchProductIdSchema = ProductRefSchema.fields.resourceId.check(canonicalIdentity);
export type CatalogSearchProductId = typeof CatalogSearchProductIdSchema.Type;

/** Product reference whose Tenant and Product identity are both in canonical spelling. */
export const CatalogSearchProductRefSchema = Schema.Struct({
  ...ProductRefSchema.fields,
  resourceId: CatalogSearchProductIdSchema,
  tenantId: CatalogSearchTenantIdSchema,
});
export type CatalogSearchProductRef = typeof CatalogSearchProductRefSchema.Type;

const canonicalLocaleMessage = 'A basis locale must be a canonical locale tag';

/**
 * Locale a discovery basis is requested and attested for. Unlike a stored historical label it
 * follows Catalog's rule for new locale input: the canonical tag spelling only.
 */
export const CatalogSearchLocaleSchema = StoredCatalogLocaleSchema.check(
  Schema.makeFilter((locale) => {
    try {
      return Intl.getCanonicalLocales(locale)[0] === locale || canonicalLocaleMessage;
    } catch {
      return canonicalLocaleMessage;
    }
  }),
);
export type CatalogSearchLocale = typeof CatalogSearchLocaleSchema.Type;

/** Owner-issued monotonic counter, carried as a decimal string because it is a PostgreSQL bigint. */
export const CatalogSearchEpochSchema = counter;
export type CatalogSearchEpoch = typeof CatalogSearchEpochSchema.Type;

/** Revision of the deny-by-default public discovery profile (grants, labels, unit bindings). */
export const CatalogSearchPublicProfileRevisionSchema = counter;
export type CatalogSearchPublicProfileRevision = typeof CatalogSearchPublicProfileRevisionSchema.Type;

/**
 * Identity of one life of the tenant's epoch counters. A restore allocates a new incarnation, so
 * a counter value that repeats after a restore never compares equal to the earlier one.
 */
export const CatalogSearchIncarnationSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity);
export type CatalogSearchIncarnation = typeof CatalogSearchIncarnationSchema.Type;

/** Owner digest of one indexed Product document: lowercase SHA-256 hex, never blank. */
export const CatalogSearchMemberDigestSchema = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export type CatalogSearchMemberDigest = typeof CatalogSearchMemberDigestSchema.Type;

/**
 * Everything in Catalog that can influence a discovery answer of one Tenant and locale. Catalog
 * advances `sourceEpoch` in the same commit as every indexed fact, so equality of two bases proves
 * that no indexed fact changed between them. The Tenant is a binding checked against the verified
 * scope; it never chooses database scope.
 */
export const CatalogSearchBasisSchema = Schema.Struct({
  incarnation: CatalogSearchIncarnationSchema,
  inventoryEpoch: CatalogSearchEpochSchema,
  locale: CatalogSearchLocaleSchema,
  publicProfile: CatalogSearchPublicProfileRevisionSchema,
  schemaVersion: Schema.Literal('1'),
  sourceEpoch: CatalogSearchEpochSchema,
  tenantId: CatalogSearchTenantIdSchema,
});
export type CatalogSearchBasis = typeof CatalogSearchBasisSchema.Type;

interface BasisIdentity {
  readonly incarnation: string;
  readonly inventoryEpoch: string;
  readonly locale: string;
  readonly publicProfile: string;
  readonly schemaVersion: string;
  readonly sourceEpoch: string;
  readonly tenantId: string;
}

/** Two bases are the same only when every stamp, the locale and the Tenant are identical. */
export const sameCatalogSearchBasis = (left: BasisIdentity, right: BasisIdentity): boolean =>
  left.incarnation === right.incarnation &&
  left.inventoryEpoch === right.inventoryEpoch &&
  left.locale === right.locale &&
  left.publicProfile === right.publicProfile &&
  left.schemaVersion === right.schemaVersion &&
  left.sourceEpoch === right.sourceEpoch &&
  left.tenantId === right.tenantId;

/** The owner compares a caller's basis with the verified scope before using any of its stamps. */
export const catalogSearchBasisBelongsToTenant = (basis: Pick<BasisIdentity, 'tenantId'>, tenantId: string): boolean =>
  basis.tenantId === tenantId;

/** Continuation of an enumeration: the last Product already covered on one exact basis. */
export const CatalogSearchCursorSchema = Schema.Struct({
  afterProductId: CatalogSearchProductIdSchema,
  basis: CatalogSearchBasisSchema,
});
export type CatalogSearchCursor = typeof CatalogSearchCursorSchema.Type;

const throughProductId = Schema.optionalKey(CatalogSearchProductIdSchema);

/**
 * The identity interval a page attests, in ascending Product id order. `throughProductId` is
 * absent only when the interval holds no Product. An interval is a statement about coverage and
 * is present on every page, including an empty terminal one.
 */
export const CatalogSearchIntervalSchema = Schema.Union([
  Schema.TaggedStruct('ROOT', { throughProductId }),
  Schema.TaggedStruct('AFTER', { afterProductId: CatalogSearchProductIdSchema, throughProductId }).check(
    Schema.makeFilter((value) =>
      value.throughProductId === undefined || value.afterProductId < value.throughProductId
        ? undefined
        : 'An interval must end after the Product it starts behind',
    ),
  ),
]);
export type CatalogSearchInterval = typeof CatalogSearchIntervalSchema.Type;

/** Whether the enumeration continues. A terminal page proves the suffix only on its own basis. */
export const CatalogSearchPositionSchema = Schema.Union([
  Schema.TaggedStruct('MORE', { cursor: CatalogSearchCursorSchema }),
  Schema.TaggedStruct('SUFFIX_EXHAUSTED', {}),
]);
export type CatalogSearchPosition = typeof CatalogSearchPositionSchema.Type;

interface PageCoverage {
  readonly basis: BasisIdentity;
  readonly interval: { readonly throughProductId?: string };
  readonly position: CatalogSearchPosition;
}

const continuesFromInterval = (page: PageCoverage): boolean =>
  Match.value(page.position).pipe(
    Match.tag(
      'MORE',
      ({ cursor }) =>
        sameCatalogSearchBasis(cursor.basis, page.basis) && cursor.afterProductId === page.interval.throughProductId,
    ),
    Match.tag('SUFFIX_EXHAUSTED', () => true),
    Match.exhaustive,
  );

/**
 * Coverage part of a build page. The basis and the interval are mandatory even when the page has
 * no row, and a continuation must resume on the same basis exactly where the interval ends.
 */
export const CatalogSearchPageCoverageSchema = Schema.Struct({
  basis: CatalogSearchBasisSchema,
  interval: CatalogSearchIntervalSchema,
  position: CatalogSearchPositionSchema,
}).check(
  Schema.makeFilter((value) =>
    continuesFromInterval(value)
      ? undefined
      : 'A continuation must resume on the page basis at the end of the page interval',
  ),
);
export type CatalogSearchPageCoverage = typeof CatalogSearchPageCoverageSchema.Type;

/** The caller's basis is no longer current; enumeration starts again from the root on this one. */
export const CatalogSearchRestartSchema = Schema.TaggedStruct('RESTART', { currentBasis: CatalogSearchBasisSchema });
export type CatalogSearchRestart = typeof CatalogSearchRestartSchema.Type;

/** One page member whose indexed document must still be the owner's current document. */
export const CatalogSearchCurrentnessMemberSchema = Schema.Struct({
  docDigest: CatalogSearchMemberDigestSchema,
  productRef: CatalogSearchProductRefSchema,
});
export type CatalogSearchCurrentnessMember = typeof CatalogSearchCurrentnessMemberSchema.Type;

interface CurrentnessIdentity {
  readonly expectedBasis: { readonly tenantId: string };
  readonly products: readonly { readonly productRef: { readonly resourceId: string; readonly tenantId: string } }[];
}

const namesOnlyBasisTenant = (request: CurrentnessIdentity): boolean =>
  request.products.every(({ productRef }) => productRef.tenantId === request.expectedBasis.tenantId);

const namesEachProductOnce = (request: CurrentnessIdentity): boolean =>
  new Set(request.products.map(({ productRef }) => productRef.resourceId)).size === request.products.length;

/**
 * Request of the live verifier. The basis is always checked, so zero Products is a legal request:
 * a zero-hit or aggregate answer is released only on a current basis as well.
 */
export const CatalogSearchCurrentnessRequestSchema = Schema.Struct({
  expectedBasis: CatalogSearchBasisSchema,
  products: Schema.Array(CatalogSearchCurrentnessMemberSchema).check(Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT)),
}).check(
  Schema.makeFilter((value) =>
    namesOnlyBasisTenant(value) ? undefined : 'Every Product must belong to the Tenant of the expected basis',
  ),
  Schema.makeFilter((value) => (namesEachProductOnce(value) ? undefined : 'A Product may be named only once')),
);
export type CatalogSearchCurrentnessRequest = typeof CatalogSearchCurrentnessRequestSchema.Type;

/** Both accepted spellings of one instant, brought to millisecond precision so text order is time order. */
const millisecondInstant = (instant: string): string =>
  instant.length === 20 ? instant.replace(/Z$/u, '.000Z') : instant;

/** Bounded period for which the owner attests the checked basis; it ends at the next known boundary. */
export const CatalogSearchValiditySchema = Schema.Struct({
  validFrom: CatalogRevisionInstantSchema,
  validUntil: CatalogRevisionInstantSchema,
}).check(
  Schema.makeFilter((value) =>
    millisecondInstant(value.validFrom) < millisecondInstant(value.validUntil)
      ? undefined
      : 'A validity interval must end after it starts',
  ),
);
export type CatalogSearchValidity = typeof CatalogSearchValiditySchema.Type;

/**
 * Answer of the live verifier: a verdict and, when current, its validity interval. It carries no
 * document, no Product identity, no inventory and no reason.
 */
export const CatalogSearchCurrentnessResponseSchema = Schema.Union([
  Schema.TaggedStruct('CURRENT', { validity: CatalogSearchValiditySchema }),
  Schema.TaggedStruct('STALE', {}),
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
export type CatalogSearchCurrentnessResponse = typeof CatalogSearchCurrentnessResponseSchema.Type;
