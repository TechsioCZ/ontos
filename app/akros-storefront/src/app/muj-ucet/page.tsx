import type { Metadata } from "next";
import { AccountShell } from "@/components/account-shell";
import StoreLink from "@/components/store-link";
import { AccountHeading } from "@/features/account/account-content";
import { AccountProfilePage } from "@/features/account/account-profile-page";
import { CompanyAccount } from "@/features/account/company-account";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerAddressBook } from "@/ontos/address-book";
import { requestChannel } from "@/ontos/channel";
import {
  readCompanies,
  readCompanyAddressBook,
  readCompanyGrants,
  readCompanyProfile,
} from "@/ontos/company-account";
import { readCustomerProfile } from "@/ontos/customer-profile";
import { readCustomerRetailConsents } from "@/ontos/retail-consents";
import { getActiveMarket, getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.profile };
};

const AccountPage = async ({
  searchParams,
}: {
  searchParams?: Promise<{ firma?: string | string[] }>;
}) => {
  const channel = await requestChannel();
  if (channel === "B2B") {
    const { account } = await getDictionary();
    const copy = account.company;
    const companies = await readCompanies().catch(() => null);
    if (companies === null || companies.length === 0) {
      return (
        <AccountShell active="profile">
          <AccountHeading title={copy.title} />
          {companies === null ? <p role="alert">{copy.loadFailed}</p> : <p>{copy.noCompanies}</p>}
        </AccountShell>
      );
    }
    const params = await searchParams;
    const requested = params?.firma;
    const selected = companies.find(({ counterpartyId }) => counterpartyId === requested);
    const companyLinks = (
      <nav
        aria-label={copy.companiesLabel}
        className="mb-(--dimension-24) flex flex-wrap gap-(--dimension-12)"
      >
        {companies.map(({ counterpartyId }) => (
          <StoreLink
            aria-current={counterpartyId === selected?.counterpartyId ? "page" : undefined}
            className="underline aria-[current=page]:font-bold"
            href={`/muj-ucet?firma=${encodeURIComponent(counterpartyId)}`}
            key={counterpartyId}
          >
            {copy.companyLabel} {counterpartyId}
          </StoreLink>
        ))}
      </nav>
    );
    if (selected === undefined) {
      return (
        <AccountShell active="profile">
          <AccountHeading description={copy.chooseCompany} title={copy.title} />
          {companyLinks}
        </AccountShell>
      );
    }
    const canReadAccess = selected.permissions.includes("counterparty.access.read");
    const canUseAddresses = selected.permissions.includes("counterparty.address_book.use");
    const [profile, grants, addressBook] = await Promise.all([
      readCompanyProfile(selected.counterpartyId, selected.profileId).catch(() => null),
      canReadAccess
        ? readCompanyGrants(selected.counterpartyId)
            .then((value) => ({ grants: value, state: "ready" as const }))
            .catch(() => ({ state: "unavailable" as const }))
        : Promise.resolve({ state: "forbidden" as const }),
      canUseAddresses
        ? readCompanyAddressBook(selected.counterpartyId, selected.profileId)
            .then((book) => ({ book, state: "ready" as const }))
            .catch(() => ({ state: "unavailable" as const }))
        : Promise.resolve({ state: "forbidden" as const }),
    ]);
    return (
      <AccountShell active="profile">
        <AccountHeading description={copy.description} title={copy.title} />
        {companies.length > 1 && companyLinks}
        <CompanyAccount
          addressBook={
            addressBook.state === "forbidden"
              ? { state: "forbidden" }
              : {
                  initial:
                    addressBook.state === "ready"
                      ? { book: addressBook.book, state: "ready" }
                      : { state: "unavailable" },
                }
          }
          company={selected}
          grants={grants}
          profile={profile}
        />
      </AccountShell>
    );
  }
  // The owner reads authenticate this request independently; render only after admission succeeds.
  const { locale } = await getActiveMarket();
  const [account, result, initialAddressBook, initialConsents] = await Promise.all([
    requireCustomerAccount(),
    readCustomerProfile()
      .then(({ profile }) => ({ profile, state: "ready" }) as const)
      .catch(() => ({ state: "unavailable" }) as const),
    readCustomerAddressBook()
      .then((book) => ({ book, state: "ready" }) as const)
      .catch(() => ({ state: "unavailable" }) as const),
    readCustomerRetailConsents(locale)
      .then((consents) => ({ consents, state: "ready" }) as const)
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
      initialConsents={initialConsents}
      profile={result.profile}
    />
  );
};

export default AccountPage;
