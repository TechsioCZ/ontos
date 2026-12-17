import { createOperation } from "@ontos/storefront-runtime";
import { Option, Schema } from "effect";
import "server-only";
import { readAccount } from "@/ontos/account";
import { getConfig } from "@/ontos/config";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { readCustomerOrders } from "@/ontos/customer-orders";
import { guard, jsonBody, problem, requestDictionary, requestOrigin } from "@/ontos/http";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import { onlinePaymentRedirectUrl, readGuestPaymentOrder } from "@/ontos/mock-payment";
import type { OnlinePaymentOrder } from "@/ontos/order-model";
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

/**
 * Opens the demo gateway again for an order whose online payment is still due (pending, failed or cancelled by the
 * shopper): a fresh signed session from the order as OntOS holds it now. A paid or cancelled order gets none (409).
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
    let order: OnlinePaymentOrder | null = null;
    if (input.clientRequestId === undefined) {
      const account = await readAccount(requestOrigin(request), request.headers.get("cookie"), {
        operation: lifetime,
        responseHeaders,
      });
      const { orders } = account
        ? await readCustomerOrders(account, input.orderId, 0, { operation: lifetime })
        : { orders: [] };
      const owned = orders.find(
        (entry) => entry.id === input.orderId && entry.market?.marketId === market.marketId,
      );
      order = owned ? { ...owned, orderId: owned.id, orderNumber: owned.number } : null;
    } else {
      order = await readGuestPaymentOrder(
        {
          clientRequestId: input.clientRequestId,
          marketId: market.marketId,
          orderId: input.orderId,
        },
        { operation: lifetime },
      );
    }
    if (order === null) {
      return Response.json(
        { message: t.server.payment.notFound },
        { headers: responseHeaders, status: 404 },
      );
    }
    const paymentRedirectUrl = onlinePaymentRedirectUrl(order, {
      currency: market.currency,
      locale: request.headers.get(MARKET_LOCALE_HEADER),
    });
    if (paymentRedirectUrl === undefined) {
      return Response.json(
        { message: t.server.payment.notDue },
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
