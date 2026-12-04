import { Effect, Schema } from "effect";
import type { Metadata } from "next";

import { AccountShell } from "@/components/account-shell";
import { AccountOverview } from "@/features/account/account-overview";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
import { getDictionary } from "@/ontos/active-market";
import type { CustomerOrder } from "@/ontos/order-model";

import { storefrontRuntime } from "@/ontos/runtime";

const isError = Schema.is(Schema.instanceOf(Error));

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.overview };
};

export const dynamic = "force-dynamic";

const AccountPage = async () => {
  const account = await requireCustomerAccount();
  // The newest saved OntOS order; an owner outage only hides the panel's order, never the overview.
  let latest: CustomerOrder | null | undefined;
  try {
    const { orders } = await readCustomerOrders(account);
    const [order] = orders;
    latest = order ?? null;
  } catch (error) {
    storefrontRuntime.runSync(
      Effect.logError("[AKROS] overview orders", isError(error) ? error.message : error),
    );
  }
  return (
    <AccountShell active="overview">
      <AccountOverview account={account} latest={latest} />
    </AccountShell>
  );
};

export default AccountPage;
