"use client";
import StoreLink from "@/components/store-link";
import { AccountOrderDetail } from "@/features/account/account-order-detail";
import { OrderEmailStatus } from "./order-email-status";
import { useDictionary } from "@/ontos/market-context";
import { isOnlinePaymentDue } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";
import { OnlinePaymentDue } from "./online-payment";

export const OrderConfirmation = ({
  cardGateway,
  order,
}: {
  /** The demo card gateway runs here (`ONTOS_DEMO_CARD_GATEWAY`); without it no card payment can be made. */
  cardGateway: boolean;
  order: CustomerOrder;
}) => {
  const copy = useDictionary().checkout.placed;
  const email = order.contact?.email;
  return (
    <section className="mx-auto grid max-w-5xl gap-8 py-8" data-sf-checkout>
      <header>
        <h1 className="text-lg font-bold">{copy.saved(order.number)}</h1>
        <p className="mt-4">{copy.accountText}</p>
      </header>
      {cardGateway && isOnlinePaymentDue(order) && <OnlinePaymentDue orderId={order.id} />}
      {email !== undefined && email !== "" && (
        <OrderEmailStatus email={email} orderNumber={order.number} />
      )}
      <AccountOrderDetail order={order} repeatable={false} />
      <StoreLink className="underline" href="/historie-objednavek">
        {copy.myOrders}
      </StoreLink>
    </section>
  );
};
