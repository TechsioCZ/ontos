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
  paymentGateway = "mock",
}: {
  /** An online card gateway is offered here (Comgate or the demo gateway); without it no card payment can be made. */
  cardGateway: boolean;
  order: CustomerOrder;
  /** Which online gateway the payment button opens. */
  paymentGateway?: "comgate" | "mock";
}) => {
  const copy = useDictionary().checkout.placed;
  const email = order.contact?.email;
  return (
    <section className="mx-auto grid max-w-5xl gap-8 py-8" data-sf-checkout>
      <header>
        <h1 className="text-lg font-bold">{copy.saved(order.number)}</h1>
        <p className="mt-4">{copy.accountText}</p>
      </header>
      {cardGateway && isOnlinePaymentDue(order) && (
        <OnlinePaymentDue
          gateway={paymentGateway}
          key={`${order.id}:${order.payment?.status}`}
          orderId={order.id}
          paymentStatus={order.payment?.status}
        />
      )}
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
