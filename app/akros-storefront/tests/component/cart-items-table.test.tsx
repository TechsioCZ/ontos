import { Schema } from "effect";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { CartProvider } from "@/features/cart/cart-provider";
import { CartItemsTable } from "@/features/checkout/cart-items-table";
import { MarketProvider } from "@/ontos/market-context";
import { testMarket } from "../support/market-fixture";
import { renderStorefront as render } from "../support/storefront";

const storageKey = "akros-demo-cart-v3";
const line = {
  imageAlt: "Vrut",
  imageSrc: "/screw.jpg",
  minimumQuantity: 10,
  name: "Vrut",
  // Untaxed (0 %), so the gross shown equals the net and the amounts stay round.
  priceExcludingVatMinor: 100,
  priceMinor: 100,
  productId: "screw",
  quantity: 30,
  sku: "A2",
  slug: "screw",
  stockCount: 100,
  unit: "ks",
  vatRate: 0,
};
const writeCart = (
  lines: readonly (typeof line & {
    quantityPriceFrom?: number;
    quantityStep?: number;
    variantId?: string;
    variantLabel?: string;
  })[],
) => {
  window.localStorage.setItem(storageKey, JSON.stringify({ lines, version: 3 }));
};
const readCart = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      lines: Schema.Array(Schema.Struct({ name: Schema.String, quantity: Schema.Number })),
    }),
  ),
);
const storedLine = () => readCart(window.localStorage.getItem(storageKey)).lines[0];
const quantityButton = (direction: "increment" | "decrement") =>
  screen.getByRole<HTMLButtonElement>("button", {
    name: direction === "increment" ? /^Zvýšit množství:/u : /^Snížit množství:/u,
  });
const renderTable = () =>
  render(
    <CartProvider>
      <CartItemsTable />
    </CartProvider>,
  );
const storedQuantity = () => storedLine()?.quantity;

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  writeCart([line]);
});

describe("checkout cart quantity", () => {
  it.each([true, false])(
    "orders the AKROS line amounts by tax channel (%s) using whole-line VAT",
    async (business) => {
      writeCart([
        {
          ...line,
          minimumQuantity: 1,
          priceExcludingVatMinor: 20,
          priceMinor: 24,
          quantity: 250,
          stockCount: 400,
          vatRate: 21,
        },
      ]);
      render(
        <MarketProvider market={{ ...testMarket, brand: "akros", business }}>
          <CartProvider>
            <CartItemsTable />
          </CartProvider>
        </MarketProvider>,
      );
      await screen.findByRole("spinbutton");
      const price = screen.getByRole("table").textContent?.replaceAll(/\s+/gu, " ");
      expect(price).toMatch(
        business ? /50,00 Kč bez DPH.*60,50 Kč s DPH/u : /60,50 Kč s DPH.*50,00 Kč bez DPH/u,
      );
    },
  );
  it("keeps 401 pieces, reports the B2C shortage as aggregate stock and clears it at AKROS stock", async () => {
    writeCart([{ ...line, minimumQuantity: 1, quantity: 401, stockCount: 400 }]);
    const user = userEvent.setup();
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <CartProvider>
          <CartItemsTable />
        </CartProvider>
      </MarketProvider>,
    );
    const input = await screen.findByRole<HTMLInputElement>("spinbutton");
    expect(input.value).toBe("401");
    expect(screen.getByText("Částečně skladem, zbytek na objednání")).toBeTruthy();
    expect(screen.queryByText(/400 ks skladem/iu)).toBeNull();
    expect(screen.queryByText(/1 ks na objednání/iu)).toBeNull();
    await user.click(quantityButton("decrement"));
    await waitFor(() => expect(storedQuantity()).toBe(400));
    expect(screen.queryByText(/na objednání/iu)).toBeNull();
    expect(screen.queryByText(/cena se může změnit/iu)).toBeNull();
  });

  it("names the exact B2B backorder split when the approved customer buys over stock", async () => {
    writeCart([{ ...line, minimumQuantity: 1, quantity: 401, stockCount: 400 }]);
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros", business: true }}>
        <CartProvider>
          <CartItemsTable />
        </CartProvider>
      </MarketProvider>,
    );
    await screen.findByRole("spinbutton");
    expect(screen.getByText(/400 ks skladem.*1 ks na objednání/iu)).toBeTruthy();
    expect(screen.getByText(/cena se může změnit do odeslání objednávky/iu)).toBeTruthy();
  });
  it("shows each cut as its exact piece request and removes only that row", async () => {
    const profile = { ...line, quantity: 2, unit: "m", variantId: "profile" };
    const twoPieces = { ...profile, cut: { cutLengthMm: 1000, pieceCount: 2 } };
    const onePiece = { ...profile, cut: { cutLengthMm: 2000, pieceCount: 1 } };
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [twoPieces, onePiece], version: 3 }),
    );
    const user = userEvent.setup();
    renderTable();
    const removeTwo = await screen.findByRole("button", { name: /Odebrat Vrut, 2 × 1\s?000 mm/u });
    expect(screen.queryByRole("spinbutton")).toBeNull();
    await user.click(removeTwo);
    expect(screen.getByRole("button", { name: /Odebrat Vrut, 1 × 2\s?000 mm/u })).toBeTruthy();
    expect(removeTwo.isConnected).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(storageKey) ?? "null").lines).toMatchObject([
      { cut: onePiece.cut, quantity: onePiece.quantity, variantId: onePiece.variantId },
    ]);
  });

  it("marks a confirmed quantity break only on the eligible row", async () => {
    writeCart([
      { ...line, quantity: 1000, quantityPriceFrom: 1000, stockCount: 1000 },
      { ...line, name: "Matice", productId: "nut", slug: "nut" },
    ]);
    renderTable();
    const eligible = await screen.findByRole("row", { name: /Vrut/u });
    const tier = within(eligible).getByText(/Množstevní cena od 1\s?000 ks/u);
    expect(tier.getAttribute("aria-busy")).toBe("false");
    expect(
      within(screen.getByRole("row", { name: /Matice/u })).queryByText(/Množstevní cena/u),
    ).toBeNull();
  });

  it("preserves grouped four-digit quantities while incrementing and decrementing", async () => {
    writeCart([
      { ...line, name: "MATICE ŠESTIHRANNÉ DIN934/A2", quantity: 2000, stockCount: 10_000 },
    ]);
    const user = userEvent.setup();
    renderTable();
    const input = await screen.findByRole("spinbutton");
    expect(input.getAttribute("aria-valuenow")).toBe("2000");
    expect(screen.getByDisplayValue(/^2\s000$/u)).toBe(input);
    await user.click(quantityButton("increment"));
    await waitFor(() =>
      expect(storedLine()).toMatchObject({ name: "MATICE ŠESTIHRANNÉ DIN934/A2", quantity: 2010 }),
    );
    await user.click(quantityButton("decrement"));
    await waitFor(() => expect(storedQuantity()).toBe(2000));
    expect(await screen.findByDisplayValue(/^2\s000$/u)).toBe(input);
  });

  it("lets a shopper type a multi-digit quantity without clamping the first digit", async () => {
    const user = userEvent.setup();
    renderTable();
    const input = await screen.findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "2");
    expect(storedQuantity()).toBe(30);
    await user.type(input, "0");
    await user.tab();
    await waitFor(() => expect(storedQuantity()).toBe(20));
    expect(screen.getByDisplayValue("20")).not.toBeNull();
  });

  it("normalizes an unfinished quantity on blur without deleting the line", async () => {
    const user = userEvent.setup();
    renderTable();
    const input = await screen.findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "15");
    await user.tab();
    await waitFor(() => expect(storedQuantity()).toBe(20));
    expect(screen.getByDisplayValue("20")).not.toBeNull();
    expect(screen.getByText(/15 ks.*20 ks/u).closest('[role="status"]')).toBeTruthy();
    await user.clear(input);
    expect(screen.queryByText(/15 ks.*20 ks/u)).toBeNull();
    await user.tab();
    expect(storedQuantity()).toBeGreaterThanOrEqual(10);
    expect(screen.getByRole("spinbutton").getAttribute("aria-valuenow")).not.toBeNull();
  });

  it.each([1, 10])(
    "does not commit a prefix or round fractional pieces at step %s",
    async (minimumQuantity) => {
      writeCart([{ ...line, minimumQuantity }]);
      const user = userEvent.setup();
      renderTable();
      const input = await screen.findByRole("spinbutton");
      await user.clear(input);
      await user.type(input, "1,5");
      await user.tab();
      await waitFor(() => expect(screen.getByDisplayValue("30")).toBe(input));
      expect(storedQuantity()).toBe(30);
    },
  );

  it("commits on Enter and advances to Remove on the next Tab", async () => {
    const user = userEvent.setup();
    renderTable();
    const input = await screen.findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "15{Enter}");
    await waitFor(() => expect(storedQuantity()).toBe(20));
    expect(screen.getByDisplayValue("20")).toBe(input);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Odebrat Vrut" }));
  });

  it.each([
    { canIncrease: false, maximum: 200, stock: 280 },
    { canIncrease: true, maximum: 400, stock: 400 },
  ])(
    "explains the orderable limit for stock of $stock pieces",
    async ({ canIncrease, maximum, stock }) => {
      writeCart([
        {
          ...line,
          minimumQuantity: 200,
          quantity: 200,
          quantityStep: 200,
          stockCount: stock,
        },
      ]);
      const user = userEvent.setup();
      renderTable();

      const input = await screen.findByRole("spinbutton");
      const plus = quantityButton("increment");
      expect(input.getAttribute("aria-valuemax")).toBe(String(maximum));
      expect(plus.disabled).toBe(!canIncrease);
      if (canIncrease) {
        await user.click(plus);
      }
      await waitFor(() => expect(storedQuantity()).toBe(maximum));
      expect(plus.disabled).toBe(true);
    },
  );

  it("announces the stock when the shopper types more than it, and keeps saying so after the clamp", async () => {
    writeCart([{ ...line, minimumQuantity: 1, quantity: 1, stockCount: 2 }]);
    const user = userEvent.setup();
    renderTable();
    const input = await screen.findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "3");
    const notice = document.querySelector(`[id="${input.getAttribute("aria-describedby")}"]`);
    expect(notice?.closest('[role="status"]')).toBeTruthy();
    expect(storedQuantity()).toBe(1);
    await user.tab();
    await waitFor(() => expect(storedQuantity()).toBe(2));
    expect(
      document
        .querySelector(`[id="${input.getAttribute("aria-describedby")}"]`)
        ?.closest('[role="status"]'),
    ).toBeTruthy();
  });
});

describe("checkout cart removal", () => {
  it.each(["Tab", "Enter"])(
    "removes only the zeroed variant on %s, not while typing",
    async (key) => {
      writeCart([
        { ...line, quantity: 10, variantId: "item-1", variantLabel: "M 5 × 40" },
        { ...line, quantity: 20, variantId: "item-2", variantLabel: "M 6 × 16" },
      ]);
      const user = userEvent.setup();
      renderTable();
      const input = await screen.findByDisplayValue("20");
      await user.clear(input);
      await user.type(input, "0");
      expect(screen.getAllByRole("spinbutton")).toHaveLength(2);
      await user.keyboard(`{${key}}`);
      await waitFor(() => expect(screen.getAllByRole("spinbutton")).toHaveLength(1));
      expect(storedQuantity()).toBe(10);
      expect(screen.getByDisplayValue("10")).not.toBeNull();
    },
  );

  it("removes only the selected variant", async () => {
    writeCart([
      { ...line, quantity: 10, variantId: "item-1", variantLabel: "M 5 × 40" },
      { ...line, quantity: 20, variantId: "item-2", variantLabel: "M 6 × 16" },
    ]);
    const user = userEvent.setup();
    renderTable();
    await screen.findByDisplayValue("10");
    await user.click(screen.getByRole("button", { name: "Odebrat M 6 × 16" }));
    await waitFor(() => expect(screen.getAllByRole("spinbutton")).toHaveLength(1));

    expect(
      readCart(window.localStorage.getItem(storageKey)).lines.map((item) => item.quantity),
    ).toEqual([10]);
  });
});
