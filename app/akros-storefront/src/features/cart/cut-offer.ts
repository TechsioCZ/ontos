import { customerCartHeaders } from "@/features/account/header-session";
import { OrderCutSnapshotSchema } from "@app/merchandise-storefront-contracts/merchandise-model";
import { Schema } from "effect";
import type { CartItemSnapshot, CartLine } from "@/features/cart/cart-state";
import type { CatalogPurchaseVariant } from "@/ontos/catalog-types";
import { marketRequestHeaders } from "@/ontos/market-locale";

const offerResponse = Schema.Struct({
  canCheckout: Schema.Boolean,
  cart: Schema.optionalKey(
    Schema.Struct({
      lines: Schema.Array(Schema.Struct({ cutQuote: Schema.optionalKey(OrderCutSnapshotSchema) })),
    }),
  ),
  issues: Schema.optionalKey(Schema.Array(Schema.String)),
  lineIssues: Schema.optionalKey(Schema.Array(Schema.Struct({ code: Schema.String }))),
  totals: Schema.optionalKey(Schema.NullOr(Schema.Struct({ netMinor: Schema.Int }))),
});
const isOfferResponse = Schema.is(offerResponse);

export interface CutOffer {
  key: string;
  line?: CartLine;
  message?: string;
  netMinor?: number;
  retryable?: boolean;
}

interface CutOfferRequest {
  cartItem: CartItemSnapshot;
  cutKey: string;
  cutLength: number;
  cutPieces: number;
  insufficientBars: string;
  unavailable: string;
  unverifiedBars: string;
  variant: CatalogPurchaseVariant;
}

export const toCutOffer = (
  body: typeof offerResponse.Type,
  line: CartLine,
  cut: NonNullable<CartLine["cut"]>,
  request: CutOfferRequest,
  response: Response,
): CutOffer => {
  const { cutKey, insufficientBars, unavailable, unverifiedBars } = request;
  const confirmed = body.cart?.lines[0]?.cutQuote;
  if (
    response.ok &&
    body.canCheckout &&
    confirmed?.cutLengthMm === cut.cutLengthMm &&
    confirmed.pieceCount === cut.pieceCount
  ) {
    return { key: cutKey, line: { ...line, cutQuote: confirmed }, netMinor: body.totals?.netMinor };
  }
  const code = body.lineIssues?.[0]?.code;
  const stockIssue = code === "INSUFFICIENT_STOCK" || code === "OUT_OF_STOCK";
  const stockUnverified = code === "AVAILABILITY_UNKNOWN";
  const message = stockUnverified ? unverifiedBars : (body.issues?.[0] ?? unavailable);
  return {
    key: cutKey,
    message: stockIssue ? insufficientBars : message,
    retryable: response.status >= 500 || code === undefined || stockUnverified,
  };
};

const loadCutOffer = async (request: CutOfferRequest, signal: AbortSignal): Promise<CutOffer> => {
  const { cartItem, cutKey, cutLength, cutPieces, unavailable, variant } = request;
  const quantity = (cutLength * cutPieces) / 1000;
  const [tier] = variant.priceTiers
    .filter((entry) => entry.minimumQuantity <= quantity)
    .toSorted((left, right) => right.minimumQuantity - left.minimumQuantity);
  const cut = { cutLengthMm: cutLength, pieceCount: cutPieces };
  const line: CartLine = {
    ...cartItem,
    cut,
    priceMinor: tier?.priceMinor ?? variant.priceMinor,
    quantity,
  };
  try {
    const response = await fetch("/api/ontos/cart", {
      body: JSON.stringify({ cart: { lines: [line], version: 3 } }),
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        ...marketRequestHeaders(),
        ...customerCartHeaders(),
      },
      method: "POST",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status >= 500) {
      return { key: cutKey, message: unavailable, retryable: true };
    }
    // Quote refusals (4xx) carry the issue the buyer sees, so their body is read like a success.
    const body: unknown = await response.json();
    if (isOfferResponse(body)) {
      return toCutOffer(body, line, cut, request, response);
    }
  } catch {
    return { key: cutKey, message: unavailable, retryable: true };
  }
  return { key: cutKey, message: unavailable, retryable: true };
};

export const subscribeCutOffer = (
  enabled: boolean,
  request: CutOfferRequest,
  onOffer: (offer: CutOffer) => void,
) => {
  const controller = new AbortController();
  const refresh = async () => {
    const offer = await loadCutOffer(request, controller.signal);
    if (!controller.signal.aborted) {
      onOffer(offer);
    }
  };
  const timer = enabled
    ? window.setTimeout(() => {
        void refresh();
      }, 180)
    : undefined;
  return () => {
    window.clearTimeout(timer);
    controller.abort();
  };
};
