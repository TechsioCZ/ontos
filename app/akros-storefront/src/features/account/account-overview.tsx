"use client";

import StoreLink from "@/components/store-link";
import { LinkButton } from "@techsio/ui-kit/atoms/link-button";
import { AccountHeading, AccountPanel } from "./account-content";
import type { CustomerAccount } from "@/ontos/account";
import { formatPrice } from "@/lib/format";
import { useDictionary, useMarket } from "@/ontos/market-context";
import { orderHref, orderMoney } from "@/ontos/order-model";
import type { CustomerOrder } from "@/ontos/order-model";

/**
 * Kai's overview layout (latest order, account, four shortcuts) on OntOS data: the latest order is the newest
 * saved OntOS order of the signed-in customer (`null` = none yet, `undefined` = the read failed).
 */
export const AccountOverview = ({
  account,
  displayName,
  latest,
}: {
  account: CustomerAccount;
  displayName?: string;
  latest?: CustomerOrder | null;
}) => {
  const name = displayName ?? account.name;
  const cs = useDictionary();
  const { orderDetail, orders, orderStatus, overview, profile, shell } = cs.account;
  const locale = useMarket()?.formatLocale ?? "cs-CZ";
  const shortcuts = [
    {
      action: overview.showOrders,
      href: "/historie-objednavek",
      text: overview.shortcuts.ordersText,
      title: shell.orders,
    },
    {
      action: overview.shortcuts.favoritesAction,
      href: "/oblibene",
      text: overview.shortcuts.favoritesText,
      title: shell.favorites,
    },
    {
      action: overview.shortcuts.contactAction,
      href: "/muj-ucet",
      text: overview.shortcuts.contactText,
      title: overview.contactDetails,
    },
    {
      action: overview.shortcuts.claimsAction,
      href: "/muj-ucet/reklamace",
      text: overview.shortcuts.claimsText,
      title: shell.claims,
    },
  ];
  return (
    <>
      <AccountHeading description={overview.description} title={overview.greeting(name)} />
      <div className="grid gap-(--dimension-24) lg:grid-cols-2">
        <AccountPanel title={overview.latestTitle}>
          {latest ? (
            <>
              <div className="flex flex-wrap items-start justify-between gap-(--dimension-16)">
                <div>
                  <p className="font-bold">{latest.number}</p>
                  <p className="mt-(--dimension-8) text-(--sf-account-muted)">
                    {new Date(latest.createdAt).toLocaleDateString(locale, {
                      timeZone: "Europe/Prague",
                    })}
                  </p>
                </div>
                <p
                  className={`font-bold ${latest.status === "CANCELLED" ? "text-(--color-danger)" : "text-(--color-fg-status-success)"}`}
                >
                  {orderStatus[latest.status]}
                </p>
              </div>
              <dl className="mt-(--dimension-24) grid grid-cols-2 gap-(--dimension-16)">
                <div>
                  <dt className="text-(length:--dimension-16) text-(--sf-account-muted)">
                    {overview.itemCount}
                  </dt>
                  <dd className="mt-(--dimension-8) font-bold tabular-nums">
                    {latest.lines.length.toLocaleString(locale)}
                  </dd>
                </div>
                <div>
                  <dt className="text-(length:--dimension-16) text-(--sf-account-muted)">
                    {overview.total}
                  </dt>
                  <dd className="mt-(--dimension-8) font-bold tabular-nums">
                    {formatPrice(latest.totalMinor, orderMoney(latest))}
                  </dd>
                </div>
              </dl>
              <div className="mt-(--dimension-32) flex flex-wrap gap-(--dimension-16)">
                <LinkButton
                  as={StoreLink}
                  data-account-action
                  href={`/sledovani-zasilky?order=${encodeURIComponent(latest.id)}`}
                  severity="primary"
                  size="sm"
                >
                  {latest.status === "SHIPPED" ? orderDetail.trackShipment : orderDetail.orderState}
                </LinkButton>
                <LinkButton
                  appearance="outline"
                  as={StoreLink}
                  data-account-action
                  href={orderHref(latest)}
                  severity="secondary"
                  size="sm"
                >
                  {orders.detail}
                </LinkButton>
              </div>
            </>
          ) : (
            <>
              <p
                className="text-(--sf-account-muted)"
                role={latest === undefined ? "alert" : undefined}
              >
                {latest === undefined ? overview.latestUnavailable : orders.empty}
              </p>
              <LinkButton
                as={StoreLink}
                className="mt-(--dimension-32)"
                data-account-action
                href={latest === undefined ? "/historie-objednavek" : "/"}
                severity="primary"
                size="sm"
              >
                {latest === undefined ? overview.showOrders : cs.favorites.browse}
              </LinkButton>
            </>
          )}
        </AccountPanel>
        <AccountPanel title={overview.accountTitle}>
          <dl className="grid gap-(--dimension-16)">
            <div>
              <dt className="text-(length:--dimension-16) text-(--sf-account-muted)">
                {profile.name}
              </dt>
              <dd className="break-words">{name}</dd>
            </div>
            <div>
              <dt className="text-(length:--dimension-16) text-(--sf-account-muted)">
                {profile.loginEmail}
              </dt>
              <dd className="break-words">{account.email}</dd>
            </div>
          </dl>
          <LinkButton
            appearance="outline"
            as={StoreLink}
            className="mt-(--dimension-32)"
            data-account-action
            href="/muj-ucet"
            severity="secondary"
            size="sm"
          >
            {overview.editAccount}
          </LinkButton>
        </AccountPanel>
      </div>
      <nav
        aria-label={overview.shortcutsLabel}
        className="mt-(--dimension-32) grid gap-(--dimension-24) md:grid-cols-2 xl:grid-cols-4"
      >
        {shortcuts.map((item) => (
          <AccountPanel key={item.href} title={item.title}>
            <p className="text-(--sf-account-muted)">{item.text}</p>
            <LinkButton
              as={StoreLink}
              className="mt-(--dimension-16) justify-start p-0 underline underline-offset-4 hover:no-underline"
              href={item.href}
              size="sm"
              unstyled
            >
              {item.action}
            </LinkButton>
          </AccountPanel>
        ))}
      </nav>
    </>
  );
};
