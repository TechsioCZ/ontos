import type { Metadata } from "next";
import { AccountShell } from "@/components/account-shell";
import StoreLink from "@/components/store-link";
import { AccountProfilePage } from "@/features/account/account-profile-page";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerAddressBook } from "@/ontos/address-book";
import { requestChannel } from "@/ontos/channel";
import { readCompanies } from "@/ontos/company-account";
import { readCustomerProfile } from "@/ontos/customer-profile";
import { getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.profile };
};

const AccountPage = async () => {
  const channel = await requestChannel();
  if (channel === "B2B") {
    const companies = await readCompanies().catch(() => null);
    return (
      <AccountShell active="profile">
        <h1>Firemní účet</h1>
        {companies === null && <p role="alert">Firemní přístupy se nepodařilo načíst.</p>}
        {companies?.length === 0 && <p>Nemáte aktivní přístup k firemnímu profilu.</p>}
        {companies?.map(({ counterpartyId, users }) => (
          <section key={counterpartyId}>
            <h2>Firma · {counterpartyId}</h2>
            {users !== null && (
              <>
                <h3>Uživatelé firmy</h3>
                <ul>
                  {users.map((id) => (
                    <li key={id}>{id}</li>
                  ))}
                </ul>
              </>
            )}
          </section>
        ))}
      </AccountShell>
    );
  }
  // The owner reads authenticate this request independently; render only after admission succeeds.
  const [account, result, initialAddressBook] = await Promise.all([
    requireCustomerAccount(),
    readCustomerProfile()
      .then(({ profile }) => ({ profile, state: "ready" }) as const)
      .catch(() => ({ state: "unavailable" }) as const),
    readCustomerAddressBook()
      .then((book) => ({ book, state: "ready" }) as const)
      .catch(() => ({ state: "unavailable" }) as const),
  ]);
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
  return (
    <AccountProfilePage
      account={account}
      initialAddressBook={initialAddressBook}
      profile={result.profile}
    />
  );
};

export default AccountPage;
