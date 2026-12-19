"use client";
import { Schema } from "effect";
import { useEffect, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { useDictionary } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { PAYMENT_SESSION_PARAM } from "./placed-order";

/**
 * Leaves the confirmation for the gateway once: the session is first dropped from this history entry, so Back and
 * Cancel return to the confirmation without opening the gateway again.
 */
export const GatewayForward = ({ href }: { href: string }) => {
  useEffect(() => {
    const here = new URL(window.location.href);
    here.searchParams.delete(PAYMENT_SESSION_PARAM);
    window.history.replaceState(window.history.state, "", here);
    window.location.assign(href);
  }, [href]);
  return null;
};

const isStarted = Schema.is(Schema.Struct({ paymentRedirectUrl: Schema.String }));
const isMessage = Schema.is(Schema.Struct({ message: Schema.String }));

/**
 * An order whose card payment was not completed (left, cancelled or failed on the gateway): says so and opens the
 * gateway again with a fresh session the server issues only while the order is unpaid and not cancelled.
 */
export const OnlinePaymentDue = ({
  clientRequestId,
  gateway = "mock",
  orderId,
}: {
  /** A guest's proof of the order; a signed-in customer is proven by the session. */
  clientRequestId?: string;
  /** Which online gateway this storefront offers; defaults to the demo gateway for older callers. */
  gateway?: "comgate" | "mock";
  orderId: string;
}) => {
  const copy = useDictionary().checkout.placed;
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  const pay = async () => {
    setOpening(true);
    setError("");
    try {
      const response = await fetch(
        gateway === "comgate"
          ? "/api/ontos/payments/comgate/start"
          : "/api/ontos/payments/mock/start",
        {
          body: JSON.stringify(
            clientRequestId === undefined ? { orderId } : { clientRequestId, orderId },
          ),
          cache: "no-store",
          headers: { "content-type": "application/json", ...marketRequestHeaders() },
          method: "POST",
        },
      );
      if (response.ok) {
        const started: unknown = await response.json();
        if (isStarted(started)) {
          window.location.assign(started.paymentRedirectUrl);
          return;
        }
        setError(copy.payFailed);
      } else {
        // A paid or cancelled order (409) or a lost receipt (404) is explained by the route's own message.
        const refused: unknown = await response.json();
        setError(isMessage(refused) ? refused.message : copy.payFailed);
      }
    } catch {
      setError(copy.payFailed);
    }
    setOpening(false);
  };
  return (
    <section
      aria-labelledby="payment-due-title"
      className="grid justify-items-start gap-3 rounded-sm border border-(--color-border-primary) p-4"
      data-sf-payment-due=""
    >
      <h2 className="font-bold" id="payment-due-title">
        {copy.paymentDueTitle}
      </h2>
      <p>{copy.paymentDueText}</p>
      <Button
        disabled={opening}
        onClick={() => {
          void pay();
        }}
        severity="primary"
        size="sm"
        type="button"
        uppercase
      >
        {opening ? copy.paying : copy.pay}
      </Button>
      {error !== "" && (
        <StatusText role="alert" size="sm" status="error">
          {error}
        </StatusText>
      )}
    </section>
  );
};
