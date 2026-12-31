import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import type { CatalogPageEndedPrice } from '@app/pricing-contracts/catalog-page-prices';
import type { ExactPriceLookupRequest } from '@app/pricing-contracts/domain/exact-price-lookup';
import { and, eq, gt, lte, max, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DateTime, Effect } from 'effect';

import { priceRevisions, prices, priceScheduleEntries as entries, priceScheduleRevisions } from '../database/schema.ts';

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The past of the page Prices could not be verified',
    }),
    'cause',
    { value: cause },
  );

const later = alias(priceScheduleRevisions, 'later_schedule');
const identityHash = sql`pricing.price_identity_hash_v1(${prices.catalogSelection}, ${prices.channelId}, ${prices.marketId}, ${prices.currencyCode}, ${prices.unitRef}, ${prices.basisQuantity}, ${prices.priceGroupSelector})`;

/** The Price of exactly this key: the indexed hash narrows, every column decides. */
const hasKey = ({ exactKey }: ExactPriceLookupRequest) => {
  const { catalogSelection, commercialScope, currencyCode, priceGroupSelector, unitBasis } = exactKey;
  const { channelId, marketId } = commercialScope;
  const asked = sql`pricing.price_identity_hash_v1(${sql.param(catalogSelection, prices.catalogSelection)}::jsonb, ${channelId}::text, ${marketId}::text, ${currencyCode}::text, ${sql.param(unitBasis.unitRef, prices.unitRef)}::jsonb, ${unitBasis.quantity}::numeric(38, 9), ${sql.param(priceGroupSelector, prices.priceGroupSelector)}::jsonb)`;
  return and(
    sql`${identityHash} = ${asked}`,
    eq(prices.catalogSelection, catalogSelection),
    eq(prices.channelId, channelId),
    eq(prices.marketId, marketId),
    eq(prices.currencyCode, currencyCode),
    eq(prices.unitRef, unitBasis.unitRef),
    eq(prices.basisQuantity, unitBasis.quantity),
    eq(prices.priceGroupSelector, priceGroupSelector),
  );
};

/**
 * Of exact keys without a Current Price, the variants whose key had one: some schedule of the Price held a period that
 * began while that schedule was the newest. A Price only scheduled for later, or withdrawn before it began, never was.
 * Each is answered with its Price and the last revision its past refers to: a retirement is a revision of its own, which
 * closes the period of the price it ends.
 */
export const endedPricesForScope = (
  transaction: Pick<ScopedTransactionExecutor, 'select'>,
  tenantId: string,
  legalEntityId: string,
) =>
  Effect.fn('Pricing.endedPrices')(function* read(absent: readonly ExactPriceLookupRequest[]) {
    const [first] = absent;
    if (first === undefined) {
      return new Map<string, CatalogPageEndedPrice>();
    }
    const at = DateTime.toDateUtc(DateTime.makeUnsafe(first.effectiveAt));
    const sameSchedule = [
      eq(later.tenantId, entries.tenantId),
      eq(later.legalEntityId, entries.legalEntityId),
      eq(later.priceId, entries.priceId),
    ];
    const replacedBefore = transaction
      .select({ found: sql`1` })
      .from(later)
      .where(
        and(
          ...sameSchedule,
          gt(later.scheduleRevision, entries.scheduleRevision),
          lte(later.recordedAt, entries.effectiveFrom),
        ),
      );
    const rows = yield* transaction
      .select({
        catalogSelection: prices.catalogSelection,
        priceId: prices.priceId,
        revision: max(priceRevisions.revisionNumber),
      })
      .from(prices)
      .innerJoin(
        entries,
        and(
          eq(entries.tenantId, prices.tenantId),
          eq(entries.legalEntityId, prices.legalEntityId),
          eq(entries.priceId, prices.priceId),
        ),
      )
      .innerJoin(
        priceRevisions,
        and(
          eq(priceRevisions.tenantId, entries.tenantId),
          eq(priceRevisions.legalEntityId, entries.legalEntityId),
          eq(priceRevisions.priceId, entries.priceId),
          eq(priceRevisions.priceRevisionId, entries.priceRevisionId),
        ),
      )
      .where(
        and(
          eq(prices.tenantId, tenantId),
          eq(prices.legalEntityId, legalEntityId),
          or(...absent.map(hasKey)),
          lte(entries.effectiveFrom, at),
          notExists(replacedBefore),
        ),
      )
      .groupBy(prices.priceId, prices.catalogSelection)
      .pipe(Effect.mapError(unavailable));
    return new Map<string, CatalogPageEndedPrice>(
      rows.flatMap(({ catalogSelection, priceId, revision }) =>
        revision === null ? [] : [[catalogSelection.variantRef.resourceId, { priceId, revision }] as const],
      ),
    );
  });
