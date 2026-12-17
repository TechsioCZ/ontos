import "server-only";
import { Option, Schema } from "effect";
import {
  mockPaymentReference,
  readMockPaymentRevision,
  verifyMockPaymentToken,
} from "@/ontos/mock-payment";
import { storefrontAction } from "@/ontos/gateway";
import { localizeHref } from "@/ontos/market-locale";

export const dynamic = "force-dynamic";

const outcomeDecoder = Schema.decodeUnknownOption(Schema.Literals(["PAID", "FAILED", "CANCELLED"]));
const tokenDecoder = Schema.decodeUnknownOption(Schema.String.check(Schema.isMinLength(1)));

const textResponse = (message: string, status: number) =>
  new Response(message, { headers: { "content-type": "text/plain; charset=utf-8" }, status });

export const POST = async (request: Request) => {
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
    await storefrontAction(
      "/orders",
      {
        command: {
          _tag: "RecordStorefrontPayment" as const,
          orderId: session.orderId,
          outcome: outcome.value,
          providerRef,
        },
        expectedRevision: revision,
      },
      invocationKey,
    );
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
