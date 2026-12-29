import { getBrandId } from "@/brand/market-policy";
import { Option, Schema } from "effect";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { readAccount } from "@/ontos/account";
import { readCartProducts } from "@/ontos/catalog-server";
import { readCustomerOrders } from "@/ontos/customer-orders";
import {
  guard,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";
import { resolveReorder } from "@/ontos/reorder";

import { storefrontRuntime } from "@/ontos/runtime";

const decodeReorderRequest = Schema.decodeUnknownOption(
  Schema.Struct({
    orderId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  }),
);
const hasProductId = Schema.is(Schema.String.check(Schema.isMinLength(1)));

const noStore = { "cache-control": "no-store" };

/**
 * Repeat order: the saved order is read for the admitted portal session only (the browser sends just the
 * order id), its lines are resolved against the current catalogue of the active market. Nothing is stored;
 * the browser adds the returned lines to its active cart and the cart quote re-checks them in OntOS.
 */
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    const input = Option.getOrUndefined(decodeReorderRequest(await jsonBody(request, t, lifetime)));
    if (input === undefined) {
      throw new RequestError(400, t.server.reorder.missingOrder);
    }
    const { orderId } = input;
    const account = await readAccount(origin, request.headers.get("cookie"), {
      operation: lifetime,
      responseHeaders,
    });
    if (!account) {
      return Response.json(
        { message: t.server.reorder.signIn },
        { headers: responseHeaders, status: 401 },
      );
    }
    const { orders } = await readCustomerOrders(account, orderId, undefined, {
      operation: lifetime,
    });
    const order = orders.find((entry) => entry.id === orderId);
    if (!order) {
      throw new RequestError(404, t.server.reorder.notFound);
    }
    const lines = order.lines.filter((line) => hasProductId(line.productId));
    const resolution = lines.length
      ? resolveReorder(
          { lines },
          await readCartProducts(lines, { operation: lifetime }),
          getBrandId() === "akros",
        )
      : { items: [], skipped: [] };
    return Response.json(resolution, { headers: responseHeaders });
  } catch (error) {
    return problem(error, t.server.reorder.unavailable, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
