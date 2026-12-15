import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect, Option } from 'effect';

import type { Order } from '@app/merchandise-storefront-contracts/merchandise-model';
import { orderCurrency } from '@app/merchandise-storefront-contracts/merchandise-model';
import { catalogHeads, orders, productVariants, products } from '../database/schema.ts';
import { decodeOrderDocument, query, whereScope } from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from './merchandise-store.ts';

/*
 * The staff view of Merchandise's orders and products: what a staff member who may open one of them in its company
 * reads (the detail reads `demo.merchandise.order.read` and `demo.merchandise.product.read`) and what OntOS Search
 * indexes of it. Each row carries the company's catalog head revision read in the same statement: every write of an
 * order or a product advances that revision under the head row lock, so it orders the staff entries of one record.
 */

/** Order states as staff read them in Czech, with the stored code. */
const ORDER_STATUS_TEXT = {
  CANCELLED: 'Zrušená (CANCELLED)',
  CONFIRMED: 'Potvrzená (CONFIRMED)',
  DELIVERED: 'Doručená (DELIVERED)',
  NEW: 'Nová (NEW)',
  PACKING: 'Balí se (PACKING)',
  SHIPPED: 'Odeslaná (SHIPPED)',
} as const satisfies Readonly<Record<Order['status'], string>>;

/** The staff text of one order: only what its detail read shows; an absent text is `undefined`. */
export interface OrderStaffView {
  readonly contact: string | undefined;
  readonly customer: string | undefined;
  readonly deliveryAddress: string | undefined;
  readonly id: string;
  readonly number: string;
  readonly status: string;
  readonly total: string;
}

export interface OrderStaffRow {
  readonly id: string;
  readonly legalEntityId: string;
  /** The customer's Party in Party Registry (a storefront guest's names no Party). */
  readonly partyId: Option.Option<string>;
  /** The company's catalog head revision the row was read at. */
  readonly revision: number;
  /** None: the order is not shown to staff (it does not exist or was removed from the demo). */
  readonly view: Option.Option<OrderStaffView>;
}

/** The staff text of one product: its name, its own and its variants' codes, and whether it is sold. */
export interface ProductStaffView {
  readonly id: string;
  readonly name: string;
  readonly sku: readonly string[];
  readonly state: string;
}

export interface ProductStaffRow {
  readonly id: string;
  readonly legalEntityId: string;
  readonly revision: number;
  readonly view: Option.Option<ProductStaffView>;
}

/** The non-blank values joined by commas; none is `undefined`. */
const joined = (values: readonly (string | undefined)[]): string | undefined => {
  const text = values.flatMap((value) => (value === undefined || value.trim() === '' ? [] : [value.trim()])).join(', ');
  return text === '' ? undefined : text;
};

const money = (minor: number, currency: string) => `${(minor / 100).toFixed(2)} ${currency}`;

/** The staff view of a decoded order. */
export const orderStaffView = (order: Order): OrderStaffView => {
  const recipient = order.deliveryRecipient;
  const address = order.deliveryAddress;
  return {
    contact: joined([order.contact?.email, order.contact?.phone]),
    customer: joined([order.contact?.name]),
    deliveryAddress: joined([
      recipient === undefined ? undefined : `${recipient.firstName} ${recipient.lastName}`,
      address?.street,
      address === undefined ? undefined : `${address.postalCode} ${address.city}`,
      address?.country,
    ]),
    id: order.id,
    number: order.number,
    status: ORDER_STATUS_TEXT[order.status],
    total: money(order.totalMinor, orderCurrency(order)),
  };
};

/** Whether staff see a product as sold, not sold or archived. */
const productState = (product: { readonly active: boolean; readonly archived: boolean }): string => {
  if (product.archived) {
    return 'Archivovaný';
  }
  return product.active ? 'Aktivní' : 'Neaktivní';
};

/** The staff view of a product row and its own and its variants' codes. */
export const productStaffView = (
  product: { readonly active: boolean; readonly archived: boolean; readonly id: string; readonly name: string },
  skus: readonly (string | null)[],
): ProductStaffView => ({
  id: product.id,
  name: product.name,
  sku: [...new Set(skus.flatMap((sku) => (sku === null || sku.trim() === '' ? [] : [sku.trim()])))].toSorted(),
  state: productState(product),
});

interface RowFilter {
  readonly after?: string;
  readonly ids?: readonly string[];
  readonly limit?: number;
}

/** The conditions `filter` adds on a company table's `id` column. */
const rowFilter = (id: Parameters<typeof inArray>[0], filter: RowFilter): readonly (SQL | undefined)[] => [
  filter.ids === undefined ? undefined : inArray(id, [...filter.ids]),
  filter.after === undefined ? undefined : gt(id, filter.after),
];

const orderRows = Effect.fn('MerchandiseStaffRecords.orderRows')(function* orderRows(
  db: MerchandiseDb,
  scope: StoreScope,
  filter: RowFilter,
) {
  const selected = db
    .select({
      document: orders.document,
      id: orders.id,
      removed: orders.removed,
      revision: catalogHeads.revision,
    })
    .from(orders)
    .innerJoin(
      catalogHeads,
      and(eq(catalogHeads.tenantId, orders.tenantId), eq(catalogHeads.legalEntityId, orders.legalEntityId)),
    )
    .where(and(whereScope(orders, scope), ...rowFilter(orders.id, filter)))
    .orderBy(asc(orders.id));
  const rows = yield* query(
    filter.limit === undefined ? selected : selected.limit(filter.limit),
    'Orders could not be read',
  );
  return yield* query(
    Effect.forEach(
      rows,
      (row) =>
        decodeOrderDocument(row.document).pipe(
          Effect.map((order): OrderStaffRow => ({
            id: row.id,
            legalEntityId: scope.legalEntityId,
            partyId: Option.some(order.partyId),
            revision: row.revision,
            view: row.removed ? Option.none() : Option.some(orderStaffView(order)),
          })),
        ),
      { concurrency: 1 },
    ),
    'A stored order does not decode',
  );
});

const productRows = Effect.fn('MerchandiseStaffRecords.productRows')(function* productRows(
  db: MerchandiseDb,
  scope: StoreScope,
  filter: RowFilter,
) {
  const selected = db
    .select({
      active: products.active,
      archived: products.archived,
      id: products.id,
      name: products.name,
      revision: catalogHeads.revision,
      sku: products.sku,
    })
    .from(products)
    .innerJoin(
      catalogHeads,
      and(eq(catalogHeads.tenantId, products.tenantId), eq(catalogHeads.legalEntityId, products.legalEntityId)),
    )
    .where(and(whereScope(products, scope), ...rowFilter(products.id, filter)))
    .orderBy(asc(products.id));
  const rows = yield* query(
    filter.limit === undefined ? selected : selected.limit(filter.limit),
    'Products could not be read',
  );
  if (rows.length === 0) {
    return [];
  }
  const variants = yield* query(
    db
      .select({ productId: productVariants.productId, sku: productVariants.sku })
      .from(productVariants)
      .where(
        and(
          whereScope(productVariants, scope),
          inArray(
            productVariants.productId,
            rows.map(({ id }) => id),
          ),
        ),
      ),
    'Product variants could not be read',
  );
  return rows.map((row): ProductStaffRow => ({
    id: row.id,
    legalEntityId: scope.legalEntityId,
    revision: row.revision,
    view: Option.some(
      productStaffView(row, [
        row.sku,
        ...variants.flatMap(({ productId, sku }) => (productId === row.id ? [sku] : [])),
      ]),
    ),
  }));
});

const headRevision = Effect.fn('MerchandiseStaffRecords.headRevision')(function* headRevision(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  const [head] = yield* query(
    db.select({ revision: catalogHeads.revision }).from(catalogHeads).where(whereScope(catalogHeads, scope)),
    'The catalog head could not be read',
  );
  return head?.revision ?? 0;
});

/** One row per id: the found row, else a row without a view at the company's current revision. */
const everyId = Effect.fn('MerchandiseStaffRecords.everyId')(function* everyId<
  Row extends { readonly id: string; readonly revision: number },
>(
  db: MerchandiseDb,
  scope: StoreScope,
  ids: readonly string[],
  found: readonly Row[],
  missing: (id: string, revision: number) => Row,
) {
  const byId = new Map(found.map((row) => [row.id, row] as const));
  const revision = found[0]?.revision ?? (yield* headRevision(db, scope));
  return ids.map((id) => byId.get(id) ?? missing(id, revision));
});

/**
 * The staff rows of the orders `ids` of the company: one row per id, a missing order is a row without a view, so its
 * staff entry is withdrawn.
 */
export const orderStaffRowsOf = Effect.fn('MerchandiseStaffRecords.orders')(function* orderStaffRowsOf(
  db: MerchandiseDb,
  scope: StoreScope,
  ids: readonly string[],
) {
  const unique = [...new Set(ids)].toSorted();
  if (unique.length === 0) {
    return [];
  }
  const found = yield* orderRows(db, scope, { ids: unique });
  return yield* everyId(db, scope, unique, found, (id, revision): OrderStaffRow => ({
    id,
    legalEntityId: scope.legalEntityId,
    partyId: Option.none(),
    revision,
    view: Option.none(),
  }));
});

/** The staff rows of the products `ids` of the company, as `orderStaffRowsOf`. */
export const productStaffRowsOf = Effect.fn('MerchandiseStaffRecords.products')(function* productStaffRowsOf(
  db: MerchandiseDb,
  scope: StoreScope,
  ids: readonly string[],
) {
  const unique = [...new Set(ids)].toSorted();
  if (unique.length === 0) {
    return [];
  }
  const found = yield* productRows(db, scope, { ids: unique });
  return yield* everyId(db, scope, unique, found, (id, revision): ProductStaffRow => ({
    id,
    legalEntityId: scope.legalEntityId,
    revision,
    view: Option.none(),
  }));
});

/** One page of the company's orders after `after` (none: from the first), in id order (the first build). */
export const orderStaffPage = (db: MerchandiseDb, scope: StoreScope, after: string | undefined, limit: number) =>
  orderRows(db, scope, after === undefined ? { limit } : { after, limit });

/** One page of the company's products after `after`, in id order (the first build). */
export const productStaffPage = (db: MerchandiseDb, scope: StoreScope, after: string | undefined, limit: number) =>
  productRows(db, scope, after === undefined ? { limit } : { after, limit });

/** Every order and product id of the company: what a demo reset replaces. */
export const companyStaffIds = Effect.fn('MerchandiseStaffRecords.ids')(function* companyStaffIds(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  const { orderIds, productIds } = yield* Effect.all(
    {
      orderIds: query(
        db.select({ id: orders.id }).from(orders).where(whereScope(orders, scope)),
        'Orders could not be read',
      ),
      productIds: query(
        db.select({ id: products.id }).from(products).where(whereScope(products, scope)),
        'Products could not be read',
      ),
    },
    // Both read on the one transaction connection.
    { concurrency: 1 },
  );
  return { orderIds: orderIds.map(({ id }) => id), productIds: productIds.map(({ id }) => id) };
});
