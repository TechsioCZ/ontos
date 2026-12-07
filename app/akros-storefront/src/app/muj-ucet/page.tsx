import type { Metadata } from "next";
import { AccountShell } from "@/components/account-shell";
import StoreLink from "@/components/store-link";
import { AccountProfilePage } from "@/features/account/account-profile-page";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerProfile } from "@/ontos/customer-profile";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.profile };
};

const AccountPage = async () => {
  const account = await requireCustomerAccount();
  const result = await readCustomerProfile()
    .then(({ profile }) => ({ profile, state: "ready" }) as const)
    .catch(() => ({ state: "unavailable" }) as const);
  if (result.state === "unavailable") {
    const {
      account: { profile, shell },
    } = await getDictionary();
    return (
      <AccountShell active="profile">
        <h1>{shell.profile}</h1>
        <p>{profile.loginEmailValue(account.email)}</p>
        <p role="alert">{profile.loadFailed}</p>
        <StoreLink href="/muj-ucet">{profile.retry}</StoreLink>
      </AccountShell>
    );
  }
  return <AccountProfilePage account={account} profile={result.profile} />;
};

export default AccountPage;
