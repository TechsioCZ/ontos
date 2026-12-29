import { isStockQuantity } from "@app/merchandise-storefront-contracts/order-quantity";
import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { getBrandId } from "@/brand/market-policy";
import { channelFor } from "@/ontos/channel";
import { CART_FILE_MAX_ROWS } from "@/features/cart/cart-file";
import { resolveCartImport } from "@/ontos/cart-import";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";

const decodeImportRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    rows: Schema.Array(
      Schema.Struct({
        code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
        quantity: Schema.Finite.check(Schema.isGreaterThan(0), Schema.makeFilter(isStockQuantity)),
        row: Schema.Int.check(Schema.isGreaterThan(0)),
      }),
    ).check(Schema.isMinLength(1), Schema.isMaxLength(CART_FILE_MAX_ROWS)),
  }),
);

const noStore = { "cache-control": "no-store" };

/**
 * Cart import preview: the browser sends the code + quantity rows of the shopper's file, the storefront resolves them
 * against the current catalogue of the active market (exact SKU, current price and stock, quantity corrected to the
 * item's minimum and multiple). Nothing is stored; the browser adds the valid lines to its active cart and the cart
 * quote re-checks them in OntOS.
 */
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    if (request.headers.get("origin") !== requestOrigin(request)) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    // The proxy admits only active company members on B2B. The public retail host has no import endpoint.
    if (getBrandId() === "akros" && channelFor(request.headers.get("host") ?? "") !== "B2B") {
      return new Response(null, { headers: noStore, status: 404 });
    }
    const input = Option.getOrUndefined(decodeImportRequest(await jsonBody(request, t, lifetime)));
    if (input === undefined) {
      throw new RequestError(400, t.server.cartImport.invalid);
    }
    return Response.json(await resolveCartImport(input.rows, { operation: lifetime }), {
      headers: noStore,
    });
  } catch (error) {
    return problem(error, t.server.cartImport.unavailable);
  } finally {
    lifetime.dispose();
  }
};
