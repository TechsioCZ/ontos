import { isIP } from "node:net";
import { createOperation } from "@ontos/storefront-runtime";
import { Effect, Option, Schema, Match } from "effect";
import "server-only";
import { portalCookie, readAccount } from "@/ontos/account";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import { createComgatePayment, isComgateCurrency } from "@/ontos/comgate";
import { getConfig } from "@/ontos/config";
import { guard, jsonBody, problem, requestDictionary, requestOrigin } from "@/ontos/http";
import { localizeHref } from "@/ontos/market-locale";
import { startOnlinePayment } from "@/ontos/mock-payment";
import type { PaymentRefusal, PaymentStartProof } from "@/ontos/mock-payment";
import type { OnlinePaymentOrder } from "@/ontos/order-model";
import { recordStorefrontPayment } from "@/ontos/payment-order";
import { storefrontRuntime } from "@/ontos/runtime";

const TRANS_ID = /^[A-Za-z0-9._~-]{1,64}$/u;
const COMGATE_EMERGENCY_REDIRECT = "https://payments.comgate.cz";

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
  PaymentRefusal,
  { message: "notFound" | "notPayable" | "paid" | "unavailable"; status: number }
>;

const payableStatus = Schema.is(Schema.Literals(["UNPAID", "FAILED", "CANCELLED", "PENDING"]));

/** A partially stored pending attempt is not evidence that creating another charge is safe. */
const comgateAttempt = ({ orderId, payment, status }: OnlinePaymentOrder, requested: string) => {
  if (
    orderId !== requested ||
    status === "CANCELLED" ||
    payment?.method !== "ONLINE_GATEWAY" ||
    !payableStatus(payment.status) ||
    (payment.provider !== undefined && payment.provider !== "COMGATE")
  ) {
    return { kind: "refused" } as const;
  }
  if (
    payment.status !== "PENDING" ||
    (payment.provider === undefined && payment.providerRef === undefined)
  ) {
    return { kind: "create" } as const;
  }
  return payment.provider === "COMGATE" &&
    payment.providerRef !== undefined &&
    TRANS_ID.test(payment.providerRef)
    ? ({ kind: "resume", transId: payment.providerRef } as const)
    : ({ kind: "refused" } as const);
};

/**
 * Starts a Comgate card payment for one placed online-gateway order: proves the order to the owner with
 * StartStorefrontPayment (the same guest/customer proof as the demo gateway), creates the Comgate payment for the
 * order's exact total and currency, records its transId on the order's payment attempt as COMGATE/PENDING, and answers
 * the redirect URL. A still-pending Comgate attempt is resumed by its stored transId instead of creating another.
 */
export const startComgatePayment = async (
  request: Request,
  createPayment: typeof createComgatePayment = createComgatePayment,
) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers({ "cache-control": "no-store" });
  const { comgate } = getConfig();
  if (comgate === undefined) {
    // Without the Comgate merchant the online method is not offered, whatever an older order says.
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
    const { order } = started;
    const attempt = comgateAttempt(order, input.orderId);
    if (attempt.kind === "refused" || !isComgateCurrency(order.currency)) {
      return Response.json(
        { message: t.server.payment.notPayable },
        { headers: responseHeaders, status: 409 },
      );
    }
    if (attempt.kind === "resume") {
      // A previous press created the payment and its answer was lost: resume it, never create a second one.
      return Response.json(
        {
          paymentRedirectUrl: `${COMGATE_EMERGENCY_REDIRECT}/${encodeURIComponent(attempt.transId)}`,
        },
        { headers: responseHeaders },
      );
    }
    const { payer } = order;
    if (payer === undefined || payer.email === "" || payer.name === "") {
      throw new Error("OntOS payment start answer lacks the payer contact");
    }
    const confirmationPath = localizeHref(
      `/potvrzeni-objednavky?order=${encodeURIComponent(order.orderId)}`,
      market.locale,
    );
    const returnUrl = `${requestOrigin(request)}${confirmationPath}`;
    const result = await createPayment(comgate, {
      amountMinor: order.totalMinor,
      currency: order.currency,
      email: payer.email,
      fullName: payer.name,
      orderNumber: order.orderNumber,
      returnUrls: { cancelled: returnUrl, paid: returnUrl, pending: returnUrl },
    });
    const created = Match.value(result).pipe(
      Match.tag("CREATED", (payment) => payment),
      Match.tag("REFUSED", ({ code, message }) => {
        // Provider text can echo request data. Only retain the validated egress IP for allowlist failures.
        const ip = /^Access from unauthorized location \[(?<ip>[^\]]+)\]!$/u.exec(message)?.groups
          ?.ip;
        const fallbackReason =
          code === -1 ? "Amount outside Comgate range" : "Provider refused payment";
        const reason =
          ip !== undefined && isIP(ip) !== 0
            ? `Access from unauthorized location [${ip}]!`
            : fallbackReason;
        storefrontRuntime.runSync(
          Effect.logWarning("AKROS Comgate create refused").pipe(
            Effect.annotateLogs({ code, reason }),
          ),
        );
        return null;
      }),
      Match.exhaustive,
    );
    if (created === null) {
      return Response.json(
        { message: t.server.payment.failed },
        { headers: responseHeaders, status: 502 },
      );
    }
    const recorded = await recordStorefrontPayment(
      {
        orderId: order.orderId,
        outcome: "PENDING",
        provider: "COMGATE",
        providerRef: created.transId,
      },
      `sf-comgate-start-${created.transId}`,
      options,
    );
    if ("refused" in recorded) {
      const answer = refusalAnswers[recorded.refused];
      return Response.json(
        { message: t.server.payment[answer.message] },
        { headers: responseHeaders, status: answer.status },
      );
    }
    return Response.json({ paymentRedirectUrl: created.redirect }, { headers: responseHeaders });
  } catch (error) {
    return problem(error, t.server.outage.payment, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};
