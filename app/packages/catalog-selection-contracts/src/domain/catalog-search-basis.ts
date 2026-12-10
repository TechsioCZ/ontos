import { Data, DateTime, Match, Option, Result, Schema } from 'effect';

import { ProductRefSchema } from '../resources/product.ts';
import { StoredCatalogLocaleSchema } from './product-current.ts';

/** Largest number of Product identities one build page may name and of entries one impact receipt carries. */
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

/**
 * Identity of one life of the tenant's epoch counters. A restore allocates a new incarnation, so
 * a counter value that repeats after a restore never compares equal to the earlier one.
 */
export const CatalogSearchIncarnationSchema = Schema.String.check(Schema.isUUID(), canonicalIdentity);
export type CatalogSearchIncarnation = typeof CatalogSearchIncarnationSchema.Type;

/** `YYYY-MM-DDTHH:MM:SS.ffffffZ`: the millisecond ISO spelling with three more fraction digits. */
const MICROSECOND_SPELLING_LENGTH = 27;
const MILLISECOND_PREFIX_LENGTH = 23;

const isMicrosecondUtcSpelling = (value: string): boolean => {
  const millisecondSpelling = `${value.slice(0, MILLISECOND_PREFIX_LENGTH)}Z`;
  return (
    value.length === MICROSECOND_SPELLING_LENGTH &&
    value.endsWith('Z') &&
    /^\d{3}$/u.test(value.slice(MILLISECOND_PREFIX_LENGTH, -1)) &&
    Option.match(DateTime.make(millisecondSpelling), {
      onNone: () => false,
      onSome: (instant) => DateTime.formatIso(instant) === millisecondSpelling,
    })
  );
};

/**
 * Next future-effective edge of the Tenant's source facts: a UTC instant in exactly microsecond
 * spelling, as PostgreSQL renders it with
 * `to_char(<boundary> at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`. It stays text because
 * `DateTime.Utc` holds milliseconds only and the boundary is compared and stamped to the
 * microsecond; the calendar part is decoded through `DateTime` and must spell itself back exactly.
 * One spelling only, so text equality is instant equality.
 */
export const CatalogSearchBoundarySchema = Schema.String.check(
  Schema.makeFilter(
    (value: string) => isMicrosecondUtcSpelling(value) || 'A boundary must be a UTC instant in microsecond spelling',
  ),
);
export type CatalogSearchBoundary = typeof CatalogSearchBoundarySchema.Type;

/**
 * Everything in Catalog that can influence a discovery answer of one Tenant and locale. Catalog
 * advances `sourceEpoch` in the same commit as every indexed fact, including the public profile
 * (grant, label and unit-binding heads), and `inventoryEpoch` with every inventory change.
 * `nextBoundary` is the owner's next future-effective edge at the read instant, absent when no
 * source row has one. Two equal bases observed at `T1 < T2` therefore prove that no source fact was
 * written and that no effective edge lies in `(T1, T2]`. The Tenant is a binding checked against
 * the verified scope; it never chooses database scope.
 */
export const CatalogSearchBasisSchema = Schema.Struct({
  incarnation: CatalogSearchIncarnationSchema,
  inventoryEpoch: CatalogSearchEpochSchema,
  locale: CatalogSearchLocaleSchema,
  nextBoundary: Schema.optionalKey(CatalogSearchBoundarySchema),
  schemaVersion: Schema.Literal('1'),
  sourceEpoch: CatalogSearchEpochSchema,
  tenantId: CatalogSearchTenantIdSchema,
});
export type CatalogSearchBasis = typeof CatalogSearchBasisSchema.Type;

interface BasisIdentity {
  readonly incarnation: string;
  readonly inventoryEpoch: string;
  readonly locale: string;
  readonly nextBoundary?: string;
  readonly schemaVersion: string;
  readonly sourceEpoch: string;
  readonly tenantId: string;
}

/**
 * Two bases are the same only when every stamp, the boundary, the locale and the Tenant are
 * identical. An absent boundary equals only an absent boundary.
 */
export const sameCatalogSearchBasis = (left: BasisIdentity, right: BasisIdentity): boolean =>
  left.incarnation === right.incarnation &&
  left.inventoryEpoch === right.inventoryEpoch &&
  left.locale === right.locale &&
  left.nextBoundary === right.nextBoundary &&
  left.schemaVersion === right.schemaVersion &&
  left.sourceEpoch === right.sourceEpoch &&
  left.tenantId === right.tenantId;

const STAMP_VERSION = 'v1';
const STAMP_SEPARATOR = '|';
const STAMP_ABSENT_BOUNDARY = '-';
const STAMP_PART_COUNT = 7;

/**
 * THE text of a Catalog basis outside Catalog:
 * `v1|<tenantId>|<incarnation>|<inventoryEpoch>|<sourceEpoch>|<nextBoundary or ->|<locale>`.
 * No other encoding of a basis exists.
 */
export const catalogSearchBasisStamp = (basis: CatalogSearchBasis): string =>
  [
    STAMP_VERSION,
    basis.tenantId,
    basis.incarnation,
    basis.inventoryEpoch,
    basis.sourceEpoch,
    basis.nextBoundary ?? STAMP_ABSENT_BOUNDARY,
    basis.locale,
  ].join(STAMP_SEPARATOR);

/** A text that is not the exact stamp of a basis. */
export class CatalogSearchBasisStampInvalid extends Data.TaggedError('CatalogSearchBasisStampInvalid')<{
  readonly reason: string;
}> {}

const decodeStampedBasis = Schema.decodeUnknownResult(CatalogSearchBasisSchema, { onExcessProperty: 'error' });

const invalidStamp = (reason: string): CatalogSearchBasisStampInvalid => new CatalogSearchBasisStampInvalid({ reason });

/** Strict inverse of `catalogSearchBasisStamp`: any other spelling is rejected. */
export const parseCatalogSearchBasisStamp = (
  text: string,
): Result.Result<CatalogSearchBasis, CatalogSearchBasisStampInvalid> => {
  const parts = text.split(STAMP_SEPARATOR);
  const [version, tenantId, incarnation, inventoryEpoch, sourceEpoch, boundary, locale] = parts;
  const unbounded = { incarnation, inventoryEpoch, locale, schemaVersion: '1', sourceEpoch, tenantId };
  const candidate = boundary === STAMP_ABSENT_BOUNDARY ? unbounded : { ...unbounded, nextBoundary: boundary };
  return parts.length === STAMP_PART_COUNT && version === STAMP_VERSION
    ? decodeStampedBasis(candidate).pipe(
        Result.mapError(() => invalidStamp('A stamp part is not a canonical basis value')),
        Result.filterOrFail(
          (basis) => catalogSearchBasisStamp(basis) === text,
          () => invalidStamp('A stamp must be the exact spelling of its basis'),
        ),
      )
    : Result.fail(invalidStamp('A stamp must have the v1 version and seven parts'));
};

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

/**
 * Request of the live verifier: the basis the caller's answer was built on. It names no Product;
 * the owner compares the whole current basis with it.
 */
export const CatalogSearchCurrentnessRequestSchema = Schema.Struct({
  expectedBasis: CatalogSearchBasisSchema,
});
export type CatalogSearchCurrentnessRequest = typeof CatalogSearchCurrentnessRequestSchema.Type;

/**
 * Answer of the live verifier: a verdict only, true as of the snapshot of the statement that
 * produced it. It carries no document, no Product identity, no inventory, no instant and no reason.
 */
export const CatalogSearchCurrentnessResponseSchema = Schema.Union([
  Schema.TaggedStruct('CURRENT', {}),
  Schema.TaggedStruct('STALE', {}),
  Schema.TaggedStruct('UNAVAILABLE', {}),
]);
export type CatalogSearchCurrentnessResponse = typeof CatalogSearchCurrentnessResponseSchema.Type;
