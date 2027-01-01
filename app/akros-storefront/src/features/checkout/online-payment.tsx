"use client";
import { StorefrontPaymentAlternativeSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import type { StorefrontPaymentAlternative } from "@app/merchandise-storefront-contracts/storefront-order";
import { Schema } from "effect";
import { useEffect, useEffectEvent, useState } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { useDictionary, useFormatPrice } from "@/ontos/market-context";
import { marketRequestHeaders } from "@/ontos/market-locale";
import { COMGATE_PAYMENT_START } from "@/ontos/order-model";
import { PAYMENT_SESSION_PARAM } from "./placed-order";

/** Drops the placement's gateway session from this history entry, so a return never opens the gateway again. */
const dropPaymentSession = () => {
  const here = new URL(window.location.href);
  here.searchParams.delete(PAYMENT_SESSION_PARAM);
  window.history.replaceState(window.history.state, "", here);
};

/** True once for a confirmation opened by a placement whose Comgate payment is to be started. */
const takeComgateStart = () => {
  const session = new URL(window.location.href).searchParams.get(PAYMENT_SESSION_PARAM);
  if (session !== COMGATE_PAYMENT_START) {
    return false;
  }
  dropPaymentSession();
  return true;
};

/** Leaves the confirmation for the demo gateway once; Back and Cancel return to the confirmation. */
export const GatewayForward = ({ href }: { href: string }) => {
  useEffect(() => {
    dropPaymentSession();
    window.location.assign(href);
  }, [href]);
  return null;
};

const isChecked = Schema.is(Schema.Struct({ paymentStatus: Schema.String }));
const isStarted = Schema.is(Schema.Struct({ paymentRedirectUrl: Schema.String }));
const isOffer = Schema.is(
  Schema.Struct({
    options: Schema.Array(StorefrontPaymentAlternativeSchema).check(Schema.isMinLength(1)),
    orderId: Schema.String,
  }),
);
const isChanged = Schema.is(
  Schema.Struct({ changed: StorefrontPaymentAlternativeSchema, orderId: Schema.String }),
);
const isMessage = Schema.is(Schema.Struct({ message: Schema.String }));

const paymentActions = (gateway: string, status: string | undefined) => ({
  canChange: gateway === "comgate" && (status === "FAILED" || status === "CANCELLED"),
  pending: gateway === "comgate" && status === "PENDING",
});

/**
 * An order whose card payment was not completed (left, cancelled or failed on the gateway): says so and opens the
 * gateway again with a fresh session the server issues only while the order is unpaid and not cancelled.
 */
export const OnlinePaymentDue = ({
  clientRequestId,
  gateway = "mock",
  onChanged,
  orderId,
  paymentStatus,
}: {
  /** A guest's proof of the order; a signed-in customer is proven by the session. */
  clientRequestId?: string;
  /** Which online gateway this storefront offers; defaults to the demo gateway for older callers. */
  gateway?: "comgate" | "mock";
  onChanged?: () => void;
  orderId: string;
  paymentStatus?: string | undefined;
}) => {
  const { methods, placed: copy } = useDictionary().checkout;
  const formatPrice = useFormatPrice();
  const { canChange, pending } = paymentActions(gateway, paymentStatus);
  const [options, setOptions] = useState<readonly StorefrontPaymentAlternative[]>([]);
  const [selected, setSelected] = useState<StorefrontPaymentAlternative>();
  const [checking, setChecking] = useState(false);
  const [changed, setChanged] = useState(false);
  const proof = clientRequestId === undefined ? { orderId } : { clientRequestId, orderId };
  const [opening, setOpening] = useState(false);
  const busy = opening || checking;
  const payLabel = pending ? copy.continuePayment : copy.pay;
  const [error, setError] = useState("");
  const refresh = () => {
    if (onChanged === undefined) {
      window.location.reload();
    } else {
      onChanged();
    }
  };
  const change = async (confirmation?: StorefrontPaymentAlternative) => {
    setChecking(true);
    setError("");
    setSelected(undefined);
    setOptions([]);
    try {
      const response = await fetch("/api/ontos/payments/comgate/change", {
        body: JSON.stringify({ ...proof, confirmation }),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
      });
      const receipt: unknown = await response.json();
      setChecking(false);
      if (
        response.ok &&
        confirmation === undefined &&
        isOffer(receipt) &&
        receipt.orderId === orderId
      ) {
        setOptions(receipt.options);
        return;
      }
      if (
        response.ok &&
        confirmation !== undefined &&
        isChanged(receipt) &&
        receipt.orderId === orderId &&
        receipt.changed.paymentMethod === confirmation.paymentMethod &&
        receipt.changed.expectedPaymentPriceMinor === confirmation.expectedPaymentPriceMinor &&
        receipt.changed.expectedTotalMinor === confirmation.expectedTotalMinor
      ) {
        setChanged(true);
        refresh();
        return;
      }
      setError(!response.ok && isMessage(receipt) ? receipt.message : copy.changeUnavailable);
    } catch {
      setChecking(false);
      setError(copy.changeUnavailable);
    }
  };
  const pay = async () => {
    setOpening(true);
    setError("");
    try {
      const response = await fetch(
        gateway === "comgate"
          ? "/api/ontos/payments/comgate/start"
          : "/api/ontos/payments/mock/start",
        {
          body: JSON.stringify(proof),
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
  /**
   * A shopper back from Comgate: the server asks it how the payment ended; a failed check changes nothing shown.
   * `stale`: the page was restored from before the payment, so an order no longer payable (409, e.g. paid) is news too.
   */
  const check = async (stale = false) => {
    try {
      const response = await fetch("/api/ontos/payments/comgate/status", {
        body: JSON.stringify(proof),
        cache: "no-store",
        headers: { "content-type": "application/json", ...marketRequestHeaders() },
        method: "POST",
      });
      const receipt: unknown = await response.json();
      if (
        (stale && response.status === 409) ||
        (response.ok && isChecked(receipt) && receipt.paymentStatus !== paymentStatus)
      ) {
        refresh();
      }
    } catch {
      // The shopper can still continue the payment, which asks Comgate again.
    }
  };
  const open = useEffectEvent(() => {
    if (gateway === "comgate" && takeComgateStart()) {
      void pay();
    } else if (pending) {
      void check();
    }
  });
  // Back from the gateway may restore this very page with its button still "opening" and the status from before a retry.
  const restore = useEffectEvent((event: PageTransitionEvent) => {
    if (event.persisted) {
      setOpening(false);
      if (gateway === "comgate") {
        void check(true);
      }
    }
  });
  useEffect(() => {
    // Deferred, so an effect React discards at once (Strict Mode) never starts a payment.
    const opened = window.setTimeout(open, 0);
    window.addEventListener("pageshow", restore);
    return () => {
      window.clearTimeout(opened);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  if (changed) {
    return <output>{copy.paymentChanged}</output>;
  }
  return (
    <section
      aria-labelledby="payment-due-title"
      className="grid justify-items-start gap-3 rounded-sm border border-(--color-border-primary) p-4"
      data-sf-payment-due=""
    >
      <h2 className="font-bold" id="payment-due-title">
        {copy.paymentDueTitle}
      </h2>
      <p>{pending ? copy.waitingForPayment : copy.paymentDueText}</p>
      <Button
        disabled={busy}
        onClick={() => {
          void pay();
        }}
        severity="primary"
        size="sm"
        type="button"
        uppercase
      >
        {opening ? copy.paying : payLabel}
      </Button>
      {canChange && options.length === 0 && (
        <Button
          disabled={busy}
          onClick={() => {
            void change();
          }}
          size="sm"
          type="button"
        >
          {checking ? copy.checkingPayment : copy.changePayment}
        </Button>
      )}
      {canChange && options.length > 0 && (
        <fieldset className="grid gap-3" disabled={busy}>
          <legend className="mb-2 font-bold">{copy.changePayment}</legend>
          {options.map((option) => (
            <label className="flex items-start gap-2" key={option.paymentMethod}>
              <input
                checked={selected === option}
                name="alternative-payment"
                onChange={() => setSelected(option)}
                type="radio"
              />
              <span>
                {methods.payment[option.paymentMethod]}
                <span className="block text-sm">
                  {copy.changeFee}: {formatPrice(option.expectedPaymentPriceMinor)}
                </span>
                <strong className="block">
                  {copy.changeTotal}: {formatPrice(option.expectedTotalMinor)}
                </strong>
              </span>
            </label>
          ))}
          <Button
            disabled={selected === undefined || busy}
            onClick={() => {
              if (selected !== undefined) {
                void change(selected);
              }
            }}
            severity="primary"
            size="sm"
            type="button"
          >
            {checking ? copy.checkingPayment : copy.confirmPaymentChange}
          </Button>
        </fieldset>
      )}
      {error !== "" && (
        <StatusText role="alert" size="sm" status="error">
          {error}
        </StatusText>
      )}
    </section>
  );
};
