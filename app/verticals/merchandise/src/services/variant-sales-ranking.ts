// How many distinct orders of one e-shop contain each variant (homepage "best sellers").
import { and, desc, eq, gte, inArray, ne, sql } from 'drizzle-orm';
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

/** What the ranking needs of an order document, taken out in one call: each further one would unpack it again. */
const facts = sql`jsonb_to_record(${orders.document}) as facts("storefrontAppId" text, "lines" jsonb, "erpState" jsonb)`;
/** The e-shop that received the order; null for orders older than this fact. */
const storefront = sql<string | null>`facts."storefrontAppId"`;
/** One row per variant of the order however many lines name it; a product sold without variants under its own id. */
const sold = sql`(
  select coalesce(line->>'variantId', line->>'productId') as id, max(line->>'sku') as code
  from jsonb_path_query(facts."lines", '$[*]') as line
  where coalesce(line->>'variantId', line->>'productId') is not null
  group by 1
) as sold`;
/**
 * The ERP credited at least everything it invoiced: every unit came back. It states no returned quantity per line, so an
 * order credited in part keeps all its variants.
 */
const fullyCredited = sql`(
  select bool_and(erp->>'kind' = 'CREDIT_NOTE' or erp ? 'totalMinor')
    and sum((erp->>'totalMinor')::numeric) filter (where erp->>'kind' = 'INVOICE') > 0
    and sum((erp->>'totalMinor')::numeric) filter (where erp->>'kind' = 'CREDIT_NOTE')
      >= sum((erp->>'totalMinor')::numeric) filter (where erp->>'kind' = 'INVOICE')
  from jsonb_path_query(facts."erpState", '$.documents[*]') as erp
  where erp->>'kind' in ('INVOICE', 'CREDIT_NOTE')
)`;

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
  // Company and period come from the index demo_merchandise_orders_created.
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
  const variantId = sql<string>`sold.id`;
  const variantCode = sql<string>`max(sold.code)`;
  const ranked = db
    .select({ distinctOrders: sql<number>`count(*)::int`, variantCode, variantId })
    .from(orders)
    .crossJoinLateral(facts)
    .crossJoinLateral(sold)
    .where(
      and(
        sales,
        eq(storefront, storefrontAppId),
        sql`${fullyCredited} is not true`,
        candidateVariantIds === undefined ? undefined : inArray(variantId, [...candidateVariantIds]),
      ),
    )
    .groupBy(variantId)
    .orderBy(desc(sql`count(*)`), sql`${variantCode} collate "C"`, sql`${variantId} collate "C"`);
  const variants = yield* query(limit === undefined ? ranked : ranked.limit(limit), 'Variant sales could not be read');
  if (variants.length === 0) {
    const [received] = yield* query(
      db
        .select({
          here: sql<boolean | null>`bool_or(${storefront} = ${storefrontAppId})`,
          unknown: sql<boolean | null>`bool_or(${storefront} is null)`,
        })
        .from(orders)
        .crossJoinLateral(facts)
        .where(sales),
      'Orders of the e-shop could not be read',
    );
    if (received?.here !== true && received?.unknown === true) {
      return { _tag: 'Unavailable', reason: 'ORDERS_WITHOUT_STOREFRONT' };
    }
  }
  return yield* query(decodeRanking({ _tag: 'Ranked', variants }), 'Variant sales do not decode');
});
