import {
  AkrosParcelSettingsSchema,
  AkrosPickupLocationsSchema,
} from "@app/merchandise-storefront-contracts/akros-shipping";
import { Effect, Option, Result, Schema } from "effect";
import { createSharedReader } from "./shared-read";
import { catalogRevision } from "./catalog-server";
import type { Operation, OperationOptions } from "@ontos/storefront-runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { getBrandId } from "@/brand/market-policy";
import { ShippingFromMinorSchema } from "./cart-quote";
import type { ActiveMarket, MarketReadOperation } from "./market";
import { getActiveMarket, marketReadsFor } from "./active-market";
import { hasRenderLifetime, renderOperation } from "./render-operation";
import { onlinePaymentGateway } from "./config";
import { isComgateCurrency } from "./comgate";
import { storefrontRead } from "./gateway";
import { storefrontRuntime } from "./runtime";

/** A zero charge for AKROS TOPTRANS is never a free rate, even above the parcel threshold. */
export const isShippingPrice = (
  method: string | undefined,
  priceMinor: number | undefined,
  fromMinor: number | undefined,
) => {
  if (method !== "TOPTRANS" || getBrandId() !== "akros") {
    return fromMinor === undefined;
  }
  return fromMinor === undefined ? priceMinor !== undefined && priceMinor > 0 : priceMinor === 0;
};

const CheckoutOptions = Schema.Struct({
  carrierTrackingAvailable: Schema.Boolean,
  parcelTariffs: Schema.optionalKey(AkrosParcelSettingsSchema),
  paymentAvailable: Schema.Boolean,
  paymentMethods: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        /** The offered shipping methods this payment goes with; OntOS refuses any other pairing. */
        shippingMethodIds: Schema.Array(Schema.String),
        title: Schema.String,
      }).check(
        Schema.makeFilter(
          (payment) =>
            !payment.shippingMethodIds.includes("TOPTRANS") ||
            getBrandId() !== "akros" ||
            (payment.id !== "ONLINE_GATEWAY" && payment.priceMinor === 0),
        ),
      ),
    ),
  ),
  shippingMethods: Schema.mutable(
    Schema.Array(
      Schema.Struct({
        fromMinor: Schema.optionalKey(ShippingFromMinorSchema),
        id: Schema.String,
        pickupBranches: Schema.optionalKey(AkrosPickupLocationsSchema),
        priceMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        title: Schema.String,
      }).check(
        Schema.makeFilter(({ fromMinor, id, priceMinor }) =>
          isShippingPrice(id, priceMinor, fromMinor),
        ),
      ),
    ),
  ),
});
const decodeCheckoutOptions = Schema.decodeUnknownOption(
  Schema.Struct({
    checkout: Schema.declare(Schema.is(CheckoutOptions)),
    market: Schema.optionalKey(
      Schema.NullOr(Schema.Struct({ marketId: Schema.optionalKey(Schema.String) })),
    ),
    revision: Schema.Int,
  }),
);

/** Local gateway configuration may remove a card offer, never restore one the owner withheld. */
const withOnlineOffer = (
  checkout: typeof CheckoutOptions.Type,
  gateway: ReturnType<typeof onlinePaymentGateway>,
): typeof CheckoutOptions.Type => ({
  ...checkout,
  paymentMethods: checkout.paymentMethods.filter(
    (method) =>
      method.id !== "ONLINE_GATEWAY" || (gateway !== null && method.shippingMethodIds.length > 0),
  ),
});

const loadOptions = async (
  { currency, marketId }: Pick<ActiveMarket, "currency" | "marketId">,
  operation: Operation,
) => {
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
      await storefrontRead("/currency-aware/merchandise/records", { view }, { operation }),
    ),
  );
  if (body === undefined || body.market?.marketId !== marketId) {
    throw new Error("OntOS checkout options response is malformed");
  }
  const gateway = onlinePaymentGateway();
  return {
    options: withOnlineOffer(
      body.checkout,
      gateway === "comgate" && !isComgateCurrency(currency) ? null : gateway,
    ),
    revision: body.revision,
  };
};

// Only the information page uses these public tariffs. Checkout and orders always call the owner.
const tariffs = createSharedReader<typeof CheckoutOptions.Type>();
export const readDisplayTariffs = async () => {
  const caller = renderOperation();
  const [{ currency, marketId }, generation] = await Promise.all([
    getActiveMarket(marketReadsFor(caller)),
    catalogRevision(caller),
  ]);
  return await tariffs(
    JSON.stringify([marketId, currency]),
    60_000,
    async (operation) => {
      const { options } = await loadOptions({ currency, marketId }, operation);
      return options;
    },
    { caller, generation, stale: true, waitMs: 0 },
  );
};

/** The market's current shipping and payment offer with the catalog revision the owner answered it at. */
export const readCheckoutOffer = async (
  options: OperationOptions = {},
  marketReads?: MarketReadOperation,
): Promise<Awaited<ReturnType<typeof loadOptions>>> => {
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
    const result = await storefrontRuntime.runPromise(
      operation.run(
        Effect.tryPromise(async () => {
          const { currency, marketId } = await getActiveMarket(
            marketReads ?? marketReadsFor(operation),
          );
          return await loadOptions({ currency, marketId }, operation);
        }).pipe(Effect.result),
      ),
    );
    return Result.getOrThrowWith(result, (failure) => failure.cause);
  } finally {
    if (operation !== base) {
      operation.dispose();
    }
    if (standalone) {
      base.dispose();
    }
  }
};

/** Shipping methods of the request's market: merchandise converts their prices into the market currency. */
export const readCheckoutOptions = async (
  options: OperationOptions = {},
): Promise<typeof CheckoutOptions.Type> => {
  const offer = await readCheckoutOffer(options);
  return offer.options;
};
