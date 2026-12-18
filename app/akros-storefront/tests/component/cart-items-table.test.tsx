import { Schema } from "effect";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CartProvider } from "@/features/cart/cart-provider";
import { CartItemsTable } from "@/features/checkout/cart-items-table";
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
const storedQuantity = () => storedLine()?.quantity;

afterEach(cleanup);
beforeEach(() => {
  window.localStorage.clear();
  writeCart([line]);
});

describe("checkout cart quantity", () => {
  it("shows each cut as its exact piece request and removes only that row", async () => {
    const stored = JSON.parse(window.localStorage.getItem("akros-demo-cart-v3") ?? "null");
    const profile = { ...stored.lines[0], quantity: 2, unit: "m", variantId: "profile" };
    const twoPieces = { ...profile, cut: { cutLengthMm: 1000, pieceCount: 2 } };
    const onePiece = { ...profile, cut: { cutLengthMm: 2000, pieceCount: 1 } };
    window.localStorage.setItem(
      "akros-demo-cart-v3",
      JSON.stringify({ lines: [twoPieces, onePiece], version: 3 }),
    );
    const user = userEvent.setup();
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    expect(await screen.findByText(/2 × 1\s000 mm/u)).not.toBeNull();
    expect(screen.getByText(/1 × 2\s000 mm/u)).not.toBeNull();
    expect(screen.queryByRole("spinbutton")).toBeNull();
    await user.click(screen.getByRole("button", { name: /2 × 1\s000 mm/u }));
    await waitFor(() => expect(screen.queryByText(/2 × 1\s000 mm/u)).toBeNull());
    expect(JSON.parse(window.localStorage.getItem("akros-demo-cart-v3") ?? "null").lines).toEqual([
      onePiece,
    ]);
  });

  it("renders capitalised catalogue names in sentence case without modifying stored data", async () => {
    writeCart([{ ...line, name: "MATICE ŠESTIHRANNÉ DIN934/A2" }]);
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    expect(
      await screen.findByRole("link", { name: "Matice šestihranné DIN934/A2" }),
    ).not.toBeNull();
    expect(storedLine()?.name).toBe("MATICE ŠESTIHRANNÉ DIN934/A2");
  });

  it("shows the product and changing line total without additional SKU or unit-price rows", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    expect(await screen.findByRole("link", { name: "Vrut" })).not.toBeNull();
    expect(screen.queryByText("Kód produktu: A2")).toBeNull();
    expect(screen.queryByText(/1,00\sKč \/u ks/u)).toBeNull();
    expect(screen.getByText(/30\sKč/u)).not.toBeNull();
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: Vrut" }));
    await waitFor(() => expect(screen.getByText(/40\sKč/u)).not.toBeNull());
    expect(screen.queryByText(/1,00\sKč \/u ks/u)).toBeNull();
  });

  it("preserves grouped four-digit quantities while incrementing and decrementing", async () => {
    writeCart([{ ...line, quantity: 2000, stockCount: 10_000 }]);
    const user = userEvent.setup();
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    const input = await screen.findByRole("spinbutton");
    expect(input.getAttribute("aria-valuenow")).toBe("2000");
    expect(screen.getByDisplayValue(/^2\s000$/u)).toBe(input);
    await user.click(screen.getByRole("button", { name: "Zvýšit množství: Vrut" }));
    await waitFor(() => expect(storedQuantity()).toBe(2010));
    await user.click(screen.getByRole("button", { name: "Snížit množství: Vrut" }));
    await waitFor(() => expect(storedQuantity()).toBe(2000));
    expect(await screen.findByDisplayValue(/^2\s000$/u)).toBe(input);
  });

  it("lets a shopper type a multi-digit quantity without clamping the first digit", async () => {
    const user = userEvent.setup({ delay: 40 });
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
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
    const user = userEvent.setup({ delay: 40 });
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    const input = await screen.findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "15");
    await user.tab();
    await waitFor(() => expect(storedQuantity()).toBe(20));
    expect(screen.getByDisplayValue("20")).not.toBeNull();
    expect(screen.getByText("Upraveno na 20 ks. Prodává se po 10 ks.")).toBeTruthy();
    await user.clear(input);
    await user.tab();
    expect(storedQuantity()).toBeGreaterThanOrEqual(10);
    expect(screen.getByRole("spinbutton").getAttribute("aria-valuenow")).not.toBeNull();
  });

  it("commits on Enter and advances to Remove on the next Tab", async () => {
    const user = userEvent.setup({ delay: 40 });
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    const input = await screen.findByRole("spinbutton");
    await user.clear(input);
    await user.type(input, "15{Enter}");
    await waitFor(() => expect(storedQuantity()).toBe(20));
    expect(screen.getByDisplayValue("20")).toBe(input);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Odebrat/u }));
  });

  it.each([
    { canIncrease: false, maximum: 200, stock: 280 },
    { canIncrease: true, maximum: 400, stock: 400 },
  ])(
    "stops plus at the highest orderable quantity for stock of $stock pieces",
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
      render(
        <CartProvider>
          <CartItemsTable />
        </CartProvider>,
      );

      const input = await screen.findByRole("spinbutton");
      const plus = screen.getByRole<HTMLButtonElement>("button", { name: "Zvýšit množství: Vrut" });
      expect(input.getAttribute("aria-valuemax")).toBe(String(maximum));
      expect(screen.getByText("Po 200 ks")).toBeTruthy();
      expect(plus.disabled).toBe(!canIncrease);
      if (canIncrease) {
        await user.click(plus);
      }
      await waitFor(() => expect(storedQuantity()).toBe(maximum));
      expect(plus.disabled).toBe(true);
    },
  );

  it("corrects a typed quantity above the stock on leaving the field and says why", async () => {
    writeCart([{ ...line, minimumQuantity: 1, quantity: 1, quantityStep: 1, stockCount: 2 }]);
    const user = userEvent.setup({ delay: 40 });
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    const input = await screen.findByRole("spinbutton", { name: "Množství Vrut (ks)" });
    await user.clear(input);
    await user.type(input, "3");
    expect(storedQuantity()).toBe(1);
    await user.tab();
    await waitFor(() => expect(storedQuantity()).toBe(2));
    const note = screen.getByText("Upraveno na 2 ks. Skladem je 2 ks.");
    expect(note.getAttribute("aria-live")).toBe("polite");
    expect(input.getAttribute("aria-describedby")).toContain(note.id);
  });

  it("offers a one-tap fix with its reason for a line stored before its rule", async () => {
    writeCart([{ ...line, quantity: 2, quantityStep: 10 }]);
    const user = userEvent.setup();
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    expect(
      await screen.findByText(/2 ks nelze objednat\. Minimální odběr je 10 ks\./u),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Upravit na 10 ks" }));
    await waitFor(() => expect(storedQuantity()).toBe(10));
    expect(screen.queryByRole("button", { name: /Upravit na/u })).toBeNull();
  });

  it("steps a line stored before its rule onto the first valid quantity", async () => {
    writeCart([{ ...line, quantity: 2, quantityStep: 10 }]);
    const user = userEvent.setup();
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    await user.click(await screen.findByRole("button", { name: "Zvýšit množství: Vrut" }));
    await waitFor(() => expect(storedQuantity()).toBe(10));
  });
});

describe("checkout cart removal", () => {
  it("names each remove button by its variant, like the quantity controls", async () => {
    writeCart([
      { ...line, quantity: 10, variantId: "item-1", variantLabel: "M 5 × 40" },
      { ...line, quantity: 20, variantId: "item-2", variantLabel: "M 6 × 16" },
    ]);
    const user = userEvent.setup();
    render(
      <CartProvider>
        <CartItemsTable />
      </CartProvider>,
    );
    expect(await screen.findByRole("spinbutton", { name: "Množství M 5 × 40 (ks)" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Odebrat M 6 × 16" }));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Odebrat M 6 × 16" })).toBeNull(),
    );
    expect(screen.getByRole("button", { name: "Odebrat M 5 × 40" })).toBeTruthy();
    expect(
      readCart(window.localStorage.getItem(storageKey)).lines.map((item) => item.quantity),
    ).toEqual([10]);
  });
});
