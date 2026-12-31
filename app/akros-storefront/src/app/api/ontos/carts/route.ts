import "server-only";
import { randomUUID } from "node:crypto";
import {
  CartSnapshotSchema,
  SaveCustomerCartsPayloadSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import { createOperation, isOperationError } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import {
  FAILED_QUOTE,
  NO_CHOICE,
  OPENING_QUOTE_HEADER,
  requestedChoices,
} from "@/lib/opening-quote";
import type { CheckoutChoice } from "@/lib/opening-quote";
import { portalCookie } from "@/ontos/account";
import { getActiveMarketEntry, marketReadsFor } from "@/ontos/active-market";
import { OntosError, storefrontAction, storefrontRead } from "@/ontos/gateway";
import {
  guard,
  jsonBody,
  problem,
  requestDictionary,
  requestOrigin,
  RequestError,
} from "@/ontos/http";
import { assertCart, quoteCart } from "@/ontos/quote";
import { storefrontRuntime } from "@/ontos/runtime";

const path = "/merchandise/customer-carts";
const headers = { "cache-control": "no-store" };
type Dictionary = ReturnType<typeof requestDictionary>;

/** The owner's verdict on the active cart, or null when there is nothing to verify. */
const quoteActive = async (
  { collection }: typeof CartSnapshotSchema.Type,
  choices: Readonly<Record<string, CheckoutChoice>>,
  t: Dictionary,
  operation: Operation,
) => {
  const active = collection?.carts.find(({ id }) => id === collection.activeCartId);
  if (
    active === undefined ||
    active.cart.lines.length === 0 ||
    active.cart.lines.some((line) => line.cut !== undefined && line.cutQuote === undefined)
  ) {
    return null;
  }
  const { deliveryId, paymentMethodId } = choices[active.id] ?? NO_CHOICE;
  const cart: unknown = active.cart;
  assertCart(cart, t);
  // The owner has just answered this customer's carts, so a refusal from here on is a session that ended meanwhile.
  return await quoteCart(cart, deliveryId, t, { customer: true, operation }, paymentMethodId);
};

/** The operation ended because the shopper left; an expired one still owes the page an answer. */
const wasCancelled = ({ signal }: Operation) => {
  const reason: unknown = signal.reason;
  return signal.aborted && !(isOperationError(reason) && reason.kind !== "cancelled");
};

/** Settles with the verdict, or fails as soon as the operation ends: nothing the verdict waits for can outlast it. */
const verdictWithin = async <A>(verdict: Promise<A>, { signal }: Operation) => {
  const ended = Promise.withResolvers<never>();
  const end = () => {
    ended.reject(signal.reason);
  };
  signal.addEventListener("abort", end, { once: true });
  if (signal.aborted) {
    end();
  }
  try {
    return await Promise.race([verdict, ended.promise]);
  } finally {
    signal.removeEventListener("abort", end);
  }
};

/** The carts at once, then the verdict on the active one. The operation lives until the answer ends. */
const withQuote = (
  snapshot: typeof CartSnapshotSchema.Type,
  choices: Readonly<Record<string, CheckoutChoice>>,
  t: Dictionary,
  operation: Operation,
) => {
  const encoder = new TextEncoder();
  // Started here, inside the request whose session and market it reads.
  const verdict = Promise.allSettled([
    verdictWithin(quoteActive(snapshot, choices, t, operation), operation),
  ]);
  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      operation.dispose();
    },
    start: async (controller) => {
      const line = (
        value: typeof snapshot | Awaited<ReturnType<typeof quoteCart>> | typeof FAILED_QUOTE,
      ) => {
        controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
      };
      line(snapshot);
      const [quote] = await verdict;
      if (wasCancelled(operation)) {
        return;
      }
      if (quote.status === "rejected") {
        // The same report as a refused check of its own; only its answer travels as a line.
        problem(quote.reason, t.server.outage.cart);
        line(FAILED_QUOTE);
      } else if (quote.value !== null) {
        line(quote.value);
      }
      controller.close();
      operation.dispose();
    },
  });
  return new Response(body, {
    headers: { ...headers, "content-type": "application/x-ndjson; charset=utf-8" },
  });
};

const carts = async (request: Request) => {
  const t = requestDictionary(request);
  const operation = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  let streaming = false;
  try {
    if (request.method === "POST") {
      guard(request, t);
    }
    const cookie = portalCookie(request.headers.get("cookie"));
    if (cookie === "") {
      return Response.json({ message: t.server.orders.signIn }, { headers, status: 401 });
    }
    const { marketId } = await getActiveMarketEntry(marketReadsFor(operation));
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
      const choices = requestedChoices(request.headers.get(OPENING_QUOTE_HEADER));
      if (choices === null) {
        return Response.json(snapshot.value, { headers });
      }
      streaming = true;
      return withQuote(snapshot.value, choices, t, operation);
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
    if (!streaming) {
      operation.dispose();
    }
  }
};
export { carts as GET, carts as POST };
