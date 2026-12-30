import { requireCustomerOrders } from "@/ontos/customer-orders";
import type { Metadata } from "next";
import { AccountShell } from "@/components/account-shell";
import { AccountOrders } from "@/features/account/account-orders";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.orders };
};
export const dynamic = "force-dynamic";
const OrderHistoryPage = async ({
  searchParams,
}: {
  searchParams: Promise<{ offset?: string }>;
}) => {
  const { offset: requested } = await searchParams;
  const parsed = Number(requested ?? 0);
  const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  const { orders, total } = await requireCustomerOrders(undefined, offset);
  return (
    <AccountShell active="orders">
      <AccountOrders offset={offset} orders={orders} total={total} />
    </AccountShell>
  );
};

export default OrderHistoryPage;
