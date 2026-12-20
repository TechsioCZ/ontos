import "server-only";
import { randomUUID } from "node:crypto";
import {
  CartSnapshotSchema,
  SaveCustomerCartsPayloadSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { portalCookie } from "@/ontos/account";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { OntosError, storefrontAction, storefrontRead } from "@/ontos/gateway";
import {
  guard,
  jsonBody,
  problem,
  requestDictionary,
  requestOrigin,
  RequestError,
} from "@/ontos/http";
import { storefrontRuntime } from "@/ontos/runtime";

const path = "/merchandise/customer-carts";
const headers = { "cache-control": "no-store" };
const carts = async (request: Request) => {
  const t = requestDictionary(request);
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    if (request.method === "POST") {
      guard(request, t);
    }
    const cookie = portalCookie(request.headers.get("cookie"));
    if (cookie === "") {
      return Response.json({ message: t.server.orders.signIn }, { headers, status: 401 });
    }
    const { marketId } = await getActiveMarket(marketReadsFor(operation));
    if (marketId === undefined) {
      throw new RequestError(409, t.server.market.unavailable);
    }
    const options = {
      operation,
      shopper: {
        cookie,
        origin: requestOrigin(request),
      },
    };
    if (request.method === "GET") {
      const answer = await storefrontRead(
        `${path}?marketId=${encodeURIComponent(marketId)}`,
        undefined,
        options,
      );
      const snapshot = Schema.decodeUnknownOption(CartSnapshotSchema)(answer);
      if (Option.isNone(snapshot) || snapshot.value.marketId !== marketId) {
        return Response.json({ message: t.server.outage.cart }, { headers, status: 503 });
      }
      return Response.json(snapshot.value, { headers });
    }
    // The edge verifies the original account against the current session, even after a different tab signs in.
    const input = Schema.decodeUnknownOption(Schema.toEncoded(SaveCustomerCartsPayloadSchema))(
      await jsonBody(request, t, operation),
    );
    if (Option.isNone(input) || input.value.command.marketId !== marketId) {
      throw new RequestError(400, t.server.request.invalidFormat);
    }
    const answer = await storefrontAction(path, input.value, `sf-carts-${randomUUID()}`, options);
    return Response.json(answer, { headers });
  } catch (error) {
    if (OntosError.is(error) && error.status === 401) {
      return Response.json({ message: t.server.orders.signIn }, { headers, status: 401 });
    }
    if (OntosError.is(error) && error.status === 409) {
      return Response.json({ message: t.server.outage.cart }, { headers, status: 409 });
    }
    return problem(error, t.server.outage.cart);
  } finally {
    operation.dispose();
  }
};
export { carts as GET, carts as POST };
