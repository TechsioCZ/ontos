import type { ScopedTransactionExecutor } from '@app/core-runtime';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisBelongsToTenant,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchCurrentnessResponse,
  CatalogSearchLocale,
  CatalogSearchTenantId,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { SQL } from 'drizzle-orm';
import { eq, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { productInventoryEpochs } from '../database/schema.ts';

/** The part of the scoped transaction the basis reads use: the installed scope and typed selects. */
export type CatalogSearchBasisExecutor = Pick<ScopedTransactionExecutor, 'scope' | 'select'>;

/**
 * Instant at which a basis is read. `CLOCK` is the untruncated database clock of the statement
 * itself (the live currentness verifier); a `DateTime.Utc` is a read instant captured once by
 * `captureCatalogSearchReadInstant` and shared with every fact statement of the same read.
 */
export type CatalogSearchBasisInstant = 'CLOCK' | DateTime.Utc;

const invalidSnapshotReason = 'INVALID_SNAPSHOT';

/** The owner basis could not be read; the live verifier answers it as `UNAVAILABLE`. */
export class CatalogSearchBasisUnavailable extends Schema.TaggedError<CatalogSearchBasisUnavailable>()(
  'CatalogSearchBasisUnavailable',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    reason: Schema.Literals([invalidSnapshotReason, 'SCOPE_MISMATCH', 'STORAGE']),
  },
) {}

const storage = (cause: unknown) => new CatalogSearchBasisUnavailable({ cause, reason: 'STORAGE' });
const invalidSnapshot = (cause?: unknown) =>
  new CatalogSearchBasisUnavailable(
    cause === undefined ? { reason: invalidSnapshotReason } : { cause, reason: invalidSnapshotReason },
  );
const strict = { onExcessProperty: 'error' } as const;

/** Drizzle has no relation-free one-row select; this anchor carries the instant capture. */
const instantAnchor = sql`(values (true)) as read_instant(present)`;

/**
 * Captures the read instant `T` of one fact read, once and in the database: the statement clock
 * truncated to milliseconds, so the `DateTime.Utc` it decodes to is the database value exactly.
 */
export const captureCatalogSearchReadInstant = Effect.fn('Catalog.captureCatalogSearchReadInstant')(
  function* captureCatalogSearchReadInstant(executor: CatalogSearchBasisExecutor) {
    const rows = yield* executor
      .select({
        instant: sql<string>`to_char(date_trunc('milliseconds', clock_timestamp()) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .from(instantAnchor)
      .pipe(Effect.mapError(storage));
    const [row] = rows;
    if (row === undefined || rows.length !== 1) {
      return yield* invalidSnapshot();
    }
    return yield* DateTime.make(row.instant).pipe(
      Option.filter((instant) => DateTime.formatIso(instant) === row.instant),
      Option.match({
        onNone: () => Effect.fail(invalidSnapshot()),
        onSome: (instant) => instant.pipe(DateTime.toUtc, Effect.succeed),
      }),
    );
  },
);

const instantSql = (at: CatalogSearchBasisInstant) =>
  at === 'CLOCK' ? sql`clock_timestamp()` : sql`${DateTime.formatIso(at)}::timestamptz`;

/** Basis projections for the owner function aliased as `basis` and the tenant-keyed inventory join. */
export const catalogSearchBasisColumns = (tenantId: string, at: SQL) => ({
  incarnation: sql<string>`basis.incarnation::text`,
  inventoryEpoch: sql<string>`coalesce(${productInventoryEpochs.epoch}, 0)::text`,
  nextBoundary: sql<
    string | null
  >`to_char("catalog"."search_source_next_boundary"(${tenantId}::uuid, ${at}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  sourceEpoch: sql<string>`basis.epoch::text`,
});

export const decodeCatalogSearchBasisRow = (
  {
    incarnation,
    inventoryEpoch,
    nextBoundary,
    sourceEpoch,
  }: {
    readonly incarnation: string;
    readonly inventoryEpoch: string;
    readonly nextBoundary: string | null;
    readonly sourceEpoch: string;
  },
  { locale, tenantId }: Pick<CatalogSearchBasis, 'locale' | 'tenantId'>,
): Effect.Effect<CatalogSearchBasis, CatalogSearchBasisUnavailable> => {
  const unbounded = { incarnation, inventoryEpoch, locale, schemaVersion: '1', sourceEpoch, tenantId };
  return Schema.decodeUnknownEffect(CatalogSearchBasisSchema)(
    nextBoundary === null ? unbounded : { ...unbounded, nextBoundary },
    strict,
  ).pipe(Effect.mapError(invalidSnapshot));
};

interface BasisRead {
  readonly at: CatalogSearchBasisInstant;
  readonly locale: CatalogSearchLocale;
  readonly tenantId: CatalogSearchTenantId;
}

/**
 * The owner's current basis of the scoped Tenant in ONE statement: incarnation and source epoch
 * from `catalog.search_source_basis()` (the constant epoch-zero incarnation
 * (`CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION`) at epoch zero for a Tenant without an epoch
 * row), the inventory epoch (zero without a row) and the nearest future-effective edge
 * after `at`, formatted to exactly microseconds in UTC. A missing basis row is unavailable, never a
 * default basis.
 */
export const readCatalogSearchBasis = Effect.fn('Catalog.readCatalogSearchBasis')(function* readCatalogSearchBasis(
  executor: CatalogSearchBasisExecutor,
  { at, locale, tenantId }: BasisRead,
) {
  if (executor.scope.tenantId !== tenantId) {
    return yield* new CatalogSearchBasisUnavailable({ reason: 'SCOPE_MISMATCH' });
  }
  const rows = yield* executor
    .select(catalogSearchBasisColumns(tenantId, instantSql(at)))
    .from(sql`"catalog"."search_source_basis"() as basis`)
    .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, tenantId))
    .pipe(Effect.mapError(storage));
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    return yield* invalidSnapshot();
  }
  return yield* decodeCatalogSearchBasisRow(row, { locale, tenantId });
});

const current: CatalogSearchCurrentnessResponse = { _tag: 'CURRENT' };
const stale: CatalogSearchCurrentnessResponse = { _tag: 'STALE' };
const unavailable: CatalogSearchCurrentnessResponse = { _tag: 'UNAVAILABLE' };

interface CurrentnessRead {
  readonly expectedBasis: CatalogSearchBasis;
  readonly tenantId: CatalogSearchTenantId;
}

/**
 * Live verifier: `CURRENT` iff the owner's basis read now, in one tenant-scoped statement, equals
 * the expected basis in incarnation, source epoch, inventory epoch and next boundary. The caller's
 * basis is compared with owner-attested stamps, never trusted on its own. A basis of another
 * Tenant is `STALE` without a query; any storage or scope failure is `UNAVAILABLE`.
 */
export const readCatalogSearchCurrentness = (
  executor: CatalogSearchBasisExecutor,
  { expectedBasis, tenantId }: CurrentnessRead,
): Effect.Effect<CatalogSearchCurrentnessResponse> =>
  catalogSearchBasisBelongsToTenant(expectedBasis, tenantId)
    ? readCatalogSearchBasis(executor, { at: 'CLOCK', locale: expectedBasis.locale, tenantId }).pipe(
        Effect.map((owner) => (sameCatalogSearchBasis(owner, expectedBasis) ? current : stale)),
        Effect.catchTag('CatalogSearchBasisUnavailable', () => Effect.succeed(unavailable)),
      )
    : Effect.succeed(stale);
