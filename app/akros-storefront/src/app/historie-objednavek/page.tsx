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
  // The edge independently verifies this request's cookie. Never release the result before
  // page admission and the account-id check, including when orders finish first.
  const admission = requireCustomerAccount();
  const load = async () => {
    const params = await searchParams;
    const parsed = Number(params.offset ?? 0);
    const offset = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    return { ...(await readCustomerOrders(admission, undefined, offset)), offset };
  };
  const ordersRead = Promise.allSettled([load()]);
  const [, cs] = await Promise.all([admission, getDictionary()]);
  const renderOrders = async () => {
    const [result] = await ordersRead;
    if (result.status === "rejected") {
      throw result.reason;
    }
    const { offset, orders, total } = result.value;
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
