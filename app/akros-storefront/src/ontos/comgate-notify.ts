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
import type { ComgateOutcome, ComgatePush } from "@/ontos/comgate";
import { getConfig } from "@/ontos/config";
import type { ComgateConfig } from "@/ontos/config";
import { readPaymentOrderByNumber, recordStorefrontPayment } from "@/ontos/payment-order";
import { storefrontRuntime } from "@/ontos/runtime";

const MAX_NOTIFY_BYTES = 64_000;
const textResponse = (message: string, status: number) =>
  new Response(message, {
    headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
    status,
  });

type NotificationCheck =
  | {
      readonly ok: true;
      readonly orderId: string;
      readonly outcome: ComgateOutcome;
      readonly transId: string;
    }
  | { readonly ignored: true; readonly ok: true }
  | { readonly message: string; readonly ok: false; readonly status: number };

const refuse = (status: number, message: string): NotificationCheck => ({
  message,
  ok: false,
  status,
});

/**
 * Only the registered attempt's amount and currency can confirm this transaction. A later COD fee belongs to the
 * current order, not the original card payment. The owner resolves the attempt; the server lookup decides its status.
 */
const checkNotification = async (
  comgate: ComgateConfig,
  push: ComgatePush,
  readStatus: typeof readComgateStatus,
  lifetime: Operation,
): Promise<NotificationCheck> => {
  const lookup = await readStatus(comgate, push.transId);
  const status = Match.value(lookup).pipe(
    Match.tag("FOUND", ({ payment }) => payment),
    Match.tag("PROVIDER_ERROR", () => null),
    Match.exhaustive,
  );
  if (status === null) {
    return refuse(404, "Transaction not found");
  }
  if (status.transId !== push.transId || status.refId !== push.refId) {
    return refuse(409, "Transaction mismatch");
  }
  const order = await readPaymentOrderByNumber(push.refId, push.transId, { operation: lifetime });
  if (order === null) {
    return refuse(404, "Order not found");
  }
  if (order.payment.provider !== "COMGATE" || order.payment.providerRef !== push.transId) {
    return refuse(409, "Unknown transaction");
  }
  if (
    push.curr !== status.curr ||
    push.price !== status.price ||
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
      transId: push.transId,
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
  if (push.status === "PAID" && outcome !== "PAID") {
    return refuse(409, "Notification status refused");
  }
  // A delayed non-payment must not reopen a finished attempt. A later verified PAID still wins.
  const previous = order.payment.status;
  if (
    previous === outcome ||
    previous === "PAID" ||
    (outcome !== "PAID" && (previous === "FAILED" || previous === "CANCELLED"))
  ) {
    return { ignored: true, ok: true };
  }
  return { ok: true, orderId: order.id, outcome, transId: push.transId };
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
    const check = await checkNotification(comgate, verdict.push, readStatus, lifetime);
    if (!check.ok) {
      return textResponse(check.message, check.status);
    }
    if (!("ignored" in check)) {
      const recorded = await recordStorefrontPayment(
        {
          orderId: check.orderId,
          outcome: check.outcome,
          provider: "COMGATE",
          providerRef: check.transId,
        },
        `sf-comgate-notify-${check.transId}-${check.outcome}`,
        { operation: lifetime },
      );
      if ("refused" in recorded) {
        return textResponse("Payment not recorded", recorded.refused === "unavailable" ? 503 : 409);
      }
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
