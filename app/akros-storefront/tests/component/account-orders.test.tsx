import { orderLineGrossesMinor } from "@app/merchandise/domain/order-totals";
import assert from "node:assert/strict";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "@rstest/core";
import { toClientBrand } from "@/brand";
import { BrandProvider } from "@/brand/brand-context";
import { sroubshop } from "@/brand/sroubshop";
import { AccountOrderDetail } from "@/features/account/account-order-detail";
import { AccountOrders } from "@/features/account/account-orders";
import { CartProvider } from "@/features/cart/cart-provider";
import type { CustomerOrder } from "@/ontos/order-model";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";

const order = (id: string, createdAt: string, status: CustomerOrder["status"]): CustomerOrder => ({
  createdAt,
  customerAccountId: "acc",
  id,
  lines: [
    {
      productId: "p",
      productName: "Šrouby",
      quantity: 20,
      sku: "SKU-a",
      unitPriceMinor: 1210,
      variantId: "a",
      variantName: "M 6 × 20",
      vatRate: 21,
    },
  ],
  number: `2026-${id}`,
  // Stored gross first (before 2026-12-17): its unit price includes VAT and its totals are shown as stored.
  pricesIncludeVat: true,
  status,
  totalMinor: 24_200,
  totalVatMinor: 4200,
  updatedAt: createdAt,
});
const orders = [
  order("002", "2026-10-12T10:00:00Z", "SHIPPED"),
  order("001", "2026-09-03T10:00:00Z", "DELIVERED"),
];

const detail = (saved: CustomerOrder) => (
  <CartProvider storage={null}>
    <AccountOrderDetail order={saved} />
  </CartProvider>
);

const history = (saved: CustomerOrder) => (
  <CartProvider storage={null}>
    <AccountOrders orders={[saved]} total={1} />
  </CartProvider>
);

describe("account orders from OntOS", () => {
  afterEach(cleanup);

  const toptransOrder: CustomerOrder = {
    ...orders[0],
    lines: [{ ...orders[0].lines[0], quantity: 500 }],
    payment: { label: "COD", method: "CASH_ON_DELIVERY", priceMinor: 0, status: "UNPAID" },
    shipping: {
      fromMinor: 24_000,
      label: "Toptrans",
      method: "TOPTRANS",
      priceMinor: 0,
      vatRate: 21,
    },
    status: "NEW",
    totalMinor: 605_000,
    totalVatMinor: 105_000,
  };
  const pricedOrder: CustomerOrder = {
    ...toptransOrder,
    shipping: { label: "Toptrans", method: "TOPTRANS", priceMinor: 36_000, vatRate: 21 },
    totalMinor: 641_000,
    totalVatMinor: 111_248,
  };

  it("DOP-14/15: displays the booked goods and then replaces the minimum with one charge on detail", () => {
    const view = render(detail(toptransOrder));
    const summary = () => view.container.querySelector("dl")?.textContent?.replaceAll(/\s/gu, " ");
    const lines = () =>
      view.container.querySelector('[aria-labelledby="account-order-lines"]')?.textContent;
    const goods = lines();
    expect(goods).toMatch(/6\s050,00\sKč/u);
    expect(summary()).toContain("od 240 Kč");
    expect(summary()).toContain("Zboží s DPH bez dopravy6 050,00 Kč");
    expect(summary()).toContain("DPH za zboží1 050,00 Kč");
    expect(summary()).not.toMatch(/Celkem s DPH|zdarma|Dobírka[^·]*·|6 290/iu);
    expect(screen.getByText(/Přesnou cenu dopravy vám potvrdíme dodatečně/u)).toBeTruthy();
    view.rerender(detail(pricedOrder));
    expect(summary()?.match(/360 Kč/gu)).toHaveLength(1);
    expect(summary()).toContain("Celkem s DPH6 410,00 Kč");
    expect(summary()).toContain("DPH1 112,48 Kč");
    expect(document.body.textContent).not.toMatch(/240 Kč|bez dopravy|dodatečně/u);
    expect(lines()).toBe(goods);
  });

  it("DOP-14/15: shows the same saved amounts on desktop and mobile history", () => {
    const view = render(history(toptransOrder));
    const summaries = () =>
      ["[data-account-table] tbody", "[data-account-order-cards]"].map((selector) =>
        view.container.querySelector(selector)?.textContent?.replaceAll(/\s/gu, " "),
      );
    expect(view.container.querySelector("thead")?.textContent).not.toContain("Cena celkem");
    for (const summary of summaries()) {
      expect(summary).toContain("Zboží s DPH bez dopravy6 050,00 Kč");
      expect(summary).toContain("TOPTRANS od 240 Kč");
      expect(summary).toContain("potvrdíme dodatečně");
      expect(summary).not.toMatch(/zdarma|6 290/iu);
    }
    view.rerender(history(pricedOrder));
    for (const summary of summaries()) {
      expect(summary).toContain("6 410,00 Kč");
      expect(summary?.match(/360 Kč/gu)).toHaveLength(1);
      expect(summary).not.toMatch(/240 Kč|bez dopravy|dodatečně/u);
    }
  });

  it("does not add the AKROS freight breakdown to another brand's TOPTRANS history", () => {
    const view = render(
      <BrandProvider brand={toClientBrand(sroubshop, "cs")}>{history(pricedOrder)}</BrandProvider>,
    );
    const cards = view.container.querySelector("[data-account-order-cards]");
    expect(cards?.textContent).toMatch(/Cena celkem6\s410,00\sKč/u);
    expect(cards?.textContent).not.toMatch(/TOPTRANS|360 Kč|dodatečně/u);
  });

  it("offers repeat, detail and filters built from the real order history", async () => {
    render(
      <CartProvider storage={null}>
        <AccountOrders orders={orders} total={2} />
      </CartProvider>,
    );
    const cardList = document.querySelector<HTMLElement>("[data-account-order-cards]");
    assert.ok(cardList);
    const cards = within(cardList).getAllByRole("listitem");
    expect(cards).toHaveLength(2);
    expect(within(cards[0]).getByRole("button").getAttribute("type")).toBe("button");
    expect(cards[0].querySelector("a[data-account-action]")?.getAttribute("href")).toBe(
      "/cs/detail-objednavky?order=002",
    );
    expect(
      document
        .querySelector('a[data-account-action][href*="sledovani-zasilky"]')
        ?.getAttribute("href"),
    ).toBe("/cs/sledovani-zasilky?order=002");

    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox"), "001");
    expect(within(cardList).getAllByRole("listitem")).toHaveLength(1);
    expect(cardList.querySelector("a")?.getAttribute("href")).toBe(
      "/cs/detail-objednavky?order=001",
    );
    const clear = document.querySelector("output + button");
    assert.ok(clear);
    await user.click(clear);
    expect(within(cardList).getAllByRole("listitem")).toHaveLength(2);
  });

  it("sorts the desktop table by a column and returns to the newest orders first", async () => {
    const larger = { ...orders[1], totalMinor: 50_000 };
    render(
      <CartProvider storage={null}>
        <AccountOrders orders={[orders[0], larger]} total={2} />
      </CartProvider>,
    );
    const table = document.querySelector<HTMLElement>("[data-account-table]");
    assert.ok(table);
    const numbers = () =>
      [...table.querySelectorAll("tbody tr")].map((row) => row.querySelector("a")?.textContent);
    const press = async (name: string) => {
      const header = within(table).getByRole("columnheader", { name });
      await userEvent.click(within(header).getByRole("button"));
      return [header.getAttribute("aria-sort"), ...numbers()];
    };
    expect(within(table).getAllByRole("columnheader")).toHaveLength(6);
    expect(numbers()).toEqual(["2026-002", "2026-001"]);
    // Text starts ascending, an amount with the largest.
    expect(await press("Objednávka")).toEqual(["ascending", "2026-001", "2026-002"]);
    expect(await press("Cena celkem")).toEqual(["descending", "2026-001", "2026-002"]);
    expect(await press("Cena celkem")).toEqual(["ascending", "2026-002", "2026-001"]);
    expect(await press("Cena celkem")).toEqual(["none", "2026-002", "2026-001"]);
    expect(
      within(within(table).getByRole("columnheader", { name: "Akce" })).queryByRole("button"),
    ).toBeNull();
  });

  it("keeps repeat order pending when a filter leaves the row visible", async () => {
    const response = Promise.withResolvers<Response>();
    const network = await serveHttp((request) =>
      new URL(request.url).pathname === "/api/ontos/account/reorder"
        ? response.promise
        : new Response(null, { status: 404 }),
    );
    const originalUrl = window.location.href;
    browserAt(network.origin);
    try {
      render(
        <CartProvider storage={null}>
          <AccountOrders orders={orders} total={2} />
        </CartProvider>,
      );
      const table = document.querySelector<HTMLElement>("[data-account-table]");
      assert.ok(table);
      const reorder = () => {
        const row = table.querySelector('a[href="/cs/detail-objednavky?order=002"]')?.closest("tr");
        assert.ok(row);
        return within(row).getByRole("button");
      };
      const user = userEvent.setup();
      await user.click(reorder());
      await waitFor(() =>
        expect(network.requests.filter((request) => request.method === "POST")).toHaveLength(1),
      );
      await user.type(screen.getByRole("searchbox"), "002");
      await user.click(reorder());
      expect(network.requests.filter((request) => request.method === "POST")).toHaveLength(1);
    } finally {
      response.resolve(Response.json({}, { status: 503 }));
      try {
        await network.idle();
      } finally {
        await network.close();
        browserAt(originalUrl);
      }
    }
  });

  it("shows a saved order with its repeat action and tracking link", () => {
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={orders[0]} />
      </CartProvider>,
    );
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
    expect(document.querySelector("dl")?.querySelectorAll("dd")).toHaveLength(4);
    expect(document.querySelectorAll('[aria-labelledby="account-order-lines"] li dd')).toHaveLength(
      3,
    );
    expect(screen.getByRole("button").getAttribute("type")).toBe("button");
    expect(
      document
        .querySelector('a[data-account-action][href*="sledovani-zasilky"]')
        ?.getAttribute("href"),
    ).toBe("/cs/sledovani-zasilky?order=002");
  });

  it("lists the ERP's documents and parcels with the carrier's tracking link", () => {
    const reportedOrder: CustomerOrder = {
      ...orders[0],
      erpState: {
        documents: [
          {
            file: { byteSize: 48_211, filename: "FV-12-2026.pdf" },
            issuedAt: "2026-10-13T08:00:00Z",
            kind: "INVOICE",
            number: "FV-12/2026",
            paidMinor: 24_200,
            totalMinor: 24_200,
            variableSymbol: "2026002",
          },
          {
            file: { byteSize: 1234, filename: "FV-13-2026.pdf" },
            kind: "INVOICE",
            number: "FV-13/2026",
          },
          { kind: "DELIVERY_NOTE", number: "DL-7/2026" },
        ],
        observedAt: "2026-10-13T08:05:00Z",
        shipments: [
          {
            carrier: "PPL",
            trackingNumber: "40512345678",
            trackingUrl: "https://www.ppl.cz/vyhledat-zasilku?shipmentId=40512345678",
          },
        ],
      },
    };
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={reportedOrder} />
      </CartProvider>,
    );
    const documents = document.querySelector<HTMLElement>("[data-order-documents]");
    assert.ok(documents);
    expect(within(documents).getAllByRole("listitem")).toHaveLength(3);
    expect(within(documents).getByText(/FV-12\/2026/u)).toBeTruthy();
    expect(within(documents).getByText(/FV-13\/2026/u)).toBeTruthy();
    // Only a document whose PDF the ERP delivered downloads, from the customer's own order.
    const downloads = within(documents).getAllByRole("link", { name: "Stáhnout PDF" });
    const viewers = within(documents).getAllByRole("link", { name: "Otevřít PDF / Tisk" });
    expect(viewers.map((link) => link.getAttribute("href"))).toEqual(
      downloads.map((link) => `${link.getAttribute("href")}?view=inline`),
    );
    for (const viewer of viewers) {
      expect(viewer.hasAttribute("download")).toBe(false);
      expect(viewer.getAttribute("target")).toBe("_blank");
    }
    expect(downloads.map((link) => link.getAttribute("href"))).toEqual([
      `/api/ontos/orders/${reportedOrder.id}/documents/${encodeURIComponent("INVOICE~FV-12/2026")}`,
      `/api/ontos/orders/${reportedOrder.id}/documents/${encodeURIComponent("INVOICE~FV-13/2026")}`,
    ]);
    expect(downloads.map((link) => link.getAttribute("download"))).toEqual([
      "FV-12-2026.pdf",
      "FV-13-2026.pdf",
    ]);
    const shipments = document.querySelector<HTMLElement>("[data-order-shipments]");
    assert.ok(shipments);
    expect(within(shipments).getByRole("link").getAttribute("href")).toBe(
      "https://www.ppl.cz/vyhledat-zasilku?shipmentId=40512345678",
    );
  });

  it("shows no ERP panels before the ERP reports anything", () => {
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={orders[0]} />
      </CartProvider>,
    );
    expect(document.querySelector("[data-order-documents]")).toBeNull();
    expect(document.querySelector("[data-order-shipments]")).toBeNull();
  });
  it.each([
    ["BANK_TRANSFER_ADVANCE", "UNPAID", "Bankovní převod"],
    ["CASH_ON_DELIVERY", "PENDING", "Dobírka (platba při převzetí)"],
    ["BANK_TRANSFER_ADVANCE", "PAID", "Bankovní převod · Zaplaceno"],
    ["CASH_ON_DELIVERY", "PAID", "Dobírka (platba při převzetí) · Zaplaceno"],
    ["ONLINE_GATEWAY", "FAILED", "Platba kartou · Platba selhala"],
  ] as const)(
    "shows %s payment for %s independently of delivery and invoices",
    (method, status, expected) => {
      const delivered: CustomerOrder = {
        ...orders[1],
        erpState: {
          documents: [{ kind: "INVOICE", number: "FV1", paidMinor: 24_200, totalMinor: 24_200 }],
          observedAt: "2026-10-13T08:05:00Z",
          shipments: [{ packageState: "DELIVERED", shippedAt: "2026-09-04T08:00:00Z" }],
        },
        payment: { label: method, method, priceMinor: status === "PENDING" ? 100 : 0, status },
      };
      render(
        <CartProvider storage={null}>
          <AccountOrderDetail order={delivered} />
        </CartProvider>,
      );
      expect(screen.getByText(expected, { selector: "dd" })).toBeTruthy();
    },
  );

  it("keeps the charged COD fee visible before payment confirmation", () => {
    const cod: CustomerOrder = {
      ...orders[0],
      payment: { label: "COD", method: "CASH_ON_DELIVERY", priceMinor: 4000, status: "UNPAID" },
      totalMinor: 28_200,
    };
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={cod} />
      </CartProvider>,
    );
    const row = screen.getByText(/Dobírka/u, { selector: "dd" });
    expect(row.textContent).toMatch(/40(?:,00)?\s*Kč/u);
    expect(row.textContent).not.toMatch(/Zaplaceno|Neuhrazeno/u);
  });

  it("keeps the branch of the placed pickup on the shopper's order", () => {
    const pickup: CustomerOrder = {
      ...orders[0],
      shipping: {
        label: "Osobní odběr – Údlice",
        method: "OSOBNI_ODBER",
        pickupBranch: "006",
        priceMinor: 0,
        vatRate: 21,
      },
    };
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={pickup} />
      </CartProvider>,
    );
    expect(screen.getByText(/Údlice/u, { selector: "dt" })).toBeTruthy();
  });

  it("adds a payment row to the order summary", () => {
    const paidOrder: CustomerOrder = {
      ...orders[0],
      payment: {
        label: "Platba kartou (demo)",
        method: "ONLINE_GATEWAY",
        priceMinor: 0,
        status: "PAID",
      },
    };
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={paidOrder} />
      </CartProvider>,
    );
    expect(document.querySelector("dl")?.querySelectorAll("dd")).toHaveLength(5);
  });

  it("keeps cut lines out of ordinary repeat and omits the unit-price row on mobile", () => {
    const savedOrder: CustomerOrder = {
      ...orders[0],
      lines: [
        {
          ...orders[0].lines[0],
          cut: {
            bars: 1,
            cutCount: 2,
            cutLengthMm: 2000,
            cuttingGrossMinor: 4840,
            cuttingVatMinor: 840,
            kerfMm: 0,
            materialNetMinor: 31_794,
            pieceCount: 3,
            productionLengthMm: 6000,
          },
          quantity: 6,
          unitPriceMinor: 6412,
        },
      ],
      pricesIncludeVat: true,
      totalMinor: 43_311,
      totalVatMinor: 7517,
    };
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={savedOrder} repeatable={false} />
      </CartProvider>,
    );
    const lines = document.querySelector('[aria-labelledby="account-order-lines"]');
    assert.ok(lines);
    expect(lines.querySelectorAll("tbody tr td")).toHaveLength(4);
    expect(lines.querySelectorAll("li dd")).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
    expect(orderLineGrossesMinor(savedOrder)).toEqual([43_311]);
  });
});
