import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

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
  currency: locale === "sk" ? "EUR" : "CZK",
  formatLocale: locale === "sk" ? "sk-SK" : "cs-CZ",
  live: [],
  locale,
  marketCode: locale === "sk" ? "AKROS-SK" : "AKROS-CZ",
});
const renderIn = (locale: "cs" | "sk", latest?: CustomerOrder | null, displayName?: string) =>
  render(
    <MarketProvider market={market(locale)}>
      <AccountOverview account={account} displayName={displayName} latest={latest} />
    </MarketProvider>,
  );

afterEach(cleanup);

describe("account overview (Kai's layout on OntOS data)", () => {
  it("shows the latest OntOS order with its actions, the account and four shortcuts", () => {
    renderIn("cs", order);
    expect(screen.getByRole("heading", { name: "Poslední objednávka" })).toBeTruthy();
    expect(screen.getByText("OBJ-2026-0042")).toBeTruthy();
    expect(screen.getByText("Předáno dopravci")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sledovat zásilku" }).getAttribute("href")).toBe(
      "/cs/sledovani-zasilky?order=order-7",
    );
    expect(screen.getByRole("link", { name: "Detail objednávky" }).getAttribute("href")).toBe(
      "/cs/detail-objednavky?order=order-7",
    );
    expect(screen.getByRole("link", { name: "Upravit můj účet" }).getAttribute("href")).toBe(
      "/cs/muj-ucet",
    );
    expect(screen.getByText("jana@example.test")).toBeTruthy();
    const shortcuts = screen.getByRole("navigation", { name: "Rychlé odkazy účtu" });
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

  it("shows the current profile name and keeps the sign-in email", () => {
    renderIn("cs", order, "Jana Aktualizovaná");

    expect(screen.getByRole("heading", { name: /Jana Aktualizovaná/u })).toBeTruthy();
    expect(screen.getByText("Jana Aktualizovaná")).toBeTruthy();
    expect(screen.queryByText(account.name)).toBeNull();
    expect(screen.getByText(account.email)).toBeTruthy();
    expect(screen.getByText(order.number)).toBeTruthy();
  });

  it("speaks Slovak on /sk without Czech copy", () => {
    const { container } = renderIn("sk", order);
    expect(screen.getByRole("heading", { name: "Posledná objednávka" })).toBeTruthy();
    const text = (container.textContent ?? "").replace(account.name, "");
    expect(text).not.toMatch(/[ěřůĚŘŮ]/u);
  });

  it("says when there is no order yet, and when OntOS could not be read", () => {
    renderIn("cs", null);
    expect(screen.getByText("Zatím nemáte žádné objednávky.")).toBeTruthy();
    cleanup();
    renderIn("cs");
    expect(screen.getByRole("alert").textContent).toBe(
      "Poslední objednávku se teď nepodařilo načíst z OntOS.",
    );
  });
});
