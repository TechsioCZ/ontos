import {
  CatalogSearchBasisSchema,
  CatalogSearchProductIdSchema,
  catalogSearchBasisBelongsToTenant,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { DISCOVERY_IMPACTED_PRODUCT_LIMIT } from '@app/catalog-selection-contracts/discovery-classifications-contract';
import type {
  DiscoveryClassificationsResponse,
  DiscoveryCoverRequest,
  DiscoveryImpactedRequest,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { productInventoryEpochs, products, searchSourceImpacts } from '../database/schema.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';

const strict = { onExcessProperty: 'error' } as const;
const stale: DiscoveryClassificationsResponse = { _tag: 'STALE' };
const unavailable: DiscoveryClassificationsResponse = { _tag: 'UNAVAILABLE' };
const rebuild: DiscoveryClassificationsResponse = { _tag: 'REBUILD' };

/** The verdict statement failed or returned no exact owner snapshot; the answer is UNAVAILABLE. */
class DiscoveryOwnerEvidenceUnavailable extends Schema.TaggedError<DiscoveryOwnerEvidenceUnavailable>()(
  'DiscoveryOwnerEvidenceUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}

const ownerEvidenceUnavailable = (cause: unknown) => new DiscoveryOwnerEvidenceUnavailable({ cause });

/**
 * The owner basis columns of `readCatalogSearchBasis`, read at the statement's own untruncated
 * clock (`read_instant.at`, evaluated once), so the verdict and the basis share one snapshot.
 */
const basisColumns = (tenantId: string) => ({
  incarnation: sql<string>`basis.incarnation::text`,
  inventoryEpoch: sql<string>`coalesce(${productInventoryEpochs.epoch}, 0)::text`,
  nextBoundary: sql<
    string | null
  >`to_char("catalog"."search_source_next_boundary"(${tenantId}::uuid, read_instant.at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  sourceEpoch: sql<string>`basis.epoch::text`,
});

const basisSource = sql`"catalog"."search_source_basis"() as basis cross join (select clock_timestamp() as at) as read_instant`;

/** The ONE verdict statement: the owner basis of the scoped Tenant plus the verdict columns. */
const readVerdictRow = (executor: CatalogSearchBasisExecutor, tenantId: string, fields: Record<string, SQL>) =>
  executor
    .select({ ...basisColumns(tenantId), ...fields })
    .from(basisSource)
    .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, tenantId))
    .pipe(
      Effect.mapError(ownerEvidenceUnavailable),
      Effect.flatMap((rows) => {
        const [row] = rows;
        return row === undefined || rows.length !== 1
          ? Effect.fail(new DiscoveryOwnerEvidenceUnavailable({}))
          : Effect.succeed(row);
      }),
    );

const ownerBasisRow = {
  incarnation: Schema.String,
  inventoryEpoch: Schema.String,
  nextBoundary: Schema.OptionFromNullOr(Schema.String),
  sourceEpoch: Schema.String,
};

interface OwnerBasisRow {
  readonly incarnation: string;
  readonly inventoryEpoch: string;
  readonly nextBoundary: Option.Option<string>;
  readonly sourceEpoch: string;
}

/** The owner's current basis as `readCatalogSearchBasis` spells it, for the expected locale. */
const ownerBasis = (
  { incarnation, inventoryEpoch, nextBoundary, sourceEpoch }: OwnerBasisRow,
  expected: CatalogSearchBasis,
) => {
  const unbounded = {
    incarnation,
    inventoryEpoch,
    locale: expected.locale,
    schemaVersion: '1',
    sourceEpoch,
    tenantId: expected.tenantId,
  };
  return Schema.decodeUnknownEffect(CatalogSearchBasisSchema)(
    Option.match(nextBoundary, { onNone: () => unbounded, onSome: (edge) => ({ ...unbounded, nextBoundary: edge }) }),
    strict,
  ).pipe(Effect.mapError(ownerEvidenceUnavailable));
};

const CoverRowSchema = Schema.Struct({ ...ownerBasisRow, behind: Schema.Boolean, listed: Schema.Boolean });

/**
 * COVER (decision 7b): verifies one Catalog PAGE as Search staged it, in ONE statement that reads
 * the owner basis and the Tenant's Product identities in the same snapshot. `COVERED` iff the basis
 * is current, the identities behind the interval start up to `throughProductId` are exactly the
 * requested refs, and `terminal` equals whether no Product lies behind the interval. Every Product
 * identity counts, whatever its lifecycle, as the inventory enumerates them. The statement returns
 * two verdict booleans and the basis stamps, never a Product column; the answer carries no field.
 */
export const verifyDiscoveryCover = (
  executor: CatalogSearchBasisExecutor,
  { basis, interval, productRefs, terminal }: DiscoveryCoverRequest,
): Effect.Effect<DiscoveryClassificationsResponse> => {
  const { tenantId } = executor.scope;
  if (!catalogSearchBasisBelongsToTenant(basis, tenantId)) {
    return Effect.succeed(stale);
  }
  const ids = productRefs.map(({ resourceId }) => resourceId);
  const start = 'afterProductId' in interval ? interval.afterProductId : undefined;
  const behindStart = start === undefined ? sql`` : sql` and p.product_id > ${start}::uuid`;
  const edge = interval.throughProductId ?? start;
  const listed =
    interval.throughProductId === undefined
      ? sql<boolean>`true`
      : sql<boolean>`array(
          select p.product_id from ${products} p
          where p.tenant_id = ${tenantId}::uuid${behindStart} and p.product_id <= ${interval.throughProductId}::uuid
          order by p.product_id limit ${ids.length + 1}
        ) = ${sql.param(ids)}::uuid[]`;
  const behind = sql<boolean>`exists(
    select 1 from ${products} p
    where p.tenant_id = ${tenantId}::uuid${edge === undefined ? sql`` : sql` and p.product_id > ${edge}::uuid`}
  )`;
  return Effect.gen(function* cover() {
    const row = yield* readVerdictRow(executor, tenantId, { behind, listed }).pipe(
      Effect.flatMap((raw) =>
        Schema.decodeUnknownEffect(CoverRowSchema)(raw, strict).pipe(Effect.mapError(ownerEvidenceUnavailable)),
      ),
    );
    const owner = yield* ownerBasis(row, basis);
    if (!sameCatalogSearchBasis(owner, basis)) {
      return stale;
    }
    const answer: DiscoveryClassificationsResponse =
      row.listed && row.behind !== terminal ? { _tag: 'COVERED' } : { _tag: 'NOT_COVERED' };
    return answer;
  }).pipe(Effect.catchTag('DiscoveryOwnerEvidenceUnavailable', () => Effect.succeed(unavailable)));
};

const ImpactedRowSchema = Schema.Struct({
  ...ownerBasisRow,
  crossed: Schema.Boolean,
  productIds: Schema.Array(CatalogSearchProductIdSchema),
  shared: Schema.Boolean,
});

const above = (left: string, right: string): boolean => BigInt(left) > BigInt(right);

/** The two bases do not form one forward range of the same counters, Tenant and locale. */
const breaksRange = (previous: CatalogSearchBasis, basis: CatalogSearchBasis): boolean =>
  previous.tenantId !== basis.tenantId ||
  previous.locale !== basis.locale ||
  previous.incarnation !== basis.incarnation ||
  above(previous.sourceEpoch, basis.sourceEpoch) ||
  above(previous.inventoryEpoch, basis.inventoryEpoch);

/**
 * IMPACTED (decision 7c): the complete changed set of one catch-up, in ONE statement that reads the
 * owner basis and the settled ledger in the same snapshot: the distinct Products named by PRODUCT
 * impacts with epoch in `(previousBasis.sourceEpoch, basis.sourceEpoch]`, ascending. `STALE` when
 * `basis` is not current. `REBUILD` when the range holds a SHARED_FAMILY impact, the previous basis
 * has another Tenant, locale or incarnation, a source or inventory epoch above `basis`, a boundary
 * that is present and not after the read instant, or when more than 1000 Products changed.
 */
export const readDiscoveryImpacted = (
  executor: CatalogSearchBasisExecutor,
  { basis, previousBasis }: DiscoveryImpactedRequest,
): Effect.Effect<DiscoveryClassificationsResponse> => {
  const { tenantId } = executor.scope;
  if (!catalogSearchBasisBelongsToTenant(basis, tenantId)) {
    return Effect.succeed(stale);
  }
  const range = sql`i.tenant_id = ${tenantId}::uuid
    and i.epoch > ${previousBasis.sourceEpoch}::bigint and i.epoch <= ${basis.sourceEpoch}::bigint`;
  const crossed =
    previousBasis.nextBoundary === undefined
      ? sql<boolean>`false`
      : sql<boolean>`${previousBasis.nextBoundary}::timestamptz <= read_instant.at`;
  const productIds = sql<readonly string[]>`array(
    select distinct i.product_id from ${searchSourceImpacts} i
    where ${range} and i.impact_kind = 'PRODUCT'
    order by i.product_id limit ${DISCOVERY_IMPACTED_PRODUCT_LIMIT + 1}
  )::text[]`;
  const shared = sql<boolean>`exists(
    select 1 from ${searchSourceImpacts} i where ${range} and i.impact_kind = 'SHARED_FAMILY'
  )`;
  return Effect.gen(function* impacted() {
    const row = yield* readVerdictRow(executor, tenantId, { crossed, productIds, shared }).pipe(
      Effect.flatMap((raw) =>
        Schema.decodeUnknownEffect(ImpactedRowSchema)(raw, strict).pipe(Effect.mapError(ownerEvidenceUnavailable)),
      ),
    );
    const owner = yield* ownerBasis(row, basis);
    if (!sameCatalogSearchBasis(owner, basis)) {
      return stale;
    }
    if (
      breaksRange(previousBasis, basis) ||
      row.crossed ||
      row.shared ||
      row.productIds.length > DISCOVERY_IMPACTED_PRODUCT_LIMIT
    ) {
      return rebuild;
    }
    const answer: DiscoveryClassificationsResponse = {
      _tag: 'IMPACTED',
      productRefs: row.productIds.map((resourceId) => ({
        moduleId: 'commerce.catalog',
        resourceId,
        resourceType: 'commerce.catalog.product',
        tenantId,
      })),
    };
    return answer;
  }).pipe(Effect.catchTag('DiscoveryOwnerEvidenceUnavailable', () => Effect.succeed(unavailable)));
};
