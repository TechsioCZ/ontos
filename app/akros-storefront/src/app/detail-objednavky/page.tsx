import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AccountShell } from "@/components/account-shell";
import { AccountOrderDetail } from "@/features/account/account-order-detail";
import { requireCustomerAccount } from "@/ontos/account";
import { getDictionary } from "@/ontos/active-market";
import { readCustomerOrders } from "@/ontos/customer-orders";

export const dynamic = "force-dynamic";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.orderDetail };
};
const OrderDetailPage = async ({ searchParams }: { searchParams: Promise<{ order?: string }> }) => {
  const account = await requireCustomerAccount();
  const { order: id } = await searchParams;
  if (id === undefined || id.length === 0) {
    notFound();
  }
  const { orders } = await readCustomerOrders(account, id);
  const order = orders.at(0);
  if (order === undefined) {
    notFound();
  }
  const dictionary = await getDictionary();
  return (
    <AccountShell active="orders" title={dictionary.account.orderDetail.title(order.number)}>
      <AccountOrderDetail order={order} />
    </AccountShell>
  );
};

export default OrderDetailPage;
