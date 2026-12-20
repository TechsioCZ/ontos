import type { Operation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import { flow } from "effect/Function";
import "server-only";
import { randomUUID } from "node:crypto";
import { portalCookie, readAccount } from "./account";
import { getActiveMarket, marketReadsFor } from "./active-market";
import { storefrontAction } from "./gateway";
import { requestOrigin } from "./http";
import { MARKET_LOCALE_HEADER } from "./market-locale";
import { onlinePaymentRedirectUrl } from "./mock-payment";
import { isConfirmedOrder } from "./order-answer";

/** The secret submission id this storefront generated for one order request (`sf-` + UUID). */
const PlacementRequestSchema = Schema.Struct({
  clientRequestId: Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u)),
});

export const parsePlacementRequest = flow(
  Schema.decodeUnknownOption(PlacementRequestSchema),
  Option.getOrNull,
);

const isAbandoned = Schema.is(Schema.Struct({ outcome: Schema.Literal("ABANDONED") }));

/** What the browser may learn of a settled submission: only what its confirmation or payment needs. */
export type Placement =
  | { orderId: string; orderNumber: string; paymentRedirectUrl?: string; state: "placed" }
  | { state: "not-placed" };

/**
 * Settles a submission whose answer the browser lost, by its secret id alone, never by its request body: OntOS answers
 * the order placed for it, or records the submission as abandoned under the same company write lock that places
 * orders, so a send still on its way is refused and "not placed" is final. A customer's order is answered only to the
 * signed-in customer (the edge checks the session). Throws when OntOS cannot answer or refuses to.
 */
export const settleSubmission = async (
  request: Request,
  clientRequestId: string,
  operation: Operation,
  responseHeaders: Headers,
): Promise<Placement> => {
  const reads = { operation };
  const [market, account] = await Promise.all([
    getActiveMarket(marketReadsFor(operation)),
    readAccount(requestOrigin(request), request.headers.get("cookie"), {
      ...reads,
      responseHeaders,
    }),
  ]);
  const command =
    account === null
      ? { _tag: "AbandonStorefrontSubmission", clientRequestId }
      : { _tag: "AbandonStorefrontSubmission", clientRequestId, customerAccountId: account.id };
  // The command checks no catalog revision; the payload's revision is not read. Every attempt is its own invocation:
  // settling is idempotent under the owner's lock, and a stored first answer (or a key reused with another account)
  // must never replace the current one.
  const answer = await storefrontAction(
    "/currency-aware/orders",
    { command, expectedRevision: 0 },
    `sf-${clientRequestId}-settle-${randomUUID()}`,
    {
      ...reads,
      shopper: {
        cookie: portalCookie(request.headers.get("cookie")),
        origin: requestOrigin(request),
      },
    },
  );
  if (isAbandoned(answer)) {
    return { state: "not-placed" };
  }
  if (!isConfirmedOrder(answer)) {
    throw new Error("OntOS did not settle the submission");
  }
  const paymentRedirectUrl = onlinePaymentRedirectUrl(answer, {
    currency: market.currency,
    locale: request.headers.get(MARKET_LOCALE_HEADER),
  });
  const placed = {
    orderId: answer.orderId,
    orderNumber: answer.orderNumber,
    state: "placed",
  } as const;
  return paymentRedirectUrl === undefined ? placed : { ...placed, paymentRedirectUrl };
};
