import { Suspense } from "react";
import { Effect, Schema } from "effect";
import type { Metadata } from "next";

import { AccountShell } from "@/components/account-shell";
import { AccountOverview } from "@/features/account/account-overview";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerOrders } from "@/ontos/customer-orders";
import { readCustomerProfile } from "@/ontos/customer-profile";
import { getDictionary } from "@/ontos/active-market";
import type { CustomerOrder } from "@/ontos/order-model";

import { storefrontRuntime } from "@/ontos/runtime";

const isError = Schema.is(Schema.instanceOf(Error));

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.overview };
};

export const dynamic = "force-dynamic";

const Overview = async ({
  account,
  profileRead,
}: {
  account: Awaited<ReturnType<typeof requireCustomerAccount>>;
  profileRead: Promise<[PromiseSettledResult<Awaited<ReturnType<typeof readCustomerProfile>>>]>;
}) => {
  const [[profile], [orderResult]] = await Promise.all([
    profileRead,
    Promise.allSettled([readCustomerOrders(account)]),
  ]);
  const name = profile.status === "fulfilled" ? profile.value.profile.displayName.trim() : "";
  // The newest saved OntOS order; an owner outage only hides the panel's order, never the overview.
  let latest: CustomerOrder | null | undefined;
  if (orderResult.status === "fulfilled") {
    const [order] = orderResult.value.orders;
    latest = order ?? null;
  } else {
    const error: unknown = orderResult.reason;
    storefrontRuntime.runSync(
      Effect.logError("[AKROS] overview orders", isError(error) ? error.message : error),
    );
  }
  return (
    <AccountOverview
      account={account}
      displayName={name === "" ? account.name : name}
      latest={latest}
    />
  );
};

const AccountPage = async () => {
  const profileRead = Promise.allSettled([readCustomerProfile()]);
  const [account, cs] = await Promise.all([requireCustomerAccount(), getDictionary()]);
  return (
    <AccountShell active="overview">
      <Suspense fallback={<output className="block min-h-96">{cs.account.loading}</output>}>
        <Overview account={account} profileRead={profileRead} />
      </Suspense>
    </AccountShell>
  );
};
export default AccountPage;
