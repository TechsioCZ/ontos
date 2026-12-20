import "server-only";
import { Option, Schema } from "effect";
import {
  mockPaymentPath,
  mockPaymentReference,
  paymentRefusalOf,
  readMockPaymentRevision,
  verifyMockPaymentToken,
  MOCK_PAYMENT_REFUSAL_PARAM,
} from "@/ontos/mock-payment";
import type { PaymentRefusal } from "@/ontos/mock-payment";
import { storefrontAction } from "@/ontos/gateway";
import { localizeHref } from "@/ontos/market-locale";
import { getConfig } from "@/ontos/config";

export const dynamic = "force-dynamic";

const outcomeDecoder = Schema.decodeUnknownOption(Schema.Literals(["PAID", "FAILED", "CANCELLED"]));
const tokenDecoder = Schema.decodeUnknownOption(Schema.String.check(Schema.isMinLength(1)));
const rejectedDecoder = Schema.decodeUnknownOption(
  Schema.Struct({
    issues: Schema.Array(Schema.Struct({ code: Schema.String })),
    outcome: Schema.Literal("REJECTED"),
  }),
);

const textResponse = (message: string, status: number) =>
  new Response(message, { headers: { "content-type": "text/plain; charset=utf-8" }, status });

/** The gateway page of the session, saying why OntOS recorded no outcome: the page shows the calm answer to the shopper. */
const refusedAt = (
  locale: string,
  token: string,
  refusal: Exclude<PaymentRefusal, "unavailable">,
) =>
  new Response(null, {
    headers: {
      location: `${mockPaymentPath(locale, token)}&${MOCK_PAYMENT_REFUSAL_PARAM}=${refusal}`,
    },
    status: 303,
  });

export const POST = async (request: Request) => {
  if (!getConfig().demoCardGateway) {
    // Without the demo gateway no click is a payment: an old signed session records nothing.
    return textResponse("Platební brána není dostupná", 404);
  }
  const form = await request.formData();
  const token = Option.getOrUndefined(tokenDecoder(form.get("token")));
  const outcome = outcomeDecoder(form.get("outcome"));
  if (token === undefined || Option.isNone(outcome)) {
    return textResponse("Neplatný požadavek platební brány", 400);
  }
  const session = verifyMockPaymentToken(token);
  if (session === null) {
    return textResponse("Platební session vypršela nebo je neplatná", 400);
  }
  const { invocationKey, providerRef } = mockPaymentReference(token, outcome.value);
  try {
    const revision = await readMockPaymentRevision();
    const answer = await storefrontAction(
      "/currency-aware/orders",
      {
        command: {
          _tag: "RecordStorefrontPayment" as const,
          orderId: session.orderId,
          outcome: outcome.value,
          provider: "MOCK_HOSTED" as const,
          providerRef,
        },
        expectedRevision: revision,
      },
      invocationKey,
    );
    const rejected = Option.getOrUndefined(rejectedDecoder(answer));
    if (rejected !== undefined) {
      // OntOS recorded nothing: the order is paid already, cancelled, or not this shopper's to pay.
      const refusal = paymentRefusalOf(rejected.issues.map((issue) => issue.code));
      if (refusal === undefined || refusal === "unavailable") {
        throw new Error("OntOS refused the payment record for an unknown reason");
      }
      return refusedAt(session.locale, token, refusal);
    }
    const target = localizeHref(
      `/potvrzeni-objednavky?order=${encodeURIComponent(session.orderId)}`,
      session.locale,
    );
    return new Response(null, { headers: { location: target }, status: 303 });
  } catch {
    // The outcome is safe to retry: the provider reference and invocation key are stable for this token and outcome.
    return textResponse(
      "Výsledek platby se nepodařilo předat obchodu. Zkuste to prosím znovu.",
      503,
    );
  }
};
