import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import "server-only";
import { portalCookie, readAccount } from "@/ontos/account";
import { getConfig } from "@/ontos/config";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { guard, jsonBody, problem, requestDictionary, requestOrigin } from "@/ontos/http";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { onlinePaymentRedirectUrl, startOnlinePayment } from "@/ontos/mock-payment";
import type { PaymentStartProof, PaymentStartRefusal } from "@/ontos/mock-payment";
import { storefrontRuntime } from "@/ontos/runtime";

export const dynamic = "force-dynamic";

const decodeStart = Schema.decodeUnknownOption(
  Schema.Struct({
    /** A guest proves the order by its secret submission id; a signed-in customer by the portal session. */
    clientRequestId: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^sf-[a-f0-9-]{36}$/u)),
    ),
    orderId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{8,120}$/u)),
  }),
);

/** OntOS's reason for opening no payment, as the shopper reads it. */
const refusalAnswers = {
  "not-found": { message: "notFound", status: 404 },
  "not-payable": { message: "notPayable", status: 409 },
  paid: { message: "paid", status: 409 },
  unavailable: { message: "unavailable", status: 404 },
} as const satisfies Record<
  PaymentStartRefusal,
  { message: "notFound" | "notPayable" | "paid" | "unavailable"; status: number }
>;

/**
 * Opens the demo gateway again for an order whose online payment is still due (pending, failed or cancelled by the
 * shopper): OntOS's storefront order Action answers the order only to its own shopper (StartStorefrontPayment) and a
 * fresh signed session is made from it. A paid or cancelled order gets none (409), another shopper's order 404.
 */
export const POST = async (request: Request) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers({ "cache-control": "no-store" });
  if (!getConfig().demoCardGateway) {
    // Without the demo gateway there is no card payment to open again, whatever an older order says.
    return Response.json(
      { message: t.server.payment.unavailable },
      { headers: responseHeaders, status: 404 },
    );
  }
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    const input = Option.getOrUndefined(decodeStart(await jsonBody(request, t, lifetime)));
    if (input === undefined) {
      return Response.json(
        { message: t.server.payment.invalid },
        { headers: responseHeaders, status: 400 },
      );
    }
    const market = await getActiveMarket(marketReadsFor(lifetime));
    const options = { operation: lifetime };
    let proof: PaymentStartProof;
    if (input.clientRequestId === undefined) {
      const cookie = request.headers.get("cookie");
      const account = await readAccount(requestOrigin(request), cookie, {
        ...options,
        responseHeaders,
      });
      if (account === null) {
        return Response.json(
          { message: t.server.payment.notFound },
          { headers: responseHeaders, status: 404 },
        );
      }
      proof = {
        customerAccountId: account.id,
        shopper: { cookie: portalCookie(cookie), origin: requestOrigin(request) },
      };
    } else {
      proof = { clientRequestId: input.clientRequestId };
    }
    const started = await startOnlinePayment(input.orderId, market.marketId, proof, options);
    if ("refused" in started) {
      const answer = refusalAnswers[started.refused];
      return Response.json(
        { message: t.server.payment[answer.message] },
        { headers: responseHeaders, status: answer.status },
      );
    }
    const paymentRedirectUrl = onlinePaymentRedirectUrl(started.order, {
      currency: market.currency,
      locale: request.headers.get(MARKET_LOCALE_HEADER),
    });
    if (paymentRedirectUrl === undefined) {
      return Response.json(
        { message: t.server.payment.notPayable },
        { headers: responseHeaders, status: 409 },
      );
    }
    return Response.json({ paymentRedirectUrl }, { headers: responseHeaders });
  } catch (error) {
    return problem(error, t.server.outage.payment, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
