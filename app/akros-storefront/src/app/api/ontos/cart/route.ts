import { Option, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import "server-only";
import { CUSTOMER_CART_HEADER } from "@/lib/opening-quote";
import { guard, jsonBody, problem, requestDictionary } from "@/ontos/http";
import { assertCart, quoteCart } from "@/ontos/quote";
import { ingressTimer } from "@/ontos/request-trace";

const paymentMethodIdDecoder = Schema.decodeUnknownOption(Schema.String);

export const POST = async (request: Request) => {
  const timer = ingressTimer("quote", request.signal);
  const t = requestDictionary(request);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    guard(request, t);
    timer.enter("body");
    const {
      cart,
      deliveryId,
      paymentMethodId: rawPaymentMethodId,
    } = await jsonBody(request, t, lifetime);
    timer.enter("validation");
    assertCart(cart, t);
    timer.enter("quote");
    const quote = await quoteCart(
      cart,
      deliveryId,
      t,
      { customer: request.headers.has(CUSTOMER_CART_HEADER), operation: lifetime },
      Option.getOrUndefined(paymentMethodIdDecoder(rawPaymentMethodId)),
    );
    timer.enter("encoding");
    return timer.answered(Response.json(quote, { headers: { "cache-control": "no-store" } }));
  } catch (error) {
    return timer.stopped(problem(error, t.server.outage.cart));
  } finally {
    lifetime.dispose();
  }
};
