import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { coreSearchHitTitle } from '@app/core-runtime/search/structured/contracts';
import { Effect, Equal, Layer, Match, Option, Predicate } from 'effect';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';

import type { MerchandiseCommand } from '../../shared/actions/apply-command.ts';
import { MerchandisePersistenceUnavailable } from '../../shared/errors/merchandise-persistence-unavailable.ts';
import {
  backfillOrderStaffIndexEntry,
  orderStaffIndexUnit,
  tombstoneOrderStaffIndexEntry,
  upsertOrderStaffIndexEntry,
} from '../search/order.staff-index.ts';
import type { OrderStaffIndexContradictoryGrants, OrderStaffIndexEntry } from '../search/order.staff-index.ts';
import {
  backfillProductStaffIndexEntry,
  productStaffIndexUnit,
  tombstoneProductStaffIndexEntry,
  upsertProductStaffIndexEntry,
} from '../search/product.staff-index.ts';
import type { ProductStaffIndexContradictoryGrants, ProductStaffIndexEntry } from '../search/product.staff-index.ts';
import {
  companyStaffIds,
  orderStaffPage,
  orderStaffRowsOf,
  productStaffPage,
  productStaffRowsOf,
  productStaffView,
} from './merchandise-staff-records.ts';
import type { OrderStaffRow, OrderStaffView, ProductStaffRow, ProductStaffView } from './merchandise-staff-records.ts';

/*
 * The Order (`demo.merchandise.order`) and Product (`demo.merchandise.product`) units of the OntOS Search staff corpus.
 * Both are decided in their company under the detail reads `demo.merchandise.order.read` and
 * `demo.merchandise.product.read`, which show every order and product of the company, so an entry carries its company
 * and the record id as its record key.
 *
 * An Order shows its number (title and exact code, so a number prefix finds it as you type), its customer's name,
 * state and total (secondary) and its contact and delivery address (body). Staff who linked the order to a Party find
 * it by that Party's name as Party Registry names it, under Party Registry's own rules; a storefront guest's order
 * names no Party and is found by the name the guest entered. A Product shows its name (title), its own and its
 * variants' codes (exact codes) and whether it is sold (secondary).
 *
 * Every Merchandise command writes the entries of the orders and products it changed in its own transaction
 * (`writeMerchandiseStaffEntries`), versioned by the company's catalog head revision, which every such write advances
 * under the head row lock. A demo reset replaces the whole company: it writes every order and product it leaves and
 * withdraws every one it removed. Category, market, tax and AI-proposal commands change no indexed fact and write
 * nothing, and neither does a planned import for a product whose name, codes and state it leaves as they are
 * (`withoutSameStaffProducts`): its entry keeps the version of the write that last changed them. A first build fills
 * each unit for every company Core provisioned it in.
 */

/** Every indexed fact is shown by the detail read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const optionalShown = (value: string | undefined) => (value === undefined ? undefined : shown(value));

/** The staff entry of one order shown to staff. */
export const orderStaffIndexEntry = (row: OrderStaffRow, view: OrderStaffView): OrderStaffIndexEntry => ({
  fields: {
    contact: optionalShown(view.contact),
    customer: optionalShown(view.customer),
    deliveryAddress: optionalShown(view.deliveryAddress),
    // The word the staff calls the record by is part of its searched title, so "Objedn" finds orders.
    number: shown(`Objednávka ${view.number}`),
    orderNumber: [shown(view.number)],
    status: shown(view.status),
    total: shown(view.total),
  },
  legalEntityId: row.legalEntityId,
  listAccess: { recordKey: row.id },
  related: { customer: Option.getOrUndefined(row.partyId) },
  resourceId: row.id,
  // The number is the title; the customer, status and total tell orders apart in a list of hits.
  title: coreSearchHitTitle(
    `Objednávka ${view.number}`,
    [view.customer, view.status, view.total].filter((part) => part !== undefined && part !== '').join(' · '),
  ),
  version: String(row.revision),
});

/** The staff entry of one product. */
export const productStaffIndexEntry = (row: ProductStaffRow, view: ProductStaffView): ProductStaffIndexEntry => ({
  fields: { name: shown(view.name), sku: view.sku.map(shown), state: shown(view.state) },
  legalEntityId: row.legalEntityId,
  listAccess: { recordKey: row.id },
  resourceId: row.id,
  title: view.name,
  version: String(row.revision),
});

/** The orders and products a command changed: what its transaction writes to staff search. */
export interface MerchandiseStaffTarget {
  readonly orderIds: readonly string[];
  readonly productIds: readonly string[];
}

const NOTHING: MerchandiseStaffTarget = { orderIds: [], productIds: [] };

/**
 * The records the command `command` changed, `ids` being the entities its result names. A demo reset is not listed
 * here: it replaces the company, so its handler writes every record before and after it.
 */
export const merchandiseStaffTarget = (command: MerchandiseCommand, ids: readonly string[]): MerchandiseStaffTarget =>
  Match.value(command).pipe(
    Match.tagsExhaustive({
      AbandonStorefrontSubmission: () => NOTHING,
      AiDecideChanges: () => ({ ...NOTHING, orderIds: ids }),
      AiProposeChanges: () => NOTHING,
      AiRevertBatch: () => ({ ...NOTHING, orderIds: ids }),
      ArchiveProduct: (value) => ({ ...NOTHING, productIds: [value.id] }),
      BulkUpdateProducts: (value) => ({ ...NOTHING, productIds: value.ids }),
      ChangeOrderStatus: (value) => ({ ...NOTHING, orderIds: [value.id] }),
      ChangePrice: (value) => ({ ...NOTHING, productIds: [value.id] }),
      ChangeProductImages: (value) => ({ ...NOTHING, productIds: [value.id] }),
      ChangeStorefrontPayment: (value) => ({ ...NOTHING, orderIds: [value.orderId] }),
      ConfigureFeed: () => NOTHING,
      ConfigureFeedSettings: () => NOTHING,
      ConfigureMarket: () => NOTHING,
      ConfigureStorefrontCatalog: () => NOTHING,
      CreateCategory: () => NOTHING,
      CreateOrder: () => ({ ...NOTHING, orderIds: ids }),
      CreateProduct: () => ({ ...NOTHING, productIds: ids }),
      DeleteCategory: () => NOTHING,
      EditOrder: (value) => ({ ...NOTHING, orderIds: [value.id] }),
      ImportNativeRows: ({ rows }) => ({
        ...NOTHING,
        productIds: ids.filter((_id, index) => !Predicate.isTagged(rows[index], 'CreateCategory')),
      }),
      LinkOrderCustomer: (value) => ({ ...NOTHING, orderIds: [value.id] }),
      PlaceStorefrontOrder: () => ({ ...NOTHING, orderIds: ids }),
      RecordFeedRun: () => NOTHING,
      RecordOrderErpImport: (value) => ({ ...NOTHING, orderIds: [value.orderId] }),
      RecordStockMovement: (value) => ({ ...NOTHING, productIds: [value.productId] }),
      RecordStorefrontPayment: (value) => ({ ...NOTHING, orderIds: [value.orderId] }),
      RemoveDemoOrder: (value) => ({ ...NOTHING, orderIds: [value.id] }),
      RemoveMarket: () => NOTHING,
      RequestFeedRun: () => NOTHING,
      ResetDemoData: () => NOTHING,
      RestoreProduct: (value) => ({ ...NOTHING, productIds: [value.id] }),
      SaveCustomerCarts: () => NOTHING,
      SetMarketProductOffers: () => NOTHING,
      SetProductMarketOffer: () => NOTHING,
      SetSymmyLink: (value) => ({ ...NOTHING, productIds: [value.id] }),
      StartStorefrontPayment: () => NOTHING,
      SubmitStorefrontWithdrawal: () => NOTHING,
      SyncTaxRates: () => NOTHING,
      UpdateCategory: () => NOTHING,
      UpdateNativeProduct: (value) => ({ ...NOTHING, productIds: [value.id] }),
      UpdateProduct: (value) => ({ ...NOTHING, productIds: [value.id] }),
      UpsertSourceProduct: () => ({ ...NOTHING, productIds: ids }),
      UpsertSourceProducts: () => ({ ...NOTHING, productIds: ids }),
    }),
  );

/** The staff view of a product as its rows store it. */
const storedStaffView = (product: Product) =>
  productStaffView(
    { active: product.active, archived: product.demoArchive !== undefined, id: product.id, name: product.name },
    [product.sku, ...(product.variants ?? []).map(({ sku }) => sku ?? null)],
  );

/**
 * `target` without the products whose staff view is the same `before` and `after` a change. A product missing on either
 * side stays a target: it was created, removed or never read.
 */
export const withoutSameStaffProducts = (
  target: MerchandiseStaffTarget,
  before: readonly Product[],
  after: readonly Product[],
): MerchandiseStaffTarget => {
  const stored = new Map<string, Product>(before.map((product) => [product.id, product]));
  const next = new Map<string, Product>(after.map((product) => [product.id, product]));
  return {
    ...target,
    productIds: target.productIds.filter((id) => {
      const [previous, current] = [stored.get(id), next.get(id)];
      return (
        previous === undefined ||
        current === undefined ||
        (previous !== current && !Equal.equals(storedStaffView(previous), storedStaffView(current)))
      );
    }),
  };
};

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new MerchandisePersistenceUnavailable({
      code: 'merchandise_persistence_unavailable',
      reason: 'The change could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the change: the records and their entries commit or roll back together. */
const refused = (
  failure: CoreSearchStaffWriteFailure | OrderStaffIndexContradictoryGrants | ProductStaffIndexContradictoryGrants,
) =>
  Effect.logWarning('A Merchandise staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

const writeOrder = Effect.fn('MerchandiseStaffIndex.writeOrder')(function* writeOrder(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  row: OrderStaffRow,
) {
  yield* withStaffWriterOf(
    transaction,
    Option.match(row.view, {
      onNone: () => tombstoneOrderStaffIndexEntry(row.id, String(row.revision), row.legalEntityId, scope),
      onSome: (view) => upsertOrderStaffIndexEntry(orderStaffIndexEntry(row, view), scope),
    }),
  );
});

const writeProduct = Effect.fn('MerchandiseStaffIndex.writeProduct')(function* writeProduct(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  row: ProductStaffRow,
) {
  yield* withStaffWriterOf(
    transaction,
    Option.match(row.view, {
      onNone: () => tombstoneProductStaffIndexEntry(row.id, String(row.revision), row.legalEntityId, scope),
      onSome: (view) => upsertProductStaffIndexEntry(productStaffIndexEntry(row, view), scope),
    }),
  );
});

/**
 * Writes the staff entries of the orders and products `target` in the business transaction `transaction`, from the
 * records as that transaction left them: a record shown to staff is written, a removed or missing one withdrawn.
 */
export const writeMerchandiseStaffEntries = Effect.fn('MerchandiseStaffIndex.write')(function* writeStaffEntries(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  target: MerchandiseStaffTarget,
) {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined || (target.orderIds.length === 0 && target.productIds.length === 0)) {
    return;
  }
  const store = { legalEntityId, tenantId: scope.tenantId };
  const { orderRows, productRows } = yield* Effect.all(
    {
      orderRows: orderStaffRowsOf(transaction, store, target.orderIds),
      productRows: productStaffRowsOf(transaction, store, target.productIds),
    },
    // Both read on the one business transaction connection.
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  const failures = {
    CoreSearchProjectionInvalid: refused,
    CoreSearchProjectionUnavailable: refused,
    CoreSearchStaffNotProvisioned: refused,
  } as const;
  yield* Effect.forEach(
    orderRows,
    (row) =>
      writeOrder(transaction, scope, row).pipe(
        Effect.catchTags({ ...failures, OrderStaffIndexContradictoryGrants: refused }),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    productRows,
    (row) =>
      writeProduct(transaction, scope, row).pipe(
        Effect.catchTags({ ...failures, ProductStaffIndexContradictoryGrants: refused }),
      ),
    { concurrency: 1, discard: true },
  );
});

/** Every order and product of the company: a demo reset writes these before and after it. */
export const merchandiseStaffIdsOf = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  scope.legalEntityId === undefined
    ? Effect.succeed(NOTHING)
    : companyStaffIds(transaction, { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId }).pipe(
        Effect.map(({ orderIds, productIds }): MerchandiseStaffTarget => ({ orderIds, productIds })),
        Effect.mapError(unavailable),
      );

/** Records backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;
/** The system principal Merchandise's first builds run as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000d201';

const companyOf = (transaction: ScopedTransactionExecutor) => ({
  legalEntityId: transaction.scope.legalEntityId ?? '',
  tenantId: transaction.scope.tenantId,
});

/** The first build of the Order unit: every company's orders shown to staff, read in that company's session. */
const OrderStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: OrderStaffRow, rebuildEpoch, scope) =>
    Option.match(row.view, {
      onNone: () => Effect.void,
      onSome: (view) => backfillOrderStaffIndexEntry(orderStaffIndexEntry(row, view), rebuildEpoch, scope),
    }),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: (transaction, afterId, limit) => orderStaffPage(transaction, companyOf(transaction), afterId, limit),
  resourceId: (row) => row.id,
  unit: orderStaffIndexUnit,
});

/** The first build of the Product unit: every company's products, read in that company's session. */
const ProductStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: ProductStaffRow, rebuildEpoch, scope) =>
    Option.match(row.view, {
      onNone: () => Effect.void,
      onSome: (view) => backfillProductStaffIndexEntry(productStaffIndexEntry(row, view), rebuildEpoch, scope),
    }),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: (transaction, afterId, limit) => productStaffPage(transaction, companyOf(transaction), afterId, limit),
  resourceId: (row) => row.id,
  unit: productStaffIndexUnit,
});

/** The first builds of both Merchandise staff units; they serve no route. */
export const MerchandiseStaffFirstBuildLive = Layer.mergeAll(OrderStaffFirstBuildLive, ProductStaffFirstBuildLive);
