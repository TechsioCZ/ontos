import {
  CatalogSearchBasisSchema,
  CatalogSearchEpochSchema,
  CatalogSearchProductIdSchema,
  catalogSearchBasisBelongsToTenant,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchImpactReceiptSchema } from '@app/catalog-selection-contracts/catalog-search-impact';
import type { CatalogSearchImpactSeq } from '@app/catalog-selection-contracts/catalog-search-impact';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchSourceResponse } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { eq, sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import { productInventoryEpochs, searchSourceImpacts } from '../database/schema.ts';
import type { CatalogSearchBasisExecutor } from './catalog-search-currentness.ts';

const productKind = 'PRODUCT';
const unavailable: CatalogSearchSourceResponse = { _tag: 'UNAVAILABLE' };

/** The ledger statement failed or returned no exact owner snapshot; the answer is UNAVAILABLE. */
class CatalogSearchImpactsUnavailable extends Schema.TaggedError<CatalogSearchImpactsUnavailable>()(
  'CatalogSearchImpactsUnavailable',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}

const impactsUnavailable = (cause?: unknown) =>
  new CatalogSearchImpactsUnavailable(cause === undefined ? {} : { cause });

const LedgerEntrySchema = Schema.Union([
  Schema.Struct({
    epoch: CatalogSearchEpochSchema,
    impactSeq: CatalogSearchEpochSchema,
    kind: Schema.Literal(productKind),
    productId: CatalogSearchProductIdSchema,
  }),
  Schema.Struct({
    epoch: CatalogSearchEpochSchema,
    impactSeq: CatalogSearchEpochSchema,
    kind: Schema.Literal('SHARED_FAMILY'),
    productId: Schema.Null,
  }),
]);
type LedgerEntry = typeof LedgerEntrySchema.Type;

const LedgerRowSchema = Schema.Struct({
  crossed: Schema.Boolean,
  incarnation: Schema.String,
  inventoryEpoch: Schema.String,
  ledger: Schema.Array(LedgerEntrySchema),
  nextBoundary: Schema.OptionFromNullOr(Schema.String),
  positionSettled: Schema.Boolean,
  sourceEpoch: Schema.String,
});
type LedgerRow = typeof LedgerRowSchema.Type;

/** Read of one ledger traversal step; `basis` is the START basis of the traversal on every call. */
export interface CatalogSearchImpactsRead {
  readonly afterImpactSeq: CatalogSearchImpactSeq;
  readonly basis: CatalogSearchBasis;
  readonly limit: number;
}

/**
 * The read instant of decision 1, captured once inside the statement: the database clock truncated
 * to milliseconds. The boundary of the current basis and the crossed-edge test both use it.
 */
const instantSource = sql`"catalog"."search_source_basis"() as basis
  cross join (select date_trunc('milliseconds', clock_timestamp()) as at) as read_instant`;

const ledgerStatement = (tenantId: string, { afterImpactSeq, basis, limit }: CatalogSearchImpactsRead) => ({
  crossed:
    basis.nextBoundary === undefined
      ? sql<boolean>`false`
      : sql<boolean>`${basis.nextBoundary}::timestamptz <= read_instant.at`,
  incarnation: sql<string>`basis.incarnation::text`,
  inventoryEpoch: sql<string>`coalesce(${productInventoryEpochs.epoch}, 0)::text`,
  // Settled rows only: a pending row has no epoch. Settlement reassigns positions in commit order and
  // epochs never decrease along them, so the rows above the start epoch form a suffix of the ledger.
  ledger: sql<unknown>`coalesce((
    select jsonb_agg(jsonb_build_object(
      'epoch', l.epoch::text, 'impactSeq', l.impact_seq::text, 'kind', l.impact_kind, 'productId', l.product_id
    ) order by l.impact_seq)
    from (
      select i.epoch, i.impact_seq, i.impact_kind, i.product_id from ${searchSourceImpacts} i
      where i.tenant_id = ${tenantId}::uuid and i.epoch is not null and i.epoch > ${basis.sourceEpoch}::bigint
        and i.impact_seq > ${afterImpactSeq}::bigint
      order by i.impact_seq limit ${limit + 1}
    ) l
  ), '[]'::jsonb)`,
  nextBoundary: sql<
    string | null
  >`to_char("catalog"."search_source_next_boundary"(${tenantId}::uuid, read_instant.at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  positionSettled: sql<boolean>`(${afterImpactSeq}::bigint = 0 or exists (
    select 1 from ${searchSourceImpacts} p
    where p.tenant_id = ${tenantId}::uuid and p.impact_seq = ${afterImpactSeq}::bigint and p.epoch is not null
  ))`,
  sourceEpoch: sql<string>`basis.epoch::text`,
});

const currentBasisOf = (row: LedgerRow, start: CatalogSearchBasis) => {
  const unbounded = {
    incarnation: row.incarnation,
    inventoryEpoch: row.inventoryEpoch,
    locale: start.locale,
    schemaVersion: '1',
    sourceEpoch: row.sourceEpoch,
    tenantId: start.tenantId,
  };
  return Schema.decodeUnknownEffect(CatalogSearchBasisSchema)(
    Option.match(row.nextBoundary, {
      onNone: () => unbounded,
      onSome: (edge) => ({ ...unbounded, nextBoundary: edge }),
    }),
    CATALOG_SEARCH_PARSE_OPTIONS,
  ).pipe(Effect.mapError(impactsUnavailable));
};

const above = (left: string, right: string): boolean => BigInt(left) > BigInt(right);

/**
 * The start basis can no longer be caught up from the ledger: another life of the counters, a
 * counter the owner never reached, an effective edge crossed without a write (the ledger cannot
 * name the Products it touched), or a position that is not a settled row of this Tenant.
 */
const mustRestart = (row: LedgerRow, start: CatalogSearchBasis, current: CatalogSearchBasis): boolean =>
  current.incarnation !== start.incarnation ||
  above(start.sourceEpoch, current.sourceEpoch) ||
  above(start.inventoryEpoch, current.inventoryEpoch) ||
  row.crossed ||
  !row.positionSettled;

const impactOf = (entry: LedgerEntry, tenantId: string) =>
  entry.kind === productKind
    ? {
        _tag: productKind,
        impactSeq: entry.impactSeq,
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: entry.productId,
          resourceType: 'commerce.catalog.product',
          tenantId,
        },
        sourceEpoch: entry.epoch,
      }
    : { _tag: entry.kind, impactSeq: entry.impactSeq, sourceEpoch: entry.epoch };

/**
 * Catch-up read of decision 4 in ONE statement that reads the current basis (at the truncated read
 * instant) and the settled ledger in the same snapshot. `RESTART { currentBasis }` when the start
 * basis cannot be continued; otherwise `IMPACTS`: the settled rows above the start source epoch and
 * behind `afterImpactSeq`, in ledger order, at most `limit`, on the current basis. A start basis of
 * another Tenant is UNAVAILABLE without a statement; so is any storage failure.
 */
export const readCatalogSearchImpacts = (
  executor: CatalogSearchBasisExecutor,
  read: CatalogSearchImpactsRead,
): Effect.Effect<CatalogSearchSourceResponse> => {
  const { tenantId } = executor.scope;
  if (!catalogSearchBasisBelongsToTenant(read.basis, tenantId)) {
    return Effect.succeed(unavailable);
  }
  return Effect.gen(function* impacts() {
    const rows = yield* executor
      .select(ledgerStatement(tenantId, read))
      .from(instantSource)
      .leftJoin(productInventoryEpochs, eq(productInventoryEpochs.tenantId, tenantId))
      .pipe(Effect.mapError(impactsUnavailable));
    const [raw] = rows;
    if (raw === undefined || rows.length !== 1) {
      return yield* impactsUnavailable();
    }
    const row = yield* Schema.decodeUnknownEffect(LedgerRowSchema)(raw, CATALOG_SEARCH_PARSE_OPTIONS).pipe(
      Effect.mapError(impactsUnavailable),
    );
    const current = yield* currentBasisOf(row, read.basis);
    if (mustRestart(row, read.basis, current)) {
      const restart: CatalogSearchSourceResponse = { _tag: 'RESTART', currentBasis: current };
      return restart;
    }
    const delivered = row.ledger.slice(0, read.limit);
    const receipt = {
      _tag: 'IMPACTS',
      afterImpactSeq: read.afterImpactSeq,
      basis: current,
      impacts: delivered.map((entry) => impactOf(entry, tenantId)),
      position: { _tag: row.ledger.length > read.limit ? 'MORE' : 'WATERMARK_REACHED' },
      throughImpactSeq: delivered.at(-1)?.impactSeq ?? read.afterImpactSeq,
    };
    const decoded: CatalogSearchSourceResponse = yield* Schema.decodeUnknownEffect(CatalogSearchImpactReceiptSchema)(
      receipt,
      CATALOG_SEARCH_PARSE_OPTIONS,
    ).pipe(Effect.mapError(impactsUnavailable));
    return decoded;
  }).pipe(Effect.catchTag('CatalogSearchImpactsUnavailable', () => Effect.succeed(unavailable)));
};
