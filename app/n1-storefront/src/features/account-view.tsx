"use client";

import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { use, useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@techsio/ui-kit/atoms/button";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { StatusText } from "@techsio/ui-kit/atoms/status-text";
import { Tabs } from "@techsio/ui-kit/molecules/tabs";
import type { Dictionary } from "@/i18n";
import type { CustomerProfilePageState } from "@/ontos/customer-profile";
import { logoutPortal } from "@/ontos/portal-client";
import { readCustomerProfile } from "@/ontos/customer-profile-client";
import { usePortalAuth } from "./auth-view";
import { useAccountRead } from "./account-reads";
import type { createAccountReads } from "./account-reads";
import { CustomerProfileForm } from "./customer-profile-form";
import { useAccountProfileDraft } from "./account-profile-draft";
import type { CustomerAddressIdentity } from "@/ontos/customer-addresses-client";
import { CustomerOrdersPanel, useCustomerOrders } from "./customer-orders-panel";
import { CustomerAddressesPanel, useCustomerAddresses } from "./customer-addresses-panel";

const subscribeDesktop = (listener: () => void) => {
  const media = window.matchMedia("(min-width: 48rem)");
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
};
const desktopSnapshot = () => window.matchMedia("(min-width: 48rem)").matches;
const serverSnapshot = () => false;
type ReadTab = "addresses" | "orders";

/** Display-read continuity requires a fresh proof of the same opaque customer, never just an email. */
const useAccountReadIdentity = (observed: CustomerAddressIdentity | null) => {
  const [cachedIdentity, setCachedIdentity] = useState(observed);
  const sameCustomer =
    cachedIdentity !== null &&
    observed !== null &&
    cachedIdentity.customerKey !== undefined &&
    cachedIdentity.customerKey === observed.customerKey &&
    cachedIdentity.email === observed.email &&
    cachedIdentity.name === observed.name;
  const identity = sameCustomer ? cachedIdentity : observed;
  if (cachedIdentity !== identity) {
    setCachedIdentity(identity);
  }
  return identity;
};

const accountSessionLoading = (
  auth: ReturnType<typeof usePortalAuth>,
  initial: CustomerProfilePageState | null,
) =>
  !auth.loaded ||
  (auth.pending && auth.outcome.state !== "admitted") ||
  (auth.outcome.state === "admitted" &&
    initial?.state === "ready" &&
    initial.viewerEmail !== auth.outcome.email);

const useAccountTab = (initialTab: "profile" | "addresses" | "orders") => {
  const [selection, setSelection] = useState<{ initialTab: typeof initialTab; tab: string }>({
    initialTab,
    tab: initialTab,
  });
  const tab = selection.initialTab === initialTab ? selection.tab : initialTab;
  if (selection.initialTab !== initialTab) {
    setSelection({ initialTab, tab: initialTab });
  }
  const setTab = (value: string) => setSelection({ initialTab, tab: value });
  return { setTab, tab };
};

const useAccountTabReads = (
  cache: ReturnType<typeof createAccountReads>,
  identity: CustomerAddressIdentity | null,
  tab: string,
  locale: string,
  enabled: boolean,
) => {
  const [intent, setIntent] = useState<{ identity: CustomerAddressIdentity; tab: ReadTab } | null>(
    null,
  );
  const intentTab = intent?.identity === identity ? intent.tab : null;
  const warmTab = (next: ReadTab) => {
    if (enabled && identity !== null && next !== tab && next !== intentTab) {
      setIntent({ identity, tab: next });
    }
  };
  // Keep the selected and warmed reads in the same cache, scoped to this admission.
  const addresses = useCustomerAddresses(
    cache.addresses,
    identity,
    enabled && (tab === "addresses" || intentTab === "addresses"),
  );
  const orders = useCustomerOrders(
    cache.orders,
    identity,
    locale,
    enabled && (tab === "orders" || intentTab === "orders"),
  );
  return { addresses, orders, warmTab };
};

/** A fresh native profile is bound to its verified Portal viewer, never to its editable contact email. */
const useAccountProfile = (
  auth: ReturnType<typeof usePortalAuth>,
  identity: CustomerAddressIdentity | null,
  initial: CustomerProfilePageState | null,
  active: boolean,
) => {
  const router = useRouter();
  const viewerEmail = initial?.state === "ready" ? initial.viewerEmail : null;
  const email = auth.outcome.state === "admitted" ? auth.outcome.email : null;
  const profileSeed =
    initial?.state === "ready" && viewerEmail !== email ? undefined : (initial ?? undefined);
  const { refresh: handleProfileRefresh, state } = useAccountRead(
    auth.accountReads.profile,
    "profile",
    email !== null && active,
    () => readCustomerProfile(email ?? ""),
    profileSeed,
  );
  const draft = useAccountProfileDraft(identity, state);
  const handleReload = () =>
    auth.refresh((next) => {
      if (next.state === "admitted" && next.email === email) {
        handleProfileRefresh();
      } else {
        router.refresh();
      }
    });
  useEffect(() => {
    if (
      auth.loaded &&
      !auth.pending &&
      (auth.outcome.state === "admitted" || auth.outcome.state === "anonymous") &&
      ((viewerEmail !== null && viewerEmail !== email) ||
        (initial?.state === "anonymous" && email !== null))
    ) {
      router.refresh();
    }
  }, [auth.loaded, auth.outcome.state, auth.pending, email, initial?.state, router, viewerEmail]);
  return { draft, handleProfileRefresh, handleReload, state };
};

const renderAccountProfile = (
  d: Dictionary,
  pending: boolean,
  { draft, handleProfileRefresh, handleReload, state }: ReturnType<typeof useAccountProfile>,
) => {
  if (pending || state.state === "loading") {
    return <output>{d.accountPage.loading}</output>;
  }
  if (state.state === "ready") {
    return (
      <CustomerProfileForm
        dictionary={d}
        disabled={pending}
        initialDraft={draft.fields}
        key={state.profile.version}
        onDraftChange={draft.handleChange}
        onReload={handleProfileRefresh}
        profile={state.profile}
      />
    );
  }
  return (
    <div className="flex flex-col items-start gap-4">
      <StatusText status="error">
        {state.state === "forbidden" ? d.accountPage.forbidden : d.accountPage.unavailable}
      </StatusText>
      <Button appearance="outline" onClick={handleReload} severity="secondary" size="md">
        {d.accountPage.reload}
      </Button>
    </div>
  );
};

export const AccountView = ({
  dictionary: d,
  initial: profileRead,
  initialTab = "profile",
  locale,
}: {
  dictionary: Dictionary;
  initial: CustomerProfilePageState | Promise<CustomerProfilePageState> | null;
  initialTab?: "profile" | "addresses" | "orders";
  locale: string;
}) => {
  const initial = profileRead !== null && "then" in profileRead ? use(profileRead) : profileRead;
  const auth = usePortalAuth({ mode: "login" });
  const desktop = useSyncExternalStore(subscribeDesktop, desktopSnapshot, serverSnapshot);
  const { setTab, tab } = useAccountTab(initialTab);
  const observed = auth.loaded && auth.outcome.state === "admitted" ? auth.outcome : null;
  const admitted = observed !== null;
  const identity = useAccountReadIdentity(observed);
  const loadingSession = accountSessionLoading(auth, initial);
  const readsActive = !auth.pending && !loadingSession;
  const profile = useAccountProfile(auth, identity, initial, readsActive && tab === "profile");
  // Keep cache lifetimes above presentation guards; a pending admission never renders private data.
  const { addresses, orders, warmTab } = useAccountTabReads(
    auth.accountReads,
    identity,
    tab,
    locale,
    readsActive,
  );
  let content;
  if (loadingSession) {
    content = <output>{d.accountPage.loading}</output>;
  } else if (admitted) {
    content = (
      <Tabs
        appearance="underline"
        onValueChange={setTab}
        orientation={desktop ? "vertical" : "horizontal"}
        size="sm"
        value={tab}
      >
        <div className="flex w-full min-w-0 flex-col items-start gap-4 md:flex-row">
          <div className="n1-account-navigation flex w-full shrink-0 flex-wrap items-start gap-0.5 md:w-auto md:flex-col md:flex-nowrap">
            <Tabs.List>
              <div className="flex items-start gap-0.5 md:flex-col">
                <Tabs.Trigger value="profile">{d.accountPage.profile}</Tabs.Trigger>
                <Tabs.Trigger
                  onFocus={() => warmTab("addresses")}
                  onPointerEnter={() => warmTab("addresses")}
                  value="addresses"
                >
                  {d.accountPage.addresses}
                </Tabs.Trigger>
                <Tabs.Trigger
                  onFocus={() => warmTab("orders")}
                  onPointerEnter={() => warmTab("orders")}
                  value="orders"
                >
                  {d.accountPage.orders}
                </Tabs.Trigger>
              </div>
            </Tabs.List>
            <Button
              appearance="solid"
              disabled={auth.pending}
              isLoading={auth.pending}
              loadingText={d.auth.checking}
              onClick={() => auth.run(logoutPortal())}
              severity="secondary"
              size="sm"
            >
              {d.auth.signOut}
            </Button>
          </div>
          <div className="w-full min-w-0 flex-1">
            <Tabs.Content value="profile">
              <div className="flex min-w-0 flex-col gap-2">
                <h2 className="text-lg leading-normal font-semibold">{d.accountPage.profile}</h2>
                {tab === "profile" && renderAccountProfile(d, auth.pending, profile)}
              </div>
            </Tabs.Content>
            <Tabs.Content value="addresses">
              {auth.pending ? (
                <output>{d.accountPage.loading}</output>
              ) : (
                tab === "addresses" && (
                  <CustomerAddressesPanel dictionary={d} locale={locale} query={addresses} />
                )
              )}
            </Tabs.Content>
            <Tabs.Content value="orders">
              {auth.pending ? (
                <output>{d.accountPage.loading}</output>
              ) : (
                tab === "orders" && (
                  <CustomerOrdersPanel dictionary={d} locale={locale} query={orders} />
                )
              )}
            </Tabs.Content>
          </div>
        </div>
      </Tabs>
    );
  } else {
    content = (
      <div className="flex flex-col items-start gap-4">
        <p>
          {auth.outcome.state === "anonymous" ? d.accountPage.anonymous : d.accountPage.unavailable}
        </p>
        <LinkButton
          appearance="solid"
          as={NextLink}
          href={`/${locale}/prihlaseni`}
          severity="primary"
          size="md"
        >
          {d.accountPage.login}
        </LinkButton>
        <Button
          appearance="outline"
          disabled={auth.pending}
          onClick={profile.handleReload}
          severity="secondary"
          size="md"
        >
          {d.accountPage.reload}
        </Button>
      </div>
    );
  }
  return (
    <article className="mx-auto flex min-h-[424px] w-full max-w-5xl flex-col items-start gap-4 p-4">
      <h1 className="text-xl leading-normal font-bold">{d.accountPage.heading}</h1>
      {content}
    </article>
  );
};
