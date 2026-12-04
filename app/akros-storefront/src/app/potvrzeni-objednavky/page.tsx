import { notFound } from "next/navigation";
import { readRequestAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
import type { Metadata } from "next";
import { getDictionary } from "@/ontos/active-market";
import { StorefrontWideShell } from "@/components/storefront-shell";
import { OrderConfirmation } from "@/features/checkout/order-confirmation";
import { GuestOrderConfirmation } from "@/features/checkout/guest-order-confirmation";

export const dynamic = "force-dynamic";
export const generateMetadata = async (): Promise<Metadata> => {
  const { checkout } = await getDictionary();
  return { title: checkout.placed.title };
};
const OrderConfirmationPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ order?: string }>;
}) => {
  const account = await readRequestAccount();
  const { order: id } = await searchParams;
  if (id === undefined || id === "") {
    notFound();
  }
  if (!account) {
    return (
      <StorefrontWideShell>
        <GuestOrderConfirmation orderId={id} />
      </StorefrontWideShell>
    );
  }
  const { orders } = await readCustomerOrders(account, id);
  const order = orders.at(0);
  if (order === undefined) {
    notFound();
  }
  return (
    <StorefrontWideShell>
      <OrderConfirmation order={order} />
    </StorefrontWideShell>
  );
};

export default OrderConfirmationPage;
