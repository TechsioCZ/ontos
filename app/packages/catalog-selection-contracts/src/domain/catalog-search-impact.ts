import { Match, Schema } from 'effect';

import {
  CATALOG_SEARCH_REF_LIMIT,
  CatalogSearchBasisSchema,
  CatalogSearchEpochSchema,
  CatalogSearchProductRefSchema,
} from './catalog-search-basis.ts';

/** Position in the tenant's ordered impact ledger; a PostgreSQL bigint carried as a decimal string. */
export const CatalogSearchImpactSeqSchema = CatalogSearchEpochSchema;
export type CatalogSearchImpactSeq = typeof CatalogSearchImpactSeqSchema.Type;

const impactStamp = {
  impactSeq: CatalogSearchImpactSeqSchema,
  sourceEpoch: CatalogSearchEpochSchema,
};

/**
 * The most Products one receipt names through `SHARED_KEYED` entries: the largest change set a consumer patches
 * by key instead of rebuilding. A keyed entry that would carry more answers `SHARED_FAMILY` instead.
 */
export const CATALOG_SEARCH_KEYED_IMPACT_LIMIT = 1000;

const KeyedProductRefsSchema = Schema.Array(CatalogSearchProductRefSchema).check(
  Schema.isMaxLength(CATALOG_SEARCH_KEYED_IMPACT_LIMIT),
);

/**
 * One ledger entry written in the same commit as the source change. `PRODUCT` names a Product whose
 * document may have changed (a moved fact names both the old and the new parent, as two entries).
 * `SHARED_KEYED` is a shared entity change (a Category's identity or public authority) together with
 * every Product currently under it, read in the receipt's snapshot, ascending and distinct: a Product
 * that left the entity after the change left it by a later ledger entry of its own. `SHARED_FAMILY` says
 * that a fact shared by an unknown or unbounded set of Products changed, so no bounded key set exists
 * and the consumer rebuilds.
 */
export const CatalogSearchImpactSchema = Schema.Union([
  Schema.TaggedStruct('PRODUCT', { ...impactStamp, productRef: CatalogSearchProductRefSchema }),
  Schema.TaggedStruct('SHARED_KEYED', { ...impactStamp, productRefs: KeyedProductRefsSchema }),
  Schema.TaggedStruct('SHARED_FAMILY', impactStamp),
]);
export type CatalogSearchImpact = typeof CatalogSearchImpactSchema.Type;

/** Whether the ledger holds more entries behind this receipt up to its basis. */
export const CatalogSearchImpactPositionSchema = Schema.Union([
  Schema.TaggedStruct('MORE', {}),
  Schema.TaggedStruct('WATERMARK_REACHED', {}),
]);
export type CatalogSearchImpactPosition = typeof CatalogSearchImpactPositionSchema.Type;

interface ReceiptOrder {
  readonly afterImpactSeq: string;
  readonly basis: { readonly sourceEpoch: string; readonly tenantId: string };
  readonly impacts: readonly CatalogSearchImpact[];
  readonly position: CatalogSearchImpactPosition;
  readonly throughImpactSeq: string;
}

const endsAtThrough = (receipt: ReceiptOrder): boolean => {
  const start = BigInt(receipt.afterImpactSeq);
  const seqs = receipt.impacts.map(({ impactSeq }) => BigInt(impactSeq));
  const previous = [start, ...seqs];
  return (
    seqs.every((seq, index) => (previous[index] ?? seq) < seq) &&
    (seqs.at(-1) ?? start) === BigInt(receipt.throughImpactSeq)
  );
};

const belongsToTenant = (impact: CatalogSearchImpact, tenantId: string): boolean =>
  Match.value(impact).pipe(
    Match.tag('PRODUCT', ({ productRef }) => productRef.tenantId === tenantId),
    Match.tag('SHARED_KEYED', ({ productRefs }) => productRefs.every((ref) => ref.tenantId === tenantId)),
    Match.tag('SHARED_FAMILY', () => true),
    Match.exhaustive,
  );

const staysInsideBasis = (receipt: ReceiptOrder): boolean =>
  receipt.impacts.every(
    (impact) =>
      BigInt(impact.sourceEpoch) <= BigInt(receipt.basis.sourceEpoch) &&
      belongsToTenant(impact, receipt.basis.tenantId),
  );

const keyedRefsOf = (impact: CatalogSearchImpact): readonly string[] =>
  Match.value(impact).pipe(
    Match.tag('SHARED_KEYED', ({ productRefs }) => productRefs.map(({ resourceId }) => resourceId)),
    Match.tag('PRODUCT', 'SHARED_FAMILY', () => []),
    Match.exhaustive,
  );

/** Every keyed entry names its Products once, in ascending order, and the receipt stays within the keyed limit. */
const keyedStayBounded = (receipt: ReceiptOrder): boolean => {
  const named = receipt.impacts.map(keyedRefsOf);
  return (
    named.every((ids) => ids.every((id, index) => index === 0 || (ids[index - 1] ?? id) < id)) &&
    named.reduce((total, ids) => total + ids.length, 0) <= CATALOG_SEARCH_KEYED_IMPACT_LIMIT
  );
};

const makesProgress = (receipt: ReceiptOrder): boolean =>
  Match.value(receipt.position).pipe(
    Match.tag('MORE', () => receipt.impacts.length > 0),
    Match.tag('WATERMARK_REACHED', () => true),
    Match.exhaustive,
  );

/**
 * Receipt of one ledger read: every entry behind `afterImpactSeq` in ledger order. `basis` is the
 * current basis of the read, observed in the same snapshot as the entries; it is not the basis the
 * consumer asked with. A traversal passes its START basis (the one its index is built on) on every
 * call and adopts the receipt basis only when a receipt says `WATERMARK_REACHED`; a `MORE` receipt
 * never moves it. `throughImpactSeq` is the position the consumer has now covered: the last entry,
 * or `afterImpactSeq` itself when there is none. `WATERMARK_REACHED` proves that the ledger holds
 * nothing further up to `basis`, so an empty receipt with it proves that nothing changed. Lost
 * ledger history is never a receipt: the read answers a restart instead.
 */
export const CatalogSearchImpactReceiptSchema = Schema.TaggedStruct('IMPACTS', {
  afterImpactSeq: CatalogSearchImpactSeqSchema,
  basis: CatalogSearchBasisSchema,
  impacts: Schema.Array(CatalogSearchImpactSchema).check(Schema.isMaxLength(CATALOG_SEARCH_REF_LIMIT)),
  position: CatalogSearchImpactPositionSchema,
  throughImpactSeq: CatalogSearchImpactSeqSchema,
}).check(
  Schema.makeFilter((value) =>
    endsAtThrough(value) ? undefined : 'Impacts must ascend strictly from the start position to the covered one',
  ),
  Schema.makeFilter((value) =>
    staysInsideBasis(value) ? undefined : 'Every impact must belong to the Tenant and source epoch of the basis',
  ),
  Schema.makeFilter((value) =>
    keyedStayBounded(value)
      ? undefined
      : 'Keyed impacts must name ascending distinct Products, at most the keyed limit per receipt',
  ),
  Schema.makeFilter((value) => (makesProgress(value) ? undefined : 'A continued receipt must name an impact')),
);
export type CatalogSearchImpactReceipt = typeof CatalogSearchImpactReceiptSchema.Type;
