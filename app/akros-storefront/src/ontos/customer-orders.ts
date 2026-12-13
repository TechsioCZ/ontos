import { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { Schema } from "effect";
import "server-only";
import { readRecords } from "./gateway";
import { portalCookie, requestPortal } from "./account";
import type { CustomerAccount } from "./account";
import { orderStatuses } from "./order-model";
import type { CustomerOrder } from "./order-model";

const orderText = Schema.String.check(Schema.isMinLength(1));
const customerOrder = Schema.Struct({
  contact: Schema.optional(
    Schema.Struct({
      email: Schema.String,
      name: Schema.String,
      phone: Schema.optional(Schema.String),
    }),
  ),
  createdAt: Schema.String.check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))),
  customerAccountId: Schema.String,
  deliveryAddress: Schema.optional(
    Schema.Struct({
      city: Schema.String,
      country: Schema.optional(Schema.String),
      postalCode: Schema.String,
      street: Schema.String,
    }),
  ),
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
    Schema.Struct({ currency: Schema.String, marketCode: Schema.String, marketId: Schema.String }),
  ),
  number: orderText,
  pricesIncludeVat: Schema.optional(Schema.Boolean),
  shipping: Schema.optional(
    Schema.Struct({
      label: Schema.String,
      method: Schema.String,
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
interface CustomerOrderLookup {
  customerAccountId: CustomerAccount["id"];
  offset: number;
  orderId?: string;
}

/**
 * Identity is obtained from the admitted portal session by the caller, never request search/body; the session travels
 * along, so the edge admits exactly that customer.
 */
export const readCustomerOrders = async (
  account: CustomerAccount,
  orderId?: string,
  offset = 0,
  options: OperationOptions = {},
): Promise<{ orders: CustomerOrder[]; total: number }> => {
  const lookup: CustomerOrderLookup = {
    customerAccountId: account.id,
    offset,
  };
  if (orderId !== undefined && orderId.length > 0) {
    lookup.orderId = orderId;
  }
  const { cookie, origin } = await requestPortal();
  const body = await readRecords(
    "merchandise",
    "records",
    {
      view: {
        storefront: true,
        storefrontCustomerOrders: lookup,
      },
    },
    { ...options, shopper: { cookie: portalCookie(cookie), origin } },
  );
  if (!isCustomerOrders(body)) {
    throw new Error("OntOS customer order response is malformed");
  }
  for (const order of body.orders) {
    if (order.customerAccountId !== account.id) {
      throw new Error("OntOS customer order response is malformed");
    }
  }
  return { orders: body.orders, total: body.totalOrders };
};
