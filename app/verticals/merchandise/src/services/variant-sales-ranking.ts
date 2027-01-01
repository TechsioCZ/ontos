// How many distinct orders of one e-shop contain each variant (homepage "best sellers").
import { and, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { VariantSalesRankingResponseSchema } from '../../shared/apis/variant-sales-ranking.ts';
import type {
  VariantSalesRankingRequest,
  VariantSalesRankingResponse,
} from '../../shared/apis/variant-sales-ranking.ts';
import { orders } from '../database/schema.ts';
import { query, whereScope } from './merchandise-store.ts';
import type { MerchandiseReader, StoreScope, MerchandiseStoreFailure } from './merchandise-store.ts';

const decodeRanking = Schema.decodeUnknownEffect(VariantSalesRankingResponseSchema);

export const variantSalesRanking = Effect.fn('Merchandise.variantSalesRanking')(function* variantSalesRanking(
  db: MerchandiseReader,
  scope: StoreScope,
  { candidateVariantIds, limit, period, storefrontAppId }: VariantSalesRankingRequest,
  now: DateTime.Utc,
): Effect.fn.Return<VariantSalesRankingResponse, MerchandiseStoreFailure> {
  const since = Match.value(period).pipe(
    Match.tag('LastDays', ({ days }) => now.pipe(DateTime.subtract({ days }), DateTime.toDateUtc, Option.some)),
    Match.tag('WholeHistory', () => Option.none<Date>()),
    Match.exhaustive,
  );
  // The predicate of the partial index demo_merchandise_orders_sales.
  const sales = and(
    whereScope(orders, scope),
    eq(orders.channel, 'STOREFRONT'),
    ne(orders.status, 'CANCELLED'),
    eq(orders.removed, false),
    since.pipe(
      Option.map((date) => gte(orders.createdAt, date)),
      Option.getOrUndefined,
    ),
  );
  const variantId = sql<string>`sold.key`;
  const variantCode = sql<string>`max(sold.value)`;
  const ranked = db
    .select({ distinctOrders: sql<number>`count(*)::int`, variantCode, variantId })
    .from(orders)
    .crossJoinLateral(sql`jsonb_each_text(${orders.soldVariants}) as sold`)
    .where(
      and(
        sales,
        eq(orders.storefrontAppId, storefrontAppId),
        candidateVariantIds === undefined ? undefined : inArray(variantId, [...candidateVariantIds]),
      ),
    )
    .groupBy(variantId)
    .orderBy(desc(sql`count(*)`), sql`${variantCode} collate "C"`, sql`${variantId} collate "C"`);
  const variants = yield* query(limit === undefined ? ranked : ranked.limit(limit), 'Variant sales could not be read');
  if (variants.length === 0) {
    const anyOrder = (storefront: SQL) =>
      query(
        db.select({ id: orders.id }).from(orders).where(and(sales, storefront)).limit(1),
        'Orders of the e-shop could not be read',
      ).pipe(Effect.map((rows) => rows.length > 0));
    if (
      !(yield* anyOrder(eq(orders.storefrontAppId, storefrontAppId))) &&
      (yield* anyOrder(isNull(orders.storefrontAppId)))
    ) {
      return { _tag: 'Unavailable', reason: 'ORDERS_WITHOUT_STOREFRONT' };
    }
  }
  return yield* query(decodeRanking({ _tag: 'Ranked', variants }), 'Variant sales do not decode');
});
