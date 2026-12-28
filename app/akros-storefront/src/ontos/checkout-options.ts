import { Effect, Option, Schema } from "effect";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import type { MarketReadOperation } from "./market";
import { getActiveMarket, marketReadsFor } from "./active-market";
import { hasRenderLifetime, renderOperation } from "./render-operation";
import { onlinePaymentGateway } from "./config";
import { isComgateCurrency } from "./comgate";
import { storefrontRead } from "./gateway";
import { storefrontRuntime } from "./runtime";

const CheckoutOptions = Schema.Struct({
  carrierTrackingAvailable: Schema.Boolean,
  paymentAvailable: Schema.Boolean,
  paymentMethods: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        /** The offered shipping methods this payment goes with; OntOS refuses any other pairing. */
        shippingMethodIds: Schema.Array(Schema.String),
        title: Schema.String,
      }),
    ),
  ),
  shippingMethods: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        title: Schema.String,
      }),
    ),
  ),
});
const decodeCheckoutOptions = Schema.decodeUnknownOption(
  Schema.Struct({
    checkout: Schema.declare(Schema.is(CheckoutOptions)),
    market: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ marketId: Schema.optionalKey(Schema.String) })),
    ),
  }),
);

/** Shipping methods of the request's market: merchandise converts their prices into the market currency. */
export const readCheckoutOptions = async (
  options: OperationOptions = {},
  marketReads?: MarketReadOperation,
): Promise<typeof CheckoutOptions.Type> => {
  const standalone = options.operation === undefined && !hasRenderLifetime();
  const base =
    options.operation ??
    (standalone ? storefrontRuntime.runSync(createOperation()) : renderOperation());
  const operation = options.signal
    ? storefrontRuntime.runSync(
        createOperation({
          parent: base,
          signal: AbortSignal.any([base.signal, options.signal]),
        }),
      )
    : base;
  try {
    return await storefrontRuntime.runPromise(
      operation.run(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () => {
            const { currency, marketId } = await getActiveMarket(
              marketReads ?? marketReadsFor(operation),
            );
            const storefront = { storefront: true, storefrontCheckout: true };
            // Without a market (none exists yet) the owner answers in CZK and carries no `market`.
            const view =
              marketId === undefined
                ? storefront
                : {
                    ...storefront,
                    storefrontCatalog: { includeCategories: false, marketId, mode: "categories" },
                  };
            const body = Option.getOrUndefined(
              decodeCheckoutOptions(
                await storefrontRead(
                  "/currency-aware/merchandise/records",
                  { view },
                  { operation },
                ),
              ),
            );
            if (body === undefined || body.market?.marketId !== marketId) {
              throw new Error("OntOS checkout options response is malformed");
            }
            const gateway = onlinePaymentGateway();
            if (gateway === null || (gateway === "comgate" && !isComgateCurrency(currency))) {
              return {
                ...body.checkout,
                paymentMethods: body.checkout.paymentMethods.filter(
                  (method) => method.id !== "ONLINE_GATEWAY",
                ),
              };
            }
            return body.checkout;
          },
        }),
      ),
    );
  } finally {
    if (operation !== base) {
      operation.dispose();
    }
    if (standalone) {
      base.dispose();
    }
  }
};
