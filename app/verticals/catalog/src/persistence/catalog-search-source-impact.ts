import {
  CatalogSearchEpochSchema,
  CatalogSearchProductIdSchema,
  catalogSearchBasisBelongsToTenant,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CATALOG_SEARCH_KEYED_IMPACT_LIMIT,
  CatalogSearchImpactReceiptSchema,
} from '@app/catalog-selection-contracts/catalog-search-impact';
import type { CatalogSearchImpactSeq } from '@app/catalog-selection-contracts/catalog-search-impact';
import { CATALOG_SEARCH_PARSE_OPTIONS } from '@app/catalog-selection-contracts/catalog-search-member';
import type { CatalogSearchSourceResponse } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { eq, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';

import {
  productCategories,
  productCategoryAssignments,
  productInventoryEpochs,
  searchSourceImpacts,
} from '../database/schema.ts';
import { catalogSearchBasisColumns, decodeCatalogSearchBasisRow } from './catalog-search-currentness.ts';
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
    subtreeProductIds: Schema.OptionFromNullOr(Schema.Array(CatalogSearchProductIdSchema)),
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

/**
 * The Products assigned to a Category `roots` selects or to any Category below one, distinct and unordered. The ONE
 * subtree walk of Catalog's Search impact reads (IMPACT_SINCE and IMPACTED), the same walk as the Guest search
 * fence's catch-up drop list: it reads the subtree in the reader's snapshot, and a Product that left the subtree
 * after the marker, or a Category moved out of it, wrote a later ledger entry of its own. `roots` is a query of
 * Category ids and may refer to the enclosing statement.
 */
export const categorySubtreeProductIds = (tenantId: string, roots: SQL) => sql`with recursive subtree(category_id) as (
        ${roots}
        union
        select c.category_id from ${productCategories} c
        join subtree s on c.tenant_id = ${tenantId}::uuid and c.parent_category_id = s.category_id
      )
      select distinct a.product_id from ${productCategoryAssignments} a
      where a.tenant_id = ${tenantId}::uuid and a.category_id in (select s.category_id from subtree s)`;

/** The subtree Products of the Category a ledger row `l` names, ascending, at most one more than the keyed limit. */
const categorySubtreeProducts = (tenantId: string) => sql`select to_jsonb(array(
        select p.product_id from (${categorySubtreeProductIds(tenantId, sql`select l.shared_id`)}) p
        order by p.product_id limit ${CATALOG_SEARCH_KEYED_IMPACT_LIMIT + 1}
      )::text[])`;

const ledgerStatement = (tenantId: string, { afterImpactSeq, basis, limit }: CatalogSearchImpactsRead) => {
  const { incarnation, inventoryEpoch, nextBoundary, sourceEpoch } = catalogSearchBasisColumns(
    tenantId,
    sql`read_instant.at`,
  );
  return {
    crossed:
      basis.nextBoundary === undefined
        ? sql<boolean>`false`
        : sql<boolean>`${basis.nextBoundary}::text collate "C" <= to_char(read_instant.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    incarnation,
    inventoryEpoch,
    // Settled rows only: a pending row has no epoch. Settlement reassigns positions in commit order and
    // epochs never decrease along them, so the rows above the start epoch form a suffix of the ledger.
    // A shared marker keyed by a Category also carries the Products assigned anywhere in its subtree in this
    // snapshot, one more than the keyed limit at most, so the reader can tell a bounded set from an unbounded one.
    ledger: sql<unknown>`coalesce((
    select jsonb_agg(jsonb_build_object(
      'epoch', l.epoch::text, 'impactSeq', l.impact_seq::text, 'kind', l.impact_kind, 'productId', l.product_id
    ) || case when l.impact_kind = 'SHARED_FAMILY' then jsonb_build_object('subtreeProductIds',
      case when l.shared_kind = 'CATEGORY' then (${categorySubtreeProducts(tenantId)}) end
    ) else '{}'::jsonb end order by l.impact_seq)
    from (
      select i.epoch, i.impact_seq, i.impact_kind, i.product_id, i.shared_kind, i.shared_id from ${searchSourceImpacts} i
      where i.tenant_id = ${tenantId}::uuid and i.epoch is not null and i.epoch > ${basis.sourceEpoch}::bigint
        and i.impact_seq > ${afterImpactSeq}::bigint
      order by i.impact_seq limit ${limit + 1}
    ) l
  ), '[]'::jsonb)`,
    nextBoundary,
    positionSettled: sql<boolean>`(${afterImpactSeq}::bigint = 0 or exists (
    select 1 from ${searchSourceImpacts} p
    where p.tenant_id = ${tenantId}::uuid and p.impact_seq = ${afterImpactSeq}::bigint and p.epoch is not null
  ))`,
    sourceEpoch,
  };
};

const currentBasisOf = (
  { incarnation, inventoryEpoch, nextBoundary, sourceEpoch }: LedgerRow,
  start: CatalogSearchBasis,
) =>
  decodeCatalogSearchBasisRow(
    { incarnation, inventoryEpoch, nextBoundary: Option.getOrNull(nextBoundary), sourceEpoch },
    start,
  ).pipe(Effect.mapError(impactsUnavailable));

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

const productRefOf = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.product',
  tenantId,
});

/**
 * The receipt entries of the delivered rows, in ledger order. A Category marker whose subtree Products fit the
 * receipt's remaining keyed budget names them; any other shared marker, or one past the budget, stays unbounded.
 */
const impactsOf = (entries: readonly LedgerEntry[], tenantId: string) => {
  let budget = CATALOG_SEARCH_KEYED_IMPACT_LIMIT;
  return entries.map((entry) => {
    const stamp = { impactSeq: entry.impactSeq, sourceEpoch: entry.epoch };
    if (entry.kind === productKind) {
      return { _tag: productKind, ...stamp, productRef: productRefOf(tenantId, entry.productId) } as const;
    }
    const named = Option.getOrUndefined(entry.subtreeProductIds);
    if (named === undefined || named.length > budget) {
      return { _tag: entry.kind, ...stamp } as const;
    }
    budget -= named.length;
    return {
      _tag: 'SHARED_KEYED',
      ...stamp,
      productRefs: named.map((resourceId) => productRefOf(tenantId, resourceId)),
    } as const;
  });
};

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
      impacts: impactsOf(delivered, tenantId),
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
