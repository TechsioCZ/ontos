// What a storefront quote (`PlaceStorefrontOrder` with `dryRun`) is priced from, read in one statement. A quote writes
// nothing, so it takes no company write lock: one statement is one PostgreSQL snapshot, and prices, stock, VAT and
// market come from one committed state even while an import or another order holds the company. The order placed
// afterwards takes the lock and proves everything again.
import { and, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';
import type { GetColumnData, SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { AnyPgColumn, AnyPgTable } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Option } from 'effect';
import type { MarketId } from '@app/merchandise-storefront-contracts/market-offers';
import {
  catalogHeads,
  marketProductOffers,
  marketSettings,
  priceTiers,
  productVariants,
  products,
  stockMovements,
} from '../database/schema.ts';
import { marketColumns, orderMarketContextOf, storedMarketOf } from './market-store.ts';
import {
  decodeHeadRow,
  decodeMovementRow,
  headColumns,
  hydrateLoadedProducts,
  MerchandiseStoreFailure,
  productColumns,
  query,
  tierColumns,
  variantColumns,
  whereScope,
} from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope, WorkingSet } from './merchandise-store.ts';

const movementColumns = {
  at: stockMovements.at,
  delta: stockMovements.delta,
  id: stockMovements.id,
  note: stockMovements.note,
  productId: stockMovements.productId,
  reason: stockMovements.reason,
  reference: stockMovements.reference,
  variantId: stockMovements.variantId,
  wholeBarCount: stockMovements.wholeBarCount,
  wholeBarLengthMm: stockMovements.wholeBarLengthMm,
};

type Columns = Readonly<Record<string, AnyPgColumn>>;
/** A row as its columns are read from JSON: like the driver reads them, only a timestamp stays text. */
type JsonRow<Selected extends Columns> = {
  readonly [Field in keyof Selected]: GetColumnData<Selected[Field]> extends Date
    ? string
    : GetColumnData<Selected[Field]>;
};
const dateOf = (at: string) => DateTime.toDateUtc(DateTime.makeUnsafe(at));

/** The rows of `table` matching `where` as one JSON array of objects keyed like `columns`. */
const jsonRows = <const Selected extends Columns>(
  table: AnyPgTable,
  columns: Selected,
  where: SQL | undefined,
  orderBy?: AnyPgColumn,
) => {
  const fields = Object.entries(columns).flatMap(([field, column]) => [
    sql`${field}::text`,
    // JSON would turn an exact decimal into a float.
    column.getSQLType().startsWith('numeric') ? sql`${column}::text` : sql`${column}`,
  ]);
  const pairs = sql.join(fields, sql`, `);
  const order = orderBy === undefined ? sql`` : sql` order by ${orderBy}`;
  return sql<readonly JsonRow<Selected>[]>`(select coalesce(json_agg(json_build_object(${pairs})${order}), '[]'::json)
    from ${table} where ${where})`;
};

type QuotedLines = readonly { readonly productId: string; readonly variantId?: string | undefined }[];

const SNAPSHOT_UNREADABLE = 'Quote snapshot could not be read';

/**
 * The variants of `ids` a quote of these lines needs, instead of all of a product's hundreds: those the lines name,
 * and the few that tell a product with variants from one without. Positions run from 0, so the first two say whether
 * a product has exactly one variant (its parcel weight then stands for it); the first with an id and the first priced
 * one say that a line has to name a variant, and which.
 */
const quotedVariants = (scope: StoreScope, lines: QuotedLines, ids: readonly string[]) => {
  const named = [...new Set(lines.flatMap(({ variantId }) => variantId ?? []))];
  const firstName = 'first_variant';
  const first = alias(productVariants, firstName);
  // Inside raw SQL an aliased table prints as its alias alone: name the table, then the alias.
  const firstPosition = (where: SQL | undefined) => sql`(select min(${first.position})
    from ${productVariants} ${sql.identifier(firstName)}
    where ${and(whereScope(first, scope), eq(first.productId, productVariants.productId), where)})`;
  return and(
    whereScope(productVariants, scope),
    inArray(productVariants.productId, ids),
    or(
      lt(productVariants.position, 2),
      inArray(productVariants.variantId, named),
      eq(productVariants.position, firstPosition(isNotNull(first.variantId))),
      eq(productVariants.position, firstPosition(and(isNotNull(first.variantId), isNotNull(first.priceMinor)))),
    ),
  );
};

/** The committed state a quote of `lines` in `marketId` is priced from; undefined head: none was ever written. */
export const loadQuoteSnapshot = Effect.fn('QuoteSnapshot.loadQuoteSnapshot')(function* loadQuoteSnapshot(
  db: MerchandiseDb,
  scope: StoreScope,
  request: { readonly lines: QuotedLines; readonly marketId?: MarketId | undefined },
) {
  const ids = [...new Set(request.lines.map(({ productId }) => productId))];
  const variants = quotedVariants(scope, request.lines, ids);
  const { marketId } = request;
  const inMarket = (column: AnyPgColumn) => (marketId === undefined ? sql`false` : eq(column, marketId));
  const [stored] = yield* query(
    db
      .select({
        exceptions: jsonRows(
          marketProductOffers,
          { offered: marketProductOffers.offered, productId: marketProductOffers.productId },
          and(
            whereScope(marketProductOffers, scope),
            inMarket(marketProductOffers.marketId),
            inArray(marketProductOffers.productId, ids),
          ),
        ),
        head: jsonRows(catalogHeads, headColumns, whereScope(catalogHeads, scope)),
        market: jsonRows(
          marketSettings,
          marketColumns,
          and(whereScope(marketSettings, scope), inMarket(marketSettings.marketId)),
        ),
        movements: jsonRows(
          stockMovements,
          movementColumns,
          and(whereScope(stockMovements, scope), inArray(stockMovements.productId, ids)),
          stockMovements.ordinal,
        ),
        products: jsonRows(
          products,
          productColumns,
          and(whereScope(products, scope), inArray(products.id, ids)),
          products.ordinal,
        ),
        sourceCatalog: sql<boolean>`exists (select 1 from ${products}
          where ${and(whereScope(products, scope), isNotNull(products.sourceGroupId))})`,
        tiers: jsonRows(
          priceTiers,
          tierColumns,
          and(
            whereScope(priceTiers, scope),
            inArray(priceTiers.productId, ids),
            or(
              eq(priceTiers.variantPosition, -1),
              sql`(${priceTiers.productId}, ${priceTiers.variantPosition}) in
                (select ${productVariants.productId}, ${productVariants.position} from ${productVariants} where ${variants})`,
            ),
          ),
        ),
        variants: jsonRows(productVariants, variantColumns, variants),
      })
      .from(sql`(values (1)) as quote_snapshot(value)`),
    SNAPSHOT_UNREADABLE,
  );
  if (stored === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: SNAPSHOT_UNREADABLE });
  }
  const [headRow] = stored.head;
  const [marketRow] = stored.market;
  const head = headRow === undefined ? undefined : yield* decodeHeadRow(scope, { ...headRow, aiChanges: null });
  const storedMarket =
    marketRow === undefined
      ? Option.none()
      : Option.some(yield* storedMarketOf(scope, { ...marketRow, updatedAt: dateOf(marketRow.updatedAt) }));
  const exceptions = new Map(stored.exceptions.map(({ offered, productId }) => [productId, offered] as const));
  const market = marketId === undefined ? undefined : orderMarketContextOf(marketId, ids, storedMarket, exceptions);
  const [loaded, movements] = yield* Effect.all(
    [
      hydrateLoadedProducts(scope, stored.products, stored.variants, stored.tiers),
      query(
        Effect.forEach(stored.movements, (movement) => decodeMovementRow({ ...movement, at: dateOf(movement.at) }), {
          concurrency: 1,
        }),
        'Stored movement does not decode',
      ),
    ],
    { concurrency: 1 },
  );
  const state: WorkingSet['state'] = {
    movements,
    orders: [],
    products: loaded.map(({ product }) => product),
    sourceCatalog: stored.sourceCatalog,
  };
  return { head, market, state };
});
