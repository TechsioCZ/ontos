import type { Metadata } from "next";
import { AccountLink } from "@/features/account/account-link";
import { AccountShell } from "@/components/account-shell";
import { AccountHeading, AccountPanel } from "@/features/account/account-content";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.claims.pageTitle };
};
const AccountClaimsPage = async () => {
  const {
    account: { claims, shell },
  } = await getDictionary();
  return (
    <AccountShell active="claims">
      <AccountHeading description={claims.description} title={shell.claims} />
      <div className="grid gap-(--dimension-24) md:grid-cols-2">
        <AccountPanel title={claims.findOrder}>
          <p className="mb-(--dimension-24)">{claims.findOrderText}</p>
          <AccountLink
            appearance="outline"
            data-account-action
            href="/historie-objednavek"
            severity="secondary"
            size="sm"
          >
            {claims.openOrders}
          </AccountLink>
        </AccountPanel>
        <AccountPanel title={claims.contactSupport}>
          <p className="mb-(--dimension-24)">{claims.contactSupportText}</p>
          <AccountLink data-account-action href="/kontakty" severity="primary" size="sm">
            {claims.goToContacts}
          </AccountLink>
        </AccountPanel>
      </div>
    </AccountShell>
  );
};

export default AccountClaimsPage;
