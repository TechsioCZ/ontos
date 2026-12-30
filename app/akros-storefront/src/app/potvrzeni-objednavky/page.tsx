import { notFound } from "next/navigation";
import { readSessionOrders } from "@/ontos/customer-orders";
import { onlinePaymentGateway } from "@/ontos/config";
import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { mockPaymentPath, verifyMockPaymentToken } from "@/ontos/mock-payment";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { OrderConfirmation } from "@/features/checkout/order-confirmation";
import { GuestOrderConfirmation } from "@/features/checkout/guest-order-confirmation";
import { GatewayForward } from "@/features/checkout/online-payment";

export const dynamic = "force-dynamic";
export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.placed.title };
};

/** The placement's gateway session of this very order, if the confirmation was opened with one. */
const gatewayOf = (orderId: string, token: string | undefined) => {
  const session = token === undefined ? null : verifyMockPaymentToken(token);
  return session === null || token === undefined || session.orderId !== orderId
    ? undefined
    : mockPaymentPath(session.locale, token);
};

const OrderConfirmationPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ order?: string; payment?: string }>;
}) => {
  const { order: id, payment } = await searchParams;
  if (id === undefined || id === "") {
    notFound();
  }
  const paymentGateway = onlinePaymentGateway();
  const cardGateway = paymentGateway !== null;
  const gateway = paymentGateway === "mock" ? gatewayOf(id, payment) : undefined;
  const forward = gateway === undefined ? null : <GatewayForward href={gateway} />;
  // One read admits the session and answers its order; a visitor without an admitted session has a guest receipt.
  const page = await readSessionOrders(id);
  if (page === null) {
    return (
      <StorefrontWideShell>
        <GuestOrderConfirmation
          cardGateway={cardGateway}
          orderId={id}
          paymentGateway={paymentGateway ?? "mock"}
        />
        {forward}
      </StorefrontWideShell>
    );
  }
  const order = page.orders.at(0);
  if (order === undefined) {
    notFound();
  }
  return (
    <StorefrontWideShell>
      <OrderConfirmation
        cardGateway={cardGateway}
        order={order}
        paymentGateway={paymentGateway ?? "mock"}
      />
      {forward}
    </StorefrontWideShell>
  );
};

export default OrderConfirmationPage;
