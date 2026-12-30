import { AkrosPickupBranchSchema } from "@app/merchandise-storefront-contracts/akros-shipping";
import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import {
  OrderCutSnapshotSchema,
  OrderErpDocumentKindSchema,
  OrderShippingSchema,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { Array as EffectArray, Schema } from "effect";
import "server-only";
import { storefrontRead } from "./gateway";
import { portalCookie, requestPortal } from "./account";
import type { CustomerAccount } from "./account";
import { orderStatuses } from "./order-model";
import type { CustomerOrder } from "./order-model";

const orderText = Schema.String.check(Schema.isMinLength(1));
const instant = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value))),
);
/** The ERP's documents and parcels of the order: only what the customer may see, never the ERP's ids or state. */
const customerOrderErpState = Schema.Struct({
  documents: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          dueAt: Schema.optional(instant),
          file: Schema.optional(Schema.Struct({ byteSize: Schema.Int, filename: orderText })),
          issuedAt: Schema.optional(instant),
          kind: OrderErpDocumentKindSchema,
          number: orderText,
          paidMinor: Schema.optional(Schema.Int),
          totalMinor: Schema.optional(Schema.Int),
          variableSymbol: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
  observedAt: instant,
  shipments: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          carrier: Schema.optional(Schema.String),
          packageState: Schema.optional(Schema.String),
          shippedAt: Schema.optional(instant),
          trackingNumber: Schema.optional(Schema.String),
          trackingUrl: Schema.optional(Schema.String.check(Schema.isPattern(/^https:\/\/\S+$/u))),
        }),
      ),
    ),
  ),
});
const customerOrder = Schema.Struct({
  clientRequestId: Schema.optional(Schema.String),
  contact: Schema.optional(
    Schema.Struct({
      email: Schema.String,
      name: Schema.String,
      phone: Schema.optional(Schema.String),
    }),
  ),
  createdAt: instant,
  customerAccountId: Schema.String,
  deliveryAddress: Schema.optional(
    Schema.Struct({
      city: Schema.String,
      country: Schema.optional(Schema.String),
      postalCode: Schema.String,
      street: Schema.String,
    }),
  ),
  erpState: Schema.optional(customerOrderErpState),
  history: Schema.optional(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          after: Schema.optional(Schema.String),
          at: Schema.String,
          before: Schema.optional(Schema.String),
          kind: Schema.String,
          reason: Schema.optional(Schema.String),
        }),
      ),
    ),
  ),
  id: orderText,
  lines: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        cut: Schema.optionalKey(OrderCutSnapshotSchema),
        productId: Schema.String,
        productName: Schema.String,
        quantity: Schema.Number,
        sku: Schema.String,
        unitPriceMinor: Schema.Number,
        variantId: Schema.optional(Schema.String),
        variantName: Schema.optional(Schema.String),
        vatRate: Schema.Number,
      }),
    ),
  ),
  market: Schema.optional(
    Schema.Struct({
      currency: MarketCurrencySchema,
      marketCode: Schema.String,
      marketId: Schema.String,
    }),
  ),
  note: Schema.optional(Schema.String),
  number: orderText,
  payment: Schema.optional(
    Schema.Struct({
      label: Schema.String,
      method: Schema.String,
      priceMinor: Schema.Number,
      status: Schema.optional(
        Schema.Literals(["UNPAID", "PENDING", "PAID", "FAILED", "CANCELLED"]),
      ),
    }),
  ),
  pricesIncludeVat: Schema.optional(Schema.Boolean),
  shipping: Schema.optional(
    Schema.Struct({
      fromMinor: OrderShippingSchema.fields.fromMinor,
      label: Schema.String,
      method: Schema.String,
      pickupBranch: Schema.optionalKey(AkrosPickupBranchSchema),
      priceMinor: Schema.Number,
      vatRate: Schema.Number,
    }),
  ),
  status: Schema.Literals(orderStatuses),
  totalMinor: Schema.Int,
  totalVatMinor: Schema.Number,
  updatedAt: Schema.String,
});
const isCustomerOrders = Schema.is(
  Schema.Struct({
    orders: Schema.mutable(Schema.Array(customerOrder)),
    totalOrders: Schema.Int,
  }),
);
export const customerOrderPage = (
  account: CustomerAccount,
  body: { orders: CustomerOrder[]; totalOrders: number },
) => {
  const orders = body.orders.map((order) => {
    if (order.customerAccountId !== account.id) {
      throw new Error("OntOS customer order response is malformed");
    }
    const { erpState } = order;
    if (erpState?.documents === undefined) {
      return order;
    }
    // The owner serves the first PDF matching this order, kind and number, even after a repeated report.
    const documents = EffectArray.dedupeWith(
      erpState.documents,
      (a, b) => a.kind === b.kind && a.number === b.number,
    );
    return { ...order, erpState: { ...erpState, documents } };
  });
  return { orders, total: body.totalOrders };
};

const readOrderBody = async (
  orderId: string | undefined,
  offset: number,
  options: OperationOptions,
) => {
  const query = new URLSearchParams({ offset: String(offset) });
  if (orderId !== undefined && orderId.length > 0) {
    query.set("orderId", orderId);
  }
  const { cookie, origin } = await requestPortal();
  const body = await storefrontRead(
    `/currency-aware/merchandise/customer-orders?${query.toString()}`,
    undefined,
    {
      ...options,
      shopper: { cookie: portalCookie(cookie), origin },
    },
  );
  if (!isCustomerOrders(body)) {
    throw new Error("OntOS customer order response is malformed");
  }
  return body;
};

/**
 * The orders of the customer the presented portal session proves: the edge asks the portal realm for the account and
 * reads only its orders (`GET /storefront/v1/currency-aware/merchandise/customer-orders`); the storefront never names the customer.
 */
export const readCustomerOrders = async (
  account: CustomerAccount | Promise<CustomerAccount>,
  orderId?: string,
  offset = 0,
  options: OperationOptions = {},
): Promise<{ orders: CustomerOrder[]; total: number }> => {
  const pending = Promise.allSettled([readOrderBody(orderId, offset, options)]);
  const admitted = await account;
  const [result] = await pending;
  if (result.status === "rejected") {
    throw result.reason;
  }
  return customerOrderPage(admitted, result.value);
};

const invoicesOf = (order: CustomerOrder) => {
  const summary: Pick<CustomerOrder, "id" | "number" | "market"> = {
    id: order.id,
    number: order.number,
  };
  if (order.market !== undefined) {
    summary.market = order.market;
  }
  return (order.erpState?.documents ?? []).flatMap((document) =>
    document.kind === "INVOICE" || document.kind === "DEPOSIT_INVOICE"
      ? [{ document, order: summary }]
      : [],
  );
};

/** Issue dates can cross order pages, so paginate only after merging the session's orders. */
export const readCustomerInvoices = async (
  account: CustomerAccount,
  requestedPage: number,
  readOrders: (
    customer: CustomerAccount,
    id?: string,
    offset?: number,
  ) => ReturnType<typeof readCustomerOrders> = readCustomerOrders,
) => {
  // A new order can shift the offsets between reads. Keep one snapshot per order.
  const byOrder = new Map<string, ReturnType<typeof invoicesOf>>();
  const collect = async (offset: number): Promise<void> => {
    const { orders, total } = await readOrders(account, undefined, offset);
    for (const order of orders) {
      byOrder.set(order.id, invoicesOf(order));
    }
    const next = offset + orders.length;
    if (next < total && orders.length > 0) {
      await collect(next);
    }
  };
  await collect(0);
  const invoices = [...byOrder.values()].flat();
  const issued = ({ document }: (typeof invoices)[number]) =>
    document.issuedAt === undefined ? Number.NEGATIVE_INFINITY : Date.parse(document.issuedAt);
  invoices.sort(
    (a, b) =>
      issued(b) - issued(a) ||
      b.document.number.localeCompare(a.document.number) ||
      a.order.id.localeCompare(b.order.id),
  );
  const size = 20;
  const pages = Math.ceil(invoices.length / size);
  const page =
    Number.isSafeInteger(requestedPage) && requestedPage > 0
      ? Math.min(requestedPage, Math.max(1, pages))
      : 1;
  return { invoices: invoices.slice((page - 1) * size, page * size), page, pages };
};
