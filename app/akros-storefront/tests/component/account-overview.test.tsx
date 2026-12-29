import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "@rstest/core";

import { toClientBrand } from "@/brand";
import { akros } from "@/brand/akros";
import { BrandProvider } from "@/brand/brand-context";
import { AccountOverview } from "@/features/account/account-overview";
import { MarketProvider } from "@/ontos/market-context";
import type { ClientMarket } from "@/ontos/market-context";
import type { CustomerOrder } from "@/ontos/order-model";

const account = {
  email: "jana@example.test",
  id: "portal-1",
  name: "Jana Testová",
  partyId: "party-1",
  tenantId: "tenant-1",
};
const order: CustomerOrder = {
  createdAt: "2026-10-28T10:00:00.000Z",
  customerAccountId: "portal-1",
  id: "order-7",
  lines: [
    {
      productId: "p",
      productName: "Vruty",
      quantity: 2,
      sku: "V-1",
      unitPriceMinor: 100,
      vatRate: 21,
    },
    {
      productId: "q",
      productName: "Matice",
      quantity: 1,
      sku: "M-1",
      unitPriceMinor: 100,
      vatRate: 21,
    },
  ],
  market: { currency: "EUR", marketCode: "AKROS-SK", marketId: "m-sk" },
  number: "OBJ-2026-0042",
  status: "SHIPPED",
  totalMinor: 25_950,
  totalVatMinor: 4504,
  updatedAt: "2026-10-28T10:00:00.000Z",
};
const market = (locale: "cs" | "sk"): ClientMarket => ({
  configured: true,
  countries: [locale === "sk" ? "SK" : "CZ"],
  currency: locale === "sk" ? "EUR" : "CZK",
  formatLocale: locale === "sk" ? "sk-SK" : "cs-CZ",
  live: [],
  locale,
  marketCode: locale === "sk" ? "AKROS-SK" : "AKROS-CZ",
});
const renderIn = (locale: "cs" | "sk", latest?: CustomerOrder | null, displayName?: string) =>
  render(
    <MarketProvider market={market(locale)}>
      <BrandProvider brand={toClientBrand(akros, locale)}>
        <AccountOverview account={account} displayName={displayName} latest={latest} />
      </BrandProvider>
    </MarketProvider>,
  );

const summary = () => document.querySelector("dl")?.textContent?.replaceAll(/\s/gu, " ");

afterEach(cleanup);

describe("account overview (Kai's layout on OntOS data)", () => {
  it("shows the latest OntOS order with its actions, the account and four shortcuts", () => {
    renderIn("cs", order);

    expect(
      [...document.querySelectorAll("a[data-account-action]")].map((link) =>
        link.getAttribute("href"),
      ),
    ).toEqual([
      "/cs/sledovani-zasilky?order=order-7",
      "/cs/detail-objednavky?order=order-7",
      "/cs/muj-ucet",
    ]);
    const shortcuts = screen.getByRole("navigation");
    expect(
      within(shortcuts)
        .getAllByRole("link")
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      "/cs/historie-objednavek",
      "/cs/oblibene",
      "/cs/muj-ucet",
      "/cs/muj-ucet/reklamace",
    ]);
  });

  it("DOP-14/15: labels the latest amount as goods only until freight is confirmed", () => {
    const shipping = { label: "Toptrans", method: "TOPTRANS", vatRate: 21 };
    const latest = {
      ...order,
      market: { currency: "CZK", marketCode: "AKROS-CZ", marketId: "m-cz" },
      status: "NEW" as const,
    };
    renderIn("cs", { ...latest, shipping: { ...shipping, fromMinor: 24_000, priceMinor: 0 } });
    expect(summary()).toContain("Zboží s DPH bez dopravy");
    expect(summary()).toContain("259,50 Kč");
    expect(summary()).toContain("TOPTRANS od 240 Kč");
    expect(summary()).not.toMatch(/Celková cena|zdarma/iu);
    cleanup();
    renderIn("cs", {
      ...latest,
      shipping: { ...shipping, priceMinor: 36_000 },
      totalMinor: 61_950,
    });
    expect(summary()).toContain("Celková cena");
    expect(summary()).toContain("619,50 Kč");
    expect(summary()).toContain("Z toho TOPTRANS: 360 Kč");
    expect(summary()).not.toMatch(/240 Kč|bez dopravy|dodatečně/u);
  });

  it("says when there is no order yet, and when OntOS could not be read", () => {
    renderIn("cs", null);
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();
    renderIn("cs");
    expect(screen.getByRole("alert")).toBeTruthy();
  });
});
