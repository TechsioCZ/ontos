import assert from "node:assert/strict";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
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

describe("account orders from OntOS", () => {
  afterEach(cleanup);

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
    expect(within(cards[0]).getByRole("button", { name: "Objednat znovu 2026-002" })).toBeTruthy();
    expect(
      within(cards[0]).getByRole("link", { name: "Detail objednávky" }).getAttribute("href"),
    ).toBe("/cs/detail-objednavky?order=002");
    expect(within(cards[0]).getByText("Předáno dopravci")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Sledovat poslední zásilku" }).getAttribute("href"),
    ).toBe("/cs/sledovani-zasilky?order=002");

    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Číslo objednávky"), "001");
    expect(screen.getByText("Zobrazeno 1 z 2 objednávek")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Zrušit filtry" }));
    expect(screen.getByText("Zobrazeno 2 z 2 objednávek")).toBeTruthy();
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
      const reorder = () => within(table).getByRole("button", { name: "Objednat znovu 2026-002" });
      const user = userEvent.setup();
      await user.click(reorder());
      await waitFor(() =>
        expect(network.requests.filter((request) => request.method === "POST")).toHaveLength(1),
      );
      await user.type(screen.getByLabelText("Číslo objednávky"), "002");
      expect(screen.getByText("Zobrazeno 1 z 2 objednávek")).toBeTruthy();
      expect(reorder().textContent).toContain("Přidávám…");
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

  it("shows a saved order with its repeat action and receipt amounts", () => {
    render(
      <CartProvider storage={null}>
        <AccountOrderDetail order={orders[0]} />
      </CartProvider>,
    );
    expect(screen.getByRole("heading", { level: 1, name: "Objednávka 2026-002" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Objednat znovu 2026-002" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sledovat zásilku" }).getAttribute("href")).toBe(
      "/cs/sledovani-zasilky?order=002",
    );
    expect(screen.getAllByText("Šrouby – M 6 × 20").length).toBeGreaterThan(0);
    expect(screen.getByText("DPH").parentElement?.textContent).toBe("DPH42,00\u00A0Kč");
    expect(screen.getByText("Celkem s DPH").parentElement?.textContent).toBe(
      "Celkem s DPH242,00\u00A0Kč",
    );
    expect(screen.getAllByText("12,10 Kč").length).toBeGreaterThan(0);
    expect(screen.getAllByText("242,00 Kč").length).toBeGreaterThan(0);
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
    expect(within(documents).getByText("Faktura FV-12/2026")).toBeTruthy();
    expect(documents.textContent).toContain("uhrazeno 242,00\u00A0Kč");
    expect(documents.textContent).toContain("VS 2026002");
    // Only a document whose PDF the ERP delivered downloads, from the customer's own order.
    const downloads = within(documents).getAllByRole("link", { name: "Stáhnout PDF" });
    expect(downloads.map((link) => link.getAttribute("href"))).toEqual([
      `/api/ontos/orders/${reportedOrder.id}/documents/${encodeURIComponent("INVOICE~FV-12/2026")}`,
    ]);
    const shipments = document.querySelector<HTMLElement>("[data-order-shipments]");
    assert.ok(shipments);
    expect(within(shipments).getByText("Číslo zásilky 40512345678")).toBeTruthy();
    expect(within(shipments).getByText("PPL")).toBeTruthy();
    expect(
      within(shipments).getByRole("link", { name: "Sledovat u dopravce" }).getAttribute("href"),
    ).toBe("https://www.ppl.cz/vyhledat-zasilku?shipmentId=40512345678");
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

  it("shows the selected payment method and its recorded status", () => {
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
    expect(screen.getByText(/Platba kartou \(demo\)/u).textContent).toContain("Zaplaceno");
  });

  it("shows the saved cut dimensions and gross line price in both order layouts", () => {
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
    const lines = within(screen.getByRole("region", { name: "Objednané položky" }));
    expect(lines.getAllByText("3 × 2 000 mm")).toHaveLength(2);
    expect(lines.getAllByText("433,11 Kč")).toHaveLength(2);
    expect(lines.queryByText("64,12 Kč")).toBeNull();
  });
});
