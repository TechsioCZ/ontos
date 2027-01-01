import { isIP } from "node:net";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Effect, Option, Schema, Match } from "effect";
import "server-only";
import { PaymentIdentitySchema, paymentProof } from "@/ontos/payment-proof";
import { getActiveMarket, marketReadsFor } from "@/ontos/active-market";
import {
  cancelComgatePayment,
  createComgatePayment,
  isComgateCurrency,
  readComgateStatus,
} from "@/ontos/comgate";
import { settleComgateTransaction } from "@/ontos/comgate-notify";
import { getConfig } from "@/ontos/config";
import type { ComgateConfig } from "@/ontos/config";
import { guard, jsonBody, problem, requestDictionary, requestOrigin } from "@/ontos/http";
import { localizeHref } from "@/ontos/market-href";
import { startOnlinePayment } from "@/ontos/mock-payment";
import type { PaymentRefusal } from "@/ontos/mock-payment";
import type { OnlinePaymentOrder } from "@/ontos/order-model";
import { recordStorefrontPayment } from "@/ontos/payment-order";
import { storefrontRuntime } from "@/ontos/runtime";

const TRANS_ID = /^[A-Za-z0-9._~-]{1,64}$/u;
const COMGATE_EMERGENCY_REDIRECT = "https://payments.comgate.cz";

const decodeStart = Schema.decodeUnknownOption(PaymentIdentitySchema);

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

type ProvenOrder = Extract<
  Awaited<ReturnType<typeof startOnlinePayment>>,
  { order: unknown }
>["order"];

type ComgateHandler = (context: {
  readonly attempt: Exclude<ReturnType<typeof comgateAttempt>, { kind: "refused" }>;
  readonly comgate: ComgateConfig;
  readonly lifetime: Operation;
  readonly locale: string;
  readonly order: ProvenOrder;
  readonly refuse: (reason: PaymentRefusal) => Response;
  readonly responseHeaders: Headers;
}) => Promise<Response>;

const turns = new Map<string, Promise<null>>();

/**
 * One request at a time per order, from reading its attempt to recording the next one: an overlapping "pay" waits and
 * then finds the attempt the first one registered, so it resumes that payment instead of creating another.
 */
const inOrderTurn = async <Result>(
  orderId: string,
  work: () => Promise<Result>,
): Promise<Result> => {
  const previous = turns.get(orderId);
  const turn = Promise.withResolvers<null>();
  turns.set(orderId, turn.promise);
  try {
    await previous;
    return await work();
  } finally {
    turn.resolve(null);
    if (turns.get(orderId) === turn.promise) {
      turns.delete(orderId);
    }
  }
};

/** Proves the order to the owner (the same guest/customer proof as the demo gateway) before anything is asked. */
const withProvenOrder = async (request: Request, handle: ComgateHandler) => {
  const t = requestDictionary(request);
  const responseHeaders = new Headers({ "cache-control": "no-store" });
  const refuse = (reason: PaymentRefusal) => {
    const answer = refusalAnswers[reason];
    return Response.json(
      { message: t.server.payment[answer.message] },
      { headers: responseHeaders, status: answer.status },
    );
  };
  const { comgate } = getConfig();
  if (comgate === undefined) {
    // Without the Comgate merchant the online method is not offered, whatever an older order says.
    return refuse("unavailable");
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
    const proof = await paymentProof(request, input.clientRequestId, lifetime, responseHeaders);
    if (proof === null) {
      return refuse("not-found");
    }
    return await inOrderTurn(input.orderId, async () => {
      const started = await startOnlinePayment(input.orderId, market.marketId, proof, {
        operation: lifetime,
      });
      if ("refused" in started) {
        return refuse(started.refused);
      }
      const { order } = started;
      const attempt = comgateAttempt(order, input.orderId);
      if (attempt.kind === "refused" || !isComgateCurrency(order.currency)) {
        return refuse("not-payable");
      }
      return await handle({
        attempt,
        comgate,
        lifetime,
        locale: market.locale,
        order,
        refuse,
        responseHeaders,
      });
    });
  } catch (error) {
    return problem(error, t.server.outage.payment, responseHeaders);
  } finally {
    lifetime.dispose();
  }
};

/** What Comgate says now about the order's pending transaction, recorded as its notification would be. */
const settlePending = async (
  {
    comgate,
    lifetime,
    order,
  }: Pick<Parameters<ComgateHandler>[0], "comgate" | "lifetime" | "order">,
  transId: string,
  readStatus: typeof readComgateStatus,
) => {
  const settled = await settleComgateTransaction(
    comgate,
    { refId: order.orderNumber, transId },
    readStatus,
    lifetime,
  );
  if (!settled.ok) {
    // Without a verified status a second payment could charge the shopper twice.
    throw new Error(`Comgate status check: ${settled.message}`);
  }
  return settled.outcome;
};

/**
 * The shopper is back from the gateway: asks Comgate for the pending transaction's status, so the order does not wait
 * for a notification. The browser only names the order; the answer is the status the owner now holds.
 */
export const checkComgatePayment = async (
  request: Request,
  readStatus: typeof readComgateStatus = readComgateStatus,
) =>
  await withProvenOrder(request, async (context) => {
    const { attempt, order, responseHeaders } = context;
    const paymentStatus =
      attempt.kind === "resume"
        ? await settlePending(context, attempt.transId, readStatus)
        : order.payment?.status;
    return Response.json({ paymentStatus }, { headers: responseHeaders });
  });

/**
 * Records the created transaction as the order's pending attempt. The owner decides under the order's lock and refuses
 * it while another attempt is pending (another storefront process was first). A transaction that is not confirmed as
 * recorded is cancelled at Comgate; its link was given to nobody.
 */
const registerCreated = async (
  { comgate, lifetime, order }: Parameters<typeof settlePending>[0],
  transId: string,
  cancelPayment: typeof cancelComgatePayment,
) => {
  let registered = false;
  try {
    const recorded = await recordStorefrontPayment(
      { orderId: order.orderId, outcome: "PENDING", provider: "COMGATE", providerRef: transId },
      `sf-comgate-start-${transId}`,
      { operation: lifetime },
    );
    registered = "recorded" in recorded;
    return recorded;
  } finally {
    if (!registered) {
      try {
        await cancelPayment(comgate, transId);
      } catch {
        storefrontRuntime.runSync(
          Effect.logWarning("AKROS Comgate left an unregistered payment open").pipe(
            Effect.annotateLogs({ transId }),
          ),
        );
      }
    }
  }
};

/**
 * Starts a Comgate card payment for one placed online-gateway order: creates the Comgate payment for the order's exact
 * total and currency, records its transId on the order's payment attempt as COMGATE/PENDING, and answers the redirect
 * URL. An attempt the owner holds as pending is first checked at Comgate: still payable, it is resumed by its stored
 * transId; paid, nothing is opened; cancelled or failed, a new payment is created.
 */
export const startComgatePayment = async (
  request: Request,
  createPayment: typeof createComgatePayment = createComgatePayment,
  readStatus: typeof readComgateStatus = readComgateStatus,
  cancelPayment: typeof cancelComgatePayment = cancelComgatePayment,
) =>
  await withProvenOrder(request, async (context) => {
    const { attempt, comgate, locale, order, refuse, responseHeaders } = context;
    if (attempt.kind === "resume") {
      const outcome = await settlePending(context, attempt.transId, readStatus);
      if (outcome === "PAID") {
        return refuse("paid");
      }
      if (outcome === "PENDING") {
        return Response.json(
          {
            paymentRedirectUrl: `${COMGATE_EMERGENCY_REDIRECT}/${encodeURIComponent(attempt.transId)}`,
          },
          { headers: responseHeaders },
        );
      }
    }
    const { payer } = order;
    if (payer === undefined || payer.email === "" || payer.name === "") {
      throw new Error("OntOS payment start answer lacks the payer contact");
    }
    const confirmationPath = localizeHref(
      `/potvrzeni-objednavky?order=${encodeURIComponent(order.orderId)}`,
      locale,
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
        { message: requestDictionary(request).server.payment.failed },
        { headers: responseHeaders, status: 502 },
      );
    }
    const recorded = await registerCreated(context, created.transId, cancelPayment);
    if ("refused" in recorded) {
      return refuse(recorded.refused);
    }
    return Response.json({ paymentRedirectUrl: created.redirect }, { headers: responseHeaders });
  });
