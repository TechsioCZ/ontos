import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { Match } from "effect";
import "server-only";
import {
  COMGATE_NOTIFY_ACKNOWLEDGED,
  readComgateStatus,
  verifyComgatePush,
  verifyComgateStatus,
} from "@/ontos/comgate";
import type { ComgateOutcome, ComgatePush, ComgateStatusFound } from "@/ontos/comgate";
import { getConfig } from "@/ontos/config";
import type { ComgateConfig } from "@/ontos/config";
import { readPaymentOrderByNumber, recordStorefrontPayment } from "@/ontos/payment-order";
import type { PaymentOrder } from "@/ontos/payment-order";
import { storefrontRuntime } from "@/ontos/runtime";

const MAX_NOTIFY_BYTES = 64_000;
const textResponse = (message: string, status: number) =>
  new Response(message, {
    headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
    status,
  });

/** The transaction to settle; a push also claims an amount and a status, which must not contradict the lookup. */
type ComgateClaim = Pick<ComgatePush, "refId" | "transId"> &
  Partial<Pick<ComgatePush, "curr" | "price" | "status">>;

type Settlement =
  | { readonly ok: true; readonly outcome: ComgateOutcome }
  | { readonly message: string; readonly ok: false; readonly status: number };

const refuse = (status: number, message: string): Settlement => ({
  message,
  ok: false,
  status,
});

/** The outcome a status read proves for the registered attempt, or why it proves none. */
const verifyClaim = (
  status: ComgateStatusFound,
  claim: ComgateClaim,
  order: PaymentOrder,
  comgate: ComgateConfig,
): Settlement => {
  if (
    (claim.curr !== undefined && claim.curr !== status.curr) ||
    (claim.price !== undefined && claim.price !== status.price) ||
    status.curr !== order.currency ||
    status.price !== String(order.totalMinor)
  ) {
    return refuse(409, "Amount mismatch");
  }
  const checked = verifyComgateStatus(
    status,
    {
      currency: order.currency,
      orderNumber: order.number,
      totalMinor: order.totalMinor,
      transId: claim.transId,
    },
    comgate,
  );
  const outcome = Match.value(checked).pipe(
    Match.tag("OUTCOME", (result) => result.outcome),
    Match.tag("MISMATCH", () => null),
    Match.exhaustive,
  );
  if (outcome === null) {
    return refuse(409, "Status mismatch");
  }
  // A push claiming PAID is never trusted over a lookup that says otherwise (e.g. a forged or stale notification).
  if (claim.status === "PAID" && outcome !== "PAID") {
    return refuse(409, "Notification status refused");
  }
  return { ok: true, outcome };
};

/**
 * Reads one transaction's status from Comgate and records it through the owner, for a notification and for a shopper
 * who returned or asks to pay again alike: the same checks and the same invocation key, so whichever comes second
 * changes nothing. Answers the outcome that now holds for the transaction.
 *
 * Only the registered attempt's amount and currency can confirm this transaction. A later COD fee belongs to the
 * current order, not the original card payment. The owner resolves the attempt; the server lookup decides its status.
 */
export const settleComgateTransaction = async (
  comgate: ComgateConfig,
  claim: ComgateClaim,
  readStatus: typeof readComgateStatus,
  lifetime: Operation,
): Promise<Settlement> => {
  const lookup = await readStatus(comgate, claim.transId);
  const status = Match.value(lookup).pipe(
    Match.tag("FOUND", ({ payment }) => payment),
    Match.tag("PROVIDER_ERROR", () => null),
    Match.exhaustive,
  );
  if (status === null) {
    return refuse(404, "Transaction not found");
  }
  if (status.transId !== claim.transId || status.refId !== claim.refId) {
    return refuse(409, "Transaction mismatch");
  }
  const order = await readPaymentOrderByNumber(claim.refId, claim.transId, { operation: lifetime });
  if (order === null) {
    return refuse(404, "Order not found");
  }
  if (order.payment.provider !== "COMGATE" || order.payment.providerRef !== claim.transId) {
    return refuse(409, "Unknown transaction");
  }
  const verified = verifyClaim(status, claim, order, comgate);
  if (!verified.ok) {
    return verified;
  }
  const { outcome } = verified;
  // A delayed non-payment must not reopen a finished attempt. A later verified PAID still wins.
  const previous = order.payment.status;
  if (
    previous === outcome ||
    previous === "PAID" ||
    (outcome !== "PAID" && (previous === "FAILED" || previous === "CANCELLED"))
  ) {
    return { ok: true, outcome: previous === "PAID" ? previous : outcome };
  }
  const recorded = await recordStorefrontPayment(
    { orderId: order.id, outcome, provider: "COMGATE", providerRef: claim.transId },
    `sf-comgate-notify-${claim.transId}-${outcome}`,
    { operation: lifetime },
  );
  return "refused" in recorded
    ? refuse(recorded.refused === "unavailable" ? 503 : 409, "Payment not recorded")
    : { ok: true, outcome };
};

/**
 * Comgate's server-to-server push notification. The push only names the transaction after its secret, merchant and
 * environment match; the payment status is always read again from Comgate's status API and checked against the
 * registered amount, currency, order number and transaction id. Only that verified answer is recorded through the
 * owner; only PAID is a payment. A duplicate notification changes nothing and is acknowledged again.
 */
export const handleComgateNotification = async (
  request: Request,
  readStatus: typeof readComgateStatus = readComgateStatus,
) => {
  const { comgate } = getConfig();
  if (comgate === undefined) {
    return textResponse("Payment gateway is not configured", 503);
  }
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    if (Number(request.headers.get("content-length") ?? 0) > MAX_NOTIFY_BYTES) {
      return textResponse("Notification too large", 413);
    }
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_NOTIFY_BYTES) {
      return textResponse("Notification too large", 413);
    }
    const verdict = verifyComgatePush(
      { contentType: request.headers.get("content-type"), text },
      comgate,
    );
    if (!verdict.ok) {
      return textResponse("Invalid notification", verdict.reason === "MALFORMED" ? 400 : 403);
    }
    const settled = await settleComgateTransaction(comgate, verdict.push, readStatus, lifetime);
    if (!settled.ok) {
      return textResponse(settled.message, settled.status);
    }
    return new Response(COMGATE_NOTIFY_ACKNOWLEDGED, {
      headers: {
        "cache-control": "no-store",
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      status: 200,
    });
  } catch {
    return textResponse("Payment notification unavailable", 503);
  } finally {
    lifetime.dispose();
  }
};
