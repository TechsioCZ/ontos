import { Suspense } from "react";
import type { Metadata } from "next";
import { AccountShell } from "@/components/account-shell";
import StoreLink from "@/components/store-link";
import { AccountProfilePage } from "@/features/account/account-profile-page";
import { CompanyAccount } from "@/features/account/company-account";
import { CustomerAddressBook } from "@/features/account/customer-address-book";
import { CustomerConsents } from "@/features/account/customer-consents";
import { requireCustomerAccount } from "@/ontos/account";
import { readCustomerAddressBook } from "@/ontos/address-book";
import {
  companySummary,
  readCompanyAddressBook,
  readCompanyGrants,
  readCompanyProfile,
} from "@/ontos/company-account";
import { readCustomerProfile } from "@/ontos/customer-profile";
import { OntosError } from "@/ontos/gateway";
import { companyOf } from "@/ontos/session-company";
import type { SessionCompany } from "@/ontos/session-company";
import { readCustomerRetailConsents } from "@/ontos/retail-consents";
import { getActiveMarket, getDictionary } from "@/ontos/active-market";

export const generateMetadata = async (): Promise<Metadata> => {
  const { account } = await getDictionary();
  return { title: account.shell.profile };
};

const readConsents = async () => {
  const { locale } = await getActiveMarket();
  try {
    return { consents: await readCustomerRetailConsents(locale), kind: "ready" as const };
  } catch (error) {
    return OntosError.is(error) && error.status === 403
      ? { kind: "newsletter" as const }
      : { kind: "unavailable" as const };
  }
};
/** Starts every owner read of the page at once; each settles on its own, so none holds back the others. */
const readDetails = () => ({
  addressBook: Promise.allSettled([readCustomerAddressBook()]),
  consents: Promise.allSettled([readConsents()]),
  profile: Promise.allSettled([readCustomerProfile()]),
});
type Details = ReturnType<typeof readDetails>;

const Addresses = async ({ read }: { read: Details["addressBook"] }) => {
  const [book] = await read;
  return (
    <CustomerAddressBook
      initial={
        book.status === "fulfilled"
          ? { book: book.value, state: "ready" }
          : { state: "unavailable" }
      }
    />
  );
};
const Consents = async ({ read }: { read: Details["consents"] }) => {
  const [result] = await read;
  if (result.status === "rejected") {
    return <CustomerConsents initial={{ state: "unavailable" }} />;
  }
  return result.value.kind === "ready" ? (
    <CustomerConsents initial={{ consents: result.value.consents, state: "ready" }} />
  ) : (
    <CustomerConsents initial={{ state: result.value.kind }} />
  );
};

/** The company the signed-in person buys for: its profile, shared addresses and who else may act for it. */
const Company = async ({ company }: { company: SessionCompany }) => {
  const { counterpartyId, permissions, profileId } = company;
  const [
    {
      account: { company: copy },
    },
    profile,
    grants,
    addressBook,
  ] = await Promise.all([
    getDictionary(),
    readCompanyProfile(counterpartyId, profileId).catch(() => null),
    permissions.includes("counterparty.access.read")
      ? readCompanyGrants(counterpartyId)
          .then((value) => ({ grants: value, state: "ready" as const }))
          .catch(() => ({ state: "unavailable" as const }))
      : { state: "forbidden" as const },
    permissions.includes("counterparty.address_book.use")
      ? readCompanyAddressBook(counterpartyId, profileId)
          .then((book) => ({ initial: { book, state: "ready" as const } }))
          .catch(() => ({ initial: { state: "unavailable" as const } }))
      : { state: "forbidden" as const },
  ]);
  return (
    <section className="mt-(--dimension-40)">
      <h2 className="text-(length:--sf-account-section-size) font-bold leading-(--sf-account-heading-leading)">
        {copy.title}
      </h2>
      <p className="mt-(--dimension-12) mb-(--dimension-32) text-(--sf-account-muted)">
        {copy.description}
      </p>
      <CompanyAccount
        addressBook={addressBook}
        company={companySummary(company)}
        grants={grants}
        profile={profile}
      />
    </section>
  );
};

const Profile = async ({
  account,
  details,
}: {
  account: Awaited<ReturnType<typeof requireCustomerAccount>>;
  details: Details;
}) => {
  const [
    [result],
    {
      account: { loading, profile, shell },
    },
  ] = await Promise.all([details.profile, getDictionary()]);
  const company = companyOf(account);
  const companySection = company !== null && company !== "unavailable" && (
    <Suspense fallback={<output className="block min-h-96">{loading}</output>}>
      <Company company={company} />
    </Suspense>
  );
  if (result.status === "rejected") {
    return (
      <AccountShell active="profile">
        <h1>{shell.profile}</h1>
        <p>{profile.loginEmailValue(account.email)}</p>
        <p role="alert">{profile.loadFailed}</p>
        <StoreLink href="/muj-ucet">{profile.retry}</StoreLink>
        {companySection}
      </AccountShell>
    );
  }
  return (
    <AccountProfilePage account={account} profile={result.value.profile}>
      {companySection}
      <Suspense fallback={<output className="block min-h-96">{loading}</output>}>
        <Addresses read={details.addressBook} />
      </Suspense>
      <Suspense fallback={<output className="block">{loading}</output>}>
        <Consents read={details.consents} />
      </Suspense>
    </AccountProfilePage>
  );
};

const AccountPage = async () => {
  // The owner reads authenticate this request independently; render only after admission succeeds.
  const details = readDetails();
  const [account, cs] = await Promise.all([requireCustomerAccount(), getDictionary()]);
  return (
    <Suspense
      fallback={
        <AccountShell active="profile">
          <h1>{cs.account.shell.profile}</h1>
          <output className="block min-h-96">{cs.account.loading}</output>
        </AccountShell>
      }
    >
      <Profile account={account} details={details} />
    </Suspense>
  );
};
export default AccountPage;
