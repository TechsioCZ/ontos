import { Suspense } from "react";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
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
  const [account, params, cs] = await Promise.all([
    requireCustomerAccount(),
    searchParams,
    getDictionary(),
  ]);
  const parsed = Number(params.offset ?? 0);
  const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  const renderOrders = async () => {
    const { orders, total } = await readCustomerOrders(account, undefined, offset);
    return <AccountOrders offset={offset} orders={orders} total={total} />;
  };
  return (
    <AccountShell active="orders">
      <Suspense fallback={<output className="block min-h-96">{cs.account.loading}</output>}>
        {renderOrders()}
      </Suspense>
    </AccountShell>
  );
};

export default OrderHistoryPage;
