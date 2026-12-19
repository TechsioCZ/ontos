"use client";

import StoreLink from "@/components/store-link";
import type { ReactNode } from "react";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { StorefrontBreadcrumbs } from "@/components/storefront-breadcrumbs";
import { useDictionary } from "@/ontos/market-context";

/** Account tabs; the label is the `account.shell` dictionary key, tabs without `href` are not in the prototype. */
const navigation = [
  { href: "/muj-ucet/prehled", key: "overview" },
  { href: "/muj-ucet", key: "profile" },
  { href: "/historie-objednavek", key: "orders" },
  { href: "/muj-ucet/faktury", key: "invoices" },
  { key: "watchdog" },
  { href: "/muj-ucet/reklamace", key: "claims" },
  { key: "commission" },
  { key: "service" },
] as const;
type AccountSection =
  | "overview"
  | "profile"
  | "orders"
  | "favorites"
  | "tracking"
  | "claims"
  | "invoices";
export const AccountShell = ({
  active,
  children,
  title: customTitle,
}: {
  active: AccountSection;
  children: ReactNode;
  title?: string;
}) => {
  const { account, header } = useDictionary();
  const labels = account.shell;
  const title = customTitle ?? labels[active];
  let parent = active;
  if (active === "favorites") {
    parent = "overview";
  } else if (active === "tracking") {
    parent = "orders";
  }
  return (
    <div className="min-h-screen bg-(--color-base)">
      <SiteHeader />
      <main
        className="bg-(--sf-account-surface) px-(--dimension-16) pt-(--dimension-40) pb-(--dimension-80) text-(length:--sf-account-body-size) font-medium leading-(--sf-account-leading) text-fg-primary [font-optical-sizing:var(--sf-account-optical-sizing)]"
        data-sf-account
      >
        <div className="mx-auto w-full max-w-(--sf-account-width)" data-sf-account-body>
          <StorefrontBreadcrumbs
            className="mb-(--dimension-20)"
            items={[
              { href: "/", label: header.home },
              ...(active === "profile" ? [] : [{ href: "/muj-ucet", label: labels.profile }]),
              { label: title },
            ]}
          />
          <section
            aria-label={title}
            className="min-w-0 rounded-(--dimension-8) bg-(--color-base) p-(--dimension-32) max-sm:p-(--dimension-16)"
          >
            <nav
              aria-label={labels.navigation}
              className="mb-(--dimension-40) flex flex-wrap border-b border-(--sf-account-divider)"
              data-account-navigation
            >
              {navigation.map((item) => (
                <LinkButton
                  aria-current={item.key === parent ? "page" : undefined}
                  as={StoreLink}
                  className="shrink-0 whitespace-nowrap hover:underline data-disabled:opacity-50 aria-[current=page]:border-b-(length:--sf-account-tab-border) aria-[current=page]:border-(--sf-account-accent)"
                  disabled={!("href" in item)}
                  href={"href" in item ? item.href : "#"}
                  key={item.key}
                  size="sm"
                  title={"href" in item ? undefined : labels.unavailableSection}
                  unstyled
                >
                  {labels[item.key]}
                </LinkButton>
              ))}
            </nav>
            {children}
          </section>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
};
