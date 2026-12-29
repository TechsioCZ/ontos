import { ReadHandlerUnavailable } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { StaffPriceListResultSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPagePricesRequest, StaffPriceLists } from '@app/pricing-contracts/catalog-page-prices';
import { and, asc, count, countDistinct, desc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { DateTime, Effect, Schema } from 'effect';
import {
  prices,
  priceRevisions,
  priceScheduleEntries as entries,
  priceScheduleHeads as heads,
} from '../database/schema.ts';

const unavailable = (cause?: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The current contents of the selected Price Groups could not be verified',
    }),
    'cause',
    { value: cause },
  );

/** One owner query per batch, not per group. Read the head's half-open periods, not all historical revisions.
 * The builder has no JSON path accessor for a Product nested in a Catalog Selection. Count its stable identity,
 * not the number of variants or the number of rows a price schedule ever had. */
const product = sql<string>`${prices.catalogSelection} #>> '{productRef,resourceId}'`;
const head = and(
  eq(heads.tenantId, prices.tenantId),
  eq(heads.legalEntityId, prices.legalEntityId),
  eq(heads.priceId, prices.priceId),
);
const schedule = and(
  eq(entries.tenantId, heads.tenantId),
  eq(entries.legalEntityId, heads.legalEntityId),
  eq(entries.priceId, heads.priceId),
  eq(entries.priceScheduleRevisionId, heads.priceScheduleRevisionId),
);
const revision = and(
  eq(priceRevisions.tenantId, entries.tenantId),
  eq(priceRevisions.legalEntityId, entries.legalEntityId),
  eq(priceRevisions.priceId, entries.priceId),
  eq(priceRevisions.priceRevisionId, entries.priceRevisionId),
);

export const staffPriceListsForScope = (transaction: ScopedTransactionExecutor, tenantId: string, company: string) =>
  Effect.fn('Pricing.staffPriceLists')(function* read(
    input: CatalogPagePricesRequest,
    { groups, page, unitBasis }: StaffPriceLists,
    at: DateTime.Utc,
  ) {
    const now = DateTime.toDateUtc(at);
    const current = and(
      eq(prices.tenantId, tenantId),
      eq(prices.legalEntityId, company),
      eq(prices.channelId, input.channelId),
      eq(prices.marketId, input.marketId),
      eq(prices.currencyCode, input.currencyCode),
      eq(prices.unitRef, unitBasis.unitRef),
      eq(prices.basisQuantity, unitBasis.quantity),
      inArray(
        prices.priceGroupSelector,
        groups.map((priceGroupRef) => ({ kind: 'PRICE_GROUP' as const, priceGroupRef })),
      ),
      lte(entries.effectiveFrom, now),
      or(isNull(entries.effectiveTo), gt(entries.effectiveTo, now)),
    );
    const rows = yield* transaction
      .select({
        periods: count(),
        products: countDistinct(product),
        selector: prices.priceGroupSelector,
        variants: countDistinct(prices.priceId),
      })
      .from(prices)
      .innerJoin(heads, head)
      .innerJoin(entries, schedule)
      .where(current)
      .groupBy(prices.priceGroupSelector)
      .pipe(Effect.mapError(unavailable));
    const byId = new Map<string, { products: number; variants: number }>();
    for (const { periods, products, selector, variants } of rows) {
      if (
        selector.kind !== 'PRICE_GROUP' ||
        selector.priceGroupRef.tenantId !== tenantId ||
        periods !== variants ||
        products < 1
      ) {
        return yield* unavailable();
      }
      byId.set(selector.priceGroupRef.resourceId, { products, variants });
    }
    const counts = groups.map((priceGroupRef) => ({
      priceGroupRef,
      ...(byId.get(priceGroupRef.resourceId) ?? { products: 0, variants: 0 }),
    }));
    if (page === undefined) {
      return { counts, entries: [] };
    }
    const order = {
      highest: desc(priceRevisions.amount),
      lowest: asc(priceRevisions.amount),
      recent: desc(entries.effectiveFrom),
    }[page.sort];
    const members = yield* transaction
      .select({
        amount: priceRevisions.amount,
        catalogSelection: prices.catalogSelection,
        effectiveFrom: entries.effectiveFrom,
      })
      .from(prices)
      .innerJoin(heads, head)
      .innerJoin(entries, schedule)
      .innerJoin(priceRevisions, revision)
      .where(
        and(
          current,
          eq(priceRevisions.currencyCode, input.currencyCode),
          eq(priceRevisions.monetaryBoundary, 'PRE_TAX'),
        ),
      )
      .orderBy(order, asc(prices.priceId))
      .limit(page.limit)
      .offset(page.offset)
      .pipe(Effect.mapError(unavailable));
    if (
      members.length !== Math.max(0, Math.min(page.limit, (counts[0]?.variants ?? 0) - page.offset)) ||
      members.some(({ catalogSelection }) => catalogSelection.productRef.tenantId !== tenantId)
    ) {
      return yield* unavailable();
    }
    return yield* Schema.decodeUnknownEffect(StaffPriceListResultSchema)({
      counts,
      entries: members.map((member) => ({ ...member, effectiveFrom: member.effectiveFrom.toISOString() })),
    }).pipe(Effect.mapError(unavailable));
  });
