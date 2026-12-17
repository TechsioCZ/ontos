import type { OperationOptions } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { flow } from "effect/Function";
import "server-only";
import type { MarketReadOperation } from "./market";
import { getActiveMarket } from "./active-market";
import { storefrontRead } from "./gateway";

/** The secret submission id this storefront generated for one order request (`sf-` + UUID). */
const PlacementRequestSchema = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u)),
});

export const parsePlacementRequest = flow(
  Schema.decodeUnknownOption(PlacementRequestSchema),
  Option.getOrNull,
);

const decodeReceipt = Schema.decodeUnknownOption(
  Schema.Struct({
    orders: Schema.Array(
      Schema.Struct({
        channel: Schema.optionalKey(Schema.String),
        clientRequestId: Schema.optionalKey(Schema.String),
        id: Schema.String,
        market: Schema.optionalKey(Schema.Struct({ marketId: Schema.String })),
        number: Schema.String,
      }),
    ),
  }),
);

/** What the browser may learn of a placed order: only what its confirmation page needs. */
export interface PlacedOrder {
  orderId: string;
  orderNumber: string;
}

/**
 * "Was the order of this exact submission placed?", answered by OntOS from the request id alone, never from the
 * request body: a body this server no longer accepts still gets a definite answer. Null when OntOS knows no storefront
 * order of this submission in the request's market (also for an id of another storefront or company); throws when
 * OntOS cannot answer.
 */
export const readPlacedOrder = async (
  clientRequestId: string,
  marketReads: MarketReadOperation,
  options: OperationOptions = {},
): Promise<PlacedOrder | null> => {
  // The owner's guest receipt read: at most the one order whose secret submission id matches.
  const [{ marketId }, raw] = await Promise.all([
    getActiveMarket(marketReads),
    storefrontRead(
      "/merchandise/records",
      {
        view: {
          includeCategories: false,
          limit: 0,
          orderClientRequestId: clientRequestId,
          ordersLimit: 1,
          storefront: true,
        },
      },
      options,
    ),
  ]);
  const receipt = Option.getOrUndefined(decodeReceipt(raw));
  if (receipt === undefined || receipt.orders.length > 1) {
    throw new Error("OntOS order receipt response is malformed");
  }
  const [order] = receipt.orders;
  if (
    order === undefined ||
    order.clientRequestId !== clientRequestId ||
    order.channel !== "STOREFRONT" ||
    order.market?.marketId !== marketId
  ) {
    return null;
  }
  return { orderId: order.id, orderNumber: order.number };
};
