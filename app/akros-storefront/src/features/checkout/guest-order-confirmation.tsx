"use client";
import { Option, Schema } from "effect";
import { constVoid } from "effect/Function";
import { useSyncExternalStore } from "react";
import StoreLink from "@/components/store-link";
import { LiveOrderStatus } from "./live-order-status";
import { OrderEmailStatus } from "./order-email-status";
import { useDictionary } from "@/ontos/market-context";

/** The last guest order of this browser tab; a guest has no account to read the receipt from. */
export const guestOrderKey = "sf-guest-order";

const parseGuestOrder = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      clientRequestId: Schema.String,
      email: Schema.String,
      /** The shopper's order note; a receipt saved before notes existed has none. */
      note: Schema.optionalKey(Schema.String),
      orderId: Schema.String,
      orderNumber: Schema.String,
    }),
  ),
);

const readStoredGuestOrder = () => {
  try {
    return window.sessionStorage.getItem(guestOrderKey);
  } catch {
    return null;
  }
};

const subscribe = () => constVoid;
const unhydrated = Symbol("guest receipt not yet hydrated");
const readServerSnapshot = (): typeof unhydrated => unhydrated;

export const GuestOrderConfirmation = ({
  cardGateway,
  orderId,
  paymentGateway = "mock",
}: {
  /** An online card gateway is offered here (Comgate or the demo gateway); without it no card payment can be made. */
  cardGateway: boolean;
  orderId: string;
  /** Which online gateway the payment button opens. */
  paymentGateway?: "comgate" | "mock";
}) => {
  const { checkout } = useDictionary();
  const copy = checkout.placed;
  const stored = useSyncExternalStore<string | null | typeof unhydrated>(
    subscribe,
    readStoredGuestOrder,
    readServerSnapshot,
  );
  if (stored === unhydrated) {
    return <output>{copy.loading}</output>;
  }
  const order = stored === null ? null : Option.getOrNull(parseGuestOrder(stored));
  if (order === null || order.orderId !== orderId) {
    return (
      <section className="mx-auto grid max-w-5xl gap-4 py-8" data-sf-checkout>
        <h1 className="text-lg font-bold">{copy.unavailableTitle}</h1>
        <p>{copy.unavailableText}</p>
        <StoreLink className="underline" href="/">
          {copy.backToShop}
        </StoreLink>
      </section>
    );
  }
  return (
    <section className="mx-auto grid max-w-5xl gap-8 py-8" data-sf-checkout>
      <header className="grid gap-4">
        <h1 className="text-lg font-bold">{copy.saved(order.orderNumber)}</h1>
        <p>{copy.guestText}</p>
        <LiveOrderStatus
          cardGateway={cardGateway}
          clientRequestId={order.clientRequestId}
          orderId={order.orderId}
          paymentGateway={paymentGateway}
        />
      </header>
      {order.note !== undefined && order.note !== "" && (
        <section aria-labelledby="guest-order-note-title" className="grid gap-2 wrap-anywhere">
          <h2 className="font-bold" id="guest-order-note-title">
            {checkout.address.noteTitle}
          </h2>
          <p className="whitespace-pre-line">{order.note}</p>
        </section>
      )}
      <OrderEmailStatus email={order.email} orderNumber={order.orderNumber} />
      <p>
        {copy.accountPrompt}{" "}
        <StoreLink className="underline" href="/registrace">
          {copy.createAccount}
        </StoreLink>
      </p>
    </section>
  );
};
