import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { OrderNumberSchema } from '@app/commerce-order-contracts/order-invoice';
import { and, count, desc, eq, inArray, isNull } from 'drizzle-orm';
import { Array as Arr, BigDecimal, DateTime, Effect, Option, Order, Schema } from 'effect';

import type {
  ImportOrderInvoicesResult,
  OrderInvoiceImportOutcome,
  OrderInvoiceRow,
} from '../../shared/actions/import-order-invoices.ts';
import { OrderInvoiceImportRejected } from '../../shared/actions/import-order-invoices.ts';
import { commitmentAttempts, committedOrders, orderInvoices } from '../db/schema.ts';

const unavailable = (cause?: unknown) => {
  const failure = new OrderInvoiceImportRejected({
    code: 'order_invoice_unavailable',
    reason: 'Order invoices are unavailable',
  });
  return cause === undefined ? failure : Object.defineProperty(failure, 'cause', { value: cause });
};

/** The verified tenant and selling Legal Entity this transaction was opened for. */
const ownerScopeOf = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  scope.legalEntityId === undefined ||
  transaction.scope.tenantId !== scope.tenantId ||
  transaction.scope.legalEntityId !== scope.legalEntityId
    ? Effect.fail(
        new OrderInvoiceImportRejected({
          code: 'order_invoice_permission_denied',
          reason: 'A verified selling Legal Entity is required',
        }),
      )
    : Effect.succeed({ legalEntityId: scope.legalEntityId, tenantId: scope.tenantId });

type OwnerScope = Effect.Success<ReturnType<typeof ownerScopeOf>>;
type InvoiceRecord = typeof orderInvoices.$inferSelect;

const valuesOf = (row: OrderInvoiceRow) => ({
  amount: row.amount,
  currencyCode: row.currencyCode,
  issuedAt: row.issuedAt,
  sourceIssuerId: row.source.issuerId,
  sourceRecordId: row.source.recordId,
  sourceRecordNamespace: row.source.recordNamespace,
  sourceRouteScope: row.source.routeScope,
});

const sameAmount = (left: string, right: string): boolean =>
  BigDecimal.fromString(left).pipe(
    Option.zipWith(BigDecimal.fromString(right), BigDecimal.equals),
    Option.getOrElse(() => false),
  );

const unchanged = (stored: InvoiceRecord, row: OrderInvoiceRow): boolean => {
  const { amount, ...stated } = valuesOf(row);
  return (
    sameAmount(stored.amount, amount) &&
    stored.currencyCode === stated.currencyCode &&
    stored.issuedAt === stated.issuedAt &&
    stored.sourceIssuerId === stated.sourceIssuerId &&
    stored.sourceRecordId === stated.sourceRecordId &&
    stored.sourceRecordNamespace === stated.sourceRecordNamespace &&
    stored.sourceRouteScope === stated.sourceRouteScope
  );
};

// Neither part admits a control character, so the separator cannot make two keys equal.
const byInvoiceKey = Order.mapInput(
  Order.String,
  ({ row }: { readonly row: OrderInvoiceRow }) => `${row.orderNumber}\n${row.invoiceNumber}`,
);
const isOrderNumber = Schema.is(OrderNumberSchema);

/*
 * Every write is an insert that cannot conflict or an update of one locked row, so a row never aborts the
 * transaction and the outcome of one row does not depend on the others.
 */
const writeInvoice = Effect.fn('OrderInvoices.write')(function* writeInvoice(
  transaction: ScopedTransactionExecutor,
  ownerScope: OwnerScope,
  row: OrderInvoiceRow,
) {
  const now = DateTime.toDateUtc(yield* trustedNow.pipe(Effect.orDie));
  const inserted = yield* transaction
    .insert(orderInvoices)
    .values({
      ...ownerScope,
      ...valuesOf(row),
      createdAt: now,
      invoiceNumber: row.invoiceNumber,
      orderNumber: row.orderNumber,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning({ invoiceNumber: orderInvoices.invoiceNumber })
    .pipe(Effect.mapError(unavailable));
  if (inserted.length > 0) {
    return 'CREATED';
  }
  const key = and(
    eq(orderInvoices.tenantId, ownerScope.tenantId),
    eq(orderInvoices.legalEntityId, ownerScope.legalEntityId),
    eq(orderInvoices.orderNumber, row.orderNumber),
    eq(orderInvoices.invoiceNumber, row.invoiceNumber),
  );
  const [stored] = yield* transaction
    .select()
    .from(orderInvoices)
    .where(key)
    .for('update')
    .pipe(Effect.mapError(unavailable));
  if (stored === undefined) {
    return yield* unavailable();
  }
  if (unchanged(stored, row)) {
    return 'UNCHANGED';
  }
  yield* transaction
    .update(orderInvoices)
    .set({ ...valuesOf(row), updatedAt: now })
    .where(key)
    .pipe(Effect.mapError(unavailable));
  return 'UPDATED';
});

export interface OrderInvoiceImportServices {
  readonly importInvoices: (rows: readonly OrderInvoiceRow[]) => Effect.Effect<
    ImportOrderInvoicesResult & {
      /** The committed Orders the batch named, each once. */
      readonly orderIds: readonly string[];
    },
    OrderInvoiceImportRejected
  >;
}

export const makeOrderInvoiceImport = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
): OrderInvoiceImportServices => ({
  importInvoices: Effect.fn('OrderInvoices.import')(function* importInvoices(rows: readonly OrderInvoiceRow[]) {
    const ownerScope = yield* ownerScopeOf(transaction, scope);
    const numbers = Arr.dedupe(rows.flatMap(({ orderNumber }) => (isOrderNumber(orderNumber) ? [orderNumber] : [])));
    const orders =
      numbers.length === 0
        ? []
        : yield* transaction
            .select({ orderId: committedOrders.orderId, orderNumber: committedOrders.orderNumber })
            .from(committedOrders)
            .where(
              and(
                eq(committedOrders.tenantId, ownerScope.tenantId),
                eq(committedOrders.legalEntityId, ownerScope.legalEntityId),
                inArray(committedOrders.orderNumber, numbers),
              ),
            )
            .pipe(Effect.mapError(unavailable));
    const known = new Set(orders.map(({ orderNumber }) => orderNumber));
    // One lock order for every batch, so that two overlapping batches cannot deadlock; answers keep request order.
    const written = yield* Effect.forEach(
      Arr.sort(
        rows.map((row, position) => ({ position, row })),
        byInvoiceKey,
      ),
      ({ position, row }) =>
        (known.has(row.orderNumber)
          ? writeInvoice(transaction, ownerScope, row)
          : Effect.succeed('ORDER_NOT_FOUND' as const)
        ).pipe(
          Effect.map((outcome: OrderInvoiceImportOutcome) => ({
            invoiceNumber: row.invoiceNumber,
            orderNumber: row.orderNumber,
            outcome,
            position,
          })),
        ),
      { concurrency: 1 },
    );
    return {
      items: Arr.sort(
        written,
        Order.mapInput(Order.Number, ({ position }: (typeof written)[number]) => position),
      ).map(({ position: _position, ...item }) => item),
      orderIds: orders.map(({ orderId }) => orderId),
    };
  }),
});

export const orderInvoiceImportServices = (transaction: ScopedTransactionExecutor, scope: OperationalScope) =>
  Effect.succeed(makeOrderInvoiceImport(transaction, scope));

/** The invoices of the Orders the verified Principal placed, newest first. No request names another buyer. */
export const readBuyerInvoices = Effect.fn('OrderInvoices.readForBuyer')(function* readBuyerInvoices(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  page: { readonly limit: number; readonly offset: number },
) {
  const ownerScope = yield* ownerScopeOf(transaction, scope);
  const ownOrders = and(
    eq(orderInvoices.tenantId, ownerScope.tenantId),
    eq(orderInvoices.legalEntityId, ownerScope.legalEntityId),
    // Direct purchases require a current D43 visibility decision, unavailable on the legacy route.
    isNull(commitmentAttempts.submissionId),
    eq(commitmentAttempts.buyerPrincipalId, scope.principalId),
  );
  const orderOfInvoice = and(
    eq(committedOrders.tenantId, orderInvoices.tenantId),
    eq(committedOrders.legalEntityId, orderInvoices.legalEntityId),
    eq(committedOrders.orderNumber, orderInvoices.orderNumber),
  );
  const attemptOfOrder = and(
    eq(commitmentAttempts.tenantId, committedOrders.tenantId),
    eq(commitmentAttempts.legalEntityId, committedOrders.legalEntityId),
    eq(commitmentAttempts.attemptId, committedOrders.attemptId),
  );
  const [[total], invoices] = yield* Effect.all(
    [
      transaction
        .select({ value: count() })
        .from(orderInvoices)
        .innerJoin(committedOrders, orderOfInvoice)
        .innerJoin(commitmentAttempts, attemptOfOrder)
        .where(ownOrders)
        .pipe(Effect.mapError(unavailable)),
      transaction
        .select({
          amount: orderInvoices.amount,
          currencyCode: orderInvoices.currencyCode,
          invoiceNumber: orderInvoices.invoiceNumber,
          issuedAt: orderInvoices.issuedAt,
          orderNumber: orderInvoices.orderNumber,
        })
        .from(orderInvoices)
        .innerJoin(committedOrders, orderOfInvoice)
        .innerJoin(commitmentAttempts, attemptOfOrder)
        .where(ownOrders)
        .orderBy(desc(orderInvoices.issuedAt), desc(orderInvoices.orderNumber), desc(orderInvoices.invoiceNumber))
        .limit(page.limit)
        .offset(page.offset)
        .pipe(Effect.mapError(unavailable)),
    ],
    // One transaction connection: the two reads run in turn.
    { concurrency: 1 },
  );
  return { count: total?.value ?? 0, invoices, limit: page.limit, offset: page.offset };
});
