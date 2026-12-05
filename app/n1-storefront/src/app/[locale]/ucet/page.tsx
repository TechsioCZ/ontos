import { headers } from "next/headers";
import { Suspense } from "react";
import { AccountView } from "@/features/account-view";
import { getDictionary } from "@/i18n";
import { getCustomerProfile } from "@/ontos/customer-profile-server";
import type { CustomerProfilePageState } from "@/ontos/customer-profile";
import { portalRequestContext } from "@/ontos/portal-server";

const AccountPage = async ({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) => {
  const [{ locale }, incoming, { tab }] = await Promise.all([params, headers(), searchParams]);
  const initialTab = tab === "orders" || tab === "addresses" ? tab : "profile";
  const origin = incoming.get("x-n1-request-origin");
  const dictionary = getDictionary(locale);
  let initial: CustomerProfilePageState | Promise<CustomerProfilePageState> | null = null;
  if (incoming.get("x-n1-document") !== "0") {
    initial =
      origin === null
        ? { state: "unavailable" }
        : getCustomerProfile(portalRequestContext(origin, incoming.get("cookie") ?? undefined));
  }
  // Let the shared session provider mount while the server reads the profile.
  return (
    <Suspense
      fallback={
        <article className="mx-auto flex min-h-[424px] w-full max-w-5xl flex-col items-start gap-4 p-4">
          <h1 className="text-xl leading-normal font-bold">{dictionary.accountPage.heading}</h1>
          <output>{dictionary.accountPage.loading}</output>
        </article>
      }
    >
      <AccountView
        dictionary={dictionary}
        initial={initial}
        initialTab={initialTab}
        locale={locale}
      />
    </Suspense>
  );
};
export default AccountPage;
