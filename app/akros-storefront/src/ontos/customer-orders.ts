import { AkrosPickupBranchSchema } from "@app/merchandise-storefront-contracts/akros-shipping";
import { MarketCurrencySchema } from "@app/merchandise-storefront-contracts/market-offers";
import {
  OrderCutSnapshotSchema,
  OrderErpDocumentKindSchema,
  OrderShippingSchema,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import { OWNER_WORK_LIMIT } from "@ontos/storefront-runtime";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { Array as EffectArray, Schema } from "effect";
import "server-only";
import { OntosError, portalRoute } from "./gateway";
import { portalCookie, portalOwnerOptions, requestPortal, requireCustomerAccount } from "./account";
import type { CustomerAccount, PortalRequestOptions } from "./account";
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
const MALFORMED_ORDERS = "OntOS customer order response is malformed";
export const customerOrderPage = (
  account: Pick<CustomerAccount, "id">,
  body: { orders: CustomerOrder[]; totalOrders: number },
) => {
  const orders = body.orders.map((order) => {
    if (order.customerAccountId !== account.id) {
      throw new Error(MALFORMED_ORDERS);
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

/**
 * The orders of the customer the presented portal session proves, or null when it proves none. The edge itself asks the
 * portal realm for the account and reads only its orders, so this one read is also the admission: the storefront never
 * names the customer and needs no account read of its own.
 */
export const readSessionOrders = async (
  orderId?: string,
  offset = 0,
  options: PortalRequestOptions = {},
  portal: Awaited<ReturnType<typeof requestPortal>> | null = null,
) => {
  const { cookie: presented, origin } = portal ?? (await requestPortal());
  const cookie = portalCookie(presented);
  if (cookie === "") {
    return null;
  }
  const query = new URLSearchParams({ offset: String(offset) });
  if (orderId !== undefined && orderId.length > 0) {
    query.set("orderId", orderId);
  }
  const response = await portalRoute(
    {
      body: null,
      cookie,
      idempotencyKey: null,
      method: "GET",
      origin,
      path: `/currency-aware/merchandise/customer-orders?${query.toString()}`,
    },
    portalOwnerOptions(options),
  );
  // The gateway raises a refusal of the storefront itself; a 401 left here refuses the shopper's session.
  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new OntosError("Customer orders owner refused the request", response.status);
  }
  const body: unknown = await response.json();
  if (!isCustomerOrders(body)) {
    throw new Error(MALFORMED_ORDERS);
  }
  return customerOrderPage({ id: body.orders.at(0)?.customerAccountId ?? "" }, body);
};

/** A page's orders. Only a refused session asks the portal why, to offer the sign-in or the unfinished registration. */
export const requireCustomerOrders = async (orderId?: string, offset?: number) => {
  const page = await readSessionOrders(orderId, offset);
  if (page !== null) {
    return page;
  }
  await requireCustomerAccount();
  throw new OntosError("Customer session changed while its orders were read", 503);
};

/** The session's orders for a caller that needs the account as well: both must name the same customer. */
export const readCustomerOrders = async (
  account: CustomerAccount | Promise<CustomerAccount>,
  orderId?: string,
  offset = 0,
  options: OperationOptions = {},
): Promise<{ orders: CustomerOrder[]; total: number }> => {
  const pending = Promise.allSettled([readSessionOrders(orderId, offset, options)]);
  const admitted = await account;
  const [result] = await pending;
  if (result.status === "rejected") {
    throw result.reason;
  }
  const page = result.value;
  if (page === null || page.orders.some((order) => order.customerAccountId !== admitted.id)) {
    throw new Error(MALFORMED_ORDERS);
  }
  return page;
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
  requestedPage: number,
  readOrders: typeof requireCustomerOrders = requireCustomerOrders,
) => {
  // A new order can shift the offsets between reads. Keep one snapshot per order.
  const byOrder = new Map<string, ReturnType<typeof invoicesOf>>();
  let customer: string | undefined;
  const keep = (orders: readonly CustomerOrder[]) => {
    for (const order of orders) {
      customer ??= order.customerAccountId;
      if (order.customerAccountId !== customer) {
        throw new Error(MALFORMED_ORDERS);
      }
      byOrder.set(order.id, invoicesOf(order));
    }
  };
  const first = await readOrders(undefined, 0);
  keep(first.orders);
  // The first page tells how many orders there are and how many a page holds: the later pages do not wait for each other.
  const step = first.orders.length;
  const collect = async (from: number, total: number): Promise<void> => {
    const offsets = Array.from(
      { length: OWNER_WORK_LIMIT },
      (_, page) => from + page * step,
    ).filter((offset) => offset < total);
    if (offsets.length === 0) {
      return;
    }
    const pages = await Promise.all(
      offsets.map(async (offset) => await readOrders(undefined, offset)),
    );
    for (const { orders } of pages) {
      keep(orders);
    }
    if (pages.every(({ orders }) => orders.length > 0)) {
      await collect(from + offsets.length * step, Math.max(...pages.map((page) => page.total)));
    }
  };
  if (step > 0) {
    await collect(step, first.total);
  }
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
