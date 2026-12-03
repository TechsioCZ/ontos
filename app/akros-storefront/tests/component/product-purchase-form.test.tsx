import { settleBrowser } from "../support/browser";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { ProductVariantsProvider } from "@/features/cart/product-variants-context";
import { getVariantRangeFilters } from "@/lib/product-variant-filters";
import { compareVariants, toFilterBounds, VARIANT_PAGE_SIZE } from "@/lib/product-variant-table";
import type { CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";

import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render } from "../support/storefront";

const variants: CatalogProductVariant[] = [
  {
    id: "item-1",
    orderQuantityMode: "MINIMUM_MULTIPLE",
    sourceId: "1",
    sku: "10093300020005",
    label: "M 2 × 5",
    minimumQuantity: 10,
    priceMinor: 84,
    stockCount: 24_000,
    unit: "ks",
    priceTiers: [],
    parameters: [],
    isAction: false,
    isRecommended: false,
    isSale: false,
    isNew: false,
  },
  {
    id: "item-2",
    sourceId: "2",
    sku: "10093300040016",
    label: "M 4 × 16",
    minimumQuantity: 10,
    priceMinor: 194,
    stockCount: 8_500,
    unit: "ks",
    priceTiers: [],
    parameters: [],
    isAction: false,
    isRecommended: false,
    isSale: false,
    isNew: false,
  },
];

const product: CatalogProduct = {
  id: "product-hex-bolt",
  slug: "hex-bolt",
  categoryId: "bolts",
  name: "ŠROUBY S ŠESTIHRANNOU HLAVOU DIN 933/A2",
  sku: "10093300",
  description: "",
  priceMinor: 84,
  currency: "CZK",
  unit: "ks",
  minimumQuantity: 1,
  stockCount: 32_500,
  imageSrc: "/bolt.png",
  imageAlt: "Bolt",
  featuredPosition: null,
  variantSummary: { count: 2, minGrossPriceMinor: 84, stockOnHand: 32_500, units: ["ks"] },
  isAction: false,
  isRecommended: false,
  isSale: false,
  isNew: false,
  detail: { descriptionParagraphs: [], parameters: [], priceTiers: [], variants },
};

function CartLines() {
  const { cart, purchaseError } = useCart();
  return (
    <>
      <output aria-label="Řádky košíku">{JSON.stringify(cart.lines)}</output>
      <output aria-label="Chyba nákupu">{purchaseError}</output>
    </>
  );
}

afterEach(cleanup);

describe("ProductPurchaseForm", () => {
  it("uses the supplied cutting limits and keeps the ruler and length editor in sync", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variant={{ ...variants[0], unit: "m" }}
          cuttingSettings={{ productionLengthMm: 6000, minimumLengthMm: 1000, stepMm: 1000 }}
        />
      </CartProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Dělení profilů" });
    await user.click(trigger);
    const dialog = within(screen.getByRole("dialog", { name: /Dělení profilů/ }));
    const [slider, desktopSlider] = dialog.getAllByRole("slider");
    const length = dialog.getByRole<HTMLInputElement>("spinbutton", { name: "Délka (mm)" });
    expect(slider.getAttribute("aria-valuemax")).toBe("6000");
    slider.focus();
    await user.keyboard("{ArrowRight}");
    expect(length.value.replace(/\s/gu, "")).toBe("2000");
    await user.clear(length);
    await user.type(length, "3500");
    expect(slider.getAttribute("aria-valuenow")).toBe("2000");
    expect(length.getAttribute("aria-invalid")).toBe("true");
    await user.clear(length);
    await user.type(length, "4000");
    expect(slider.getAttribute("aria-valuenow")).toBe("4000");
    expect(desktopSlider.getAttribute("aria-valuenow")).toBe("4000");
    const pieces = dialog.getByRole<HTMLInputElement>("spinbutton", { name: "Počet dílů (ks)" });
    await user.clear(pieces);
    await user.type(pieces, "0");
    expect(pieces.getAttribute("aria-invalid")).toBe("true");
    await user.clear(pieces);
    await user.type(pieces, "2");
    expect(pieces.getAttribute("aria-invalid")).not.toBe("true");
    expect(
      dialog.getByRole<HTMLButtonElement>("button", { name: "Vložit do košíku" }).disabled,
    ).toBe(true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("only offers cutting for a metre variant with explicit settings", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variant={{ ...variants[0], unit: "m" }} />
        <ProductPurchaseForm
          product={product}
          variant={variants[0]}
          cuttingSettings={{ productionLengthMm: 6000, minimumLengthMm: 1000, stepMm: 1000 }}
        />
      </CartProvider>,
    );
    expect(screen.queryByRole("button", { name: "Dělení profilů" })).toBeNull();
  });

  it("locks the cutting action until the current configuration has an owner offer and adds that exact cut", async () => {
    const url = window.location.href;
    const user = userEvent.setup();
    const network = await serveHttp(async (request) => {
      const { cart } = await request.json();
      const line = cart.lines[0];
      if (line.cut.cutLengthMm === 2000 && line.cut.pieceCount === 4) {
        return Response.json({
          canCheckout: false,
          issues: ["K dispozici je jen 6 m."],
          lineIssues: [{ code: "INSUFFICIENT_STOCK" }],
        });
      }
      const cutCount = line.quantity === 6 ? line.cut.pieceCount - 1 : line.cut.pieceCount;
      const billableCutCount = Math.max(0, cutCount - 1);
      const cutQuote = {
        ...line.cut,
        bars: 1,
        billableCutCount,
        cutCount,
        productionLengthMm: 6000,
        kerfMm: 0,
        cuttingGrossMinor: billableCutCount * 3630,
        cuttingVatMinor: billableCutCount * 630,
      };
      return Response.json({
        canCheckout: true,
        cart: { ...cart, lines: [{ ...line, cutQuote }] },
        issues: [],
        totals: {
          netMinor: line.quantity * 10_000 + cutQuote.cuttingGrossMinor - cutQuote.cuttingVatMinor,
        },
      });
    });
    try {
      browserAt(network.origin);
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={product}
            variant={{
              ...variants[0],
              unit: "m",
              minimumQuantity: 1,
              priceMinor: 12100,
              stockCount: 6,
            }}
            cuttingSettings={{
              productionLengthMm: 6000,
              minimumLengthMm: 1000,
              stepMm: 1000,
              maximumPieces: 100,
            }}
          />
          <CartLines />
        </CartProvider>,
      );
      await user.click(screen.getByRole("button", { name: "Dělení profilů" }));
      const dialog = within(screen.getByRole("dialog", { name: /Dělení profilů/ }));
      const add = dialog.getByRole<HTMLButtonElement>("button", { name: "Vložit do košíku" });
      expect(add.disabled).toBe(true);
      await waitFor(() => expect(add.disabled).toBe(false));
      const count = dialog.getByRole("spinbutton", { name: "Počet dílů (ks)" });
      const length = dialog.getByRole("spinbutton", { name: "Délka (mm)" });
      await user.clear(length);
      await user.type(length, "2000");
      await user.clear(count);
      await user.type(count, "4");
      await dialog.findByText(/není skladem dost celých tyčí/);
      expect(add.disabled).toBe(true);
      expect(dialog.queryByRole("button", { name: "Zkusit znovu" })).toBeNull();
      await user.clear(count);
      await user.type(count, "3");
      expect(add.disabled).toBe(true);
      await waitFor(() => expect(add.disabled).toBe(false));
      expect(dialog.getByText("Celkem bez DPH")).toBeTruthy();
      expect(dialog.getByText("Placené řezy (1×)")).toBeTruthy();
      await user.click(add);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const lines = JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]");
      expect(lines).toMatchObject([
        {
          cut: { cutLengthMm: 2000, pieceCount: 3 },
          cutQuote: { bars: 1, billableCutCount: 1, cutCount: 2, cuttingGrossMinor: 3630 },
          quantity: 6,
        },
      ]);
    } finally {
      cleanup();
      await network.close();
      browserAt(url);
    }
  });

  it.each([45, 9])(
    "states the exact rounded purchase quantity for an incompatible package (stock %s)",
    async (stockCount) => {
      const user = userEvent.setup();
      const live = {
        ...variants[0],
        minimumQuantity: 4.5,
        quantityStep: 4.5,
        packageQuantity: 30,
        stockCount,
        unit: "m",
      };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
          <CartLines />
        </CartProvider>,
      );
      const input = screen.getAllByRole<HTMLInputElement>("spinbutton")[1];
      const control = input.closest(".sf-variant-table__order--package") as HTMLElement;
      const buy = within(control).getAllByRole<HTMLButtonElement>("button").at(-1)!;
      expect(input.value.replace(",", ".")).toBe("31.5");
      expect(buy.textContent).toMatch(/31,5\s*m/);
      expect(buy.textContent).not.toMatch(/balení/);
      expect(buy.disabled).toBe(stockCount < 31.5);
      if (stockCount >= 31.5) {
        await user.click(buy);
        await waitFor(() =>
          expect(
            JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")[0]?.quantity,
          ).toBe(31.5),
        );
      }
      expect(live.packageQuantity).toBe(30);
    },
  );
  it("enables compatible boxes when their fractional unit quantity has binary rounding noise", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variants={[
            {
              ...variants[0],
              minimumQuantity: 0.3,
              quantityStep: 0.3,
              packageQuantity: 0.2,
              stockCount: 2,
            },
          ]}
        />
      </CartProvider>,
    );
    const input = screen.getAllByRole("spinbutton")[1];
    expect((input as HTMLInputElement).value).toBe("3");
    const order = input.closest(".sf-variant-table__order--package");
    expect(order).not.toBeNull();
    expect(
      within(order as HTMLElement)
        .getAllByRole<HTMLButtonElement>("button")
        .at(-1)?.disabled,
    ).toBe(false);
  });
  it.each([
    { dimensions: [4, 4.5, 5, 6] },
    { dimensions: [0.2, 0.4, 0.6] },
    { dimensions: [0.2, 0.5, 1.2] },
  ])(
    "steps through existing dimensions $dimensions with either slider thumb",
    async ({ dimensions }) => {
      const user = userEvent.setup();
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={product}
            variants={dimensions.map((diameter, index) => ({
              ...variants[0],
              id: `diameter-${index}`,
              sku: `diameter-${index}`,
              label: `M ${diameter} × 20`,
            }))}
          />
        </CartProvider>,
      );
      const [minimum, maximum] = screen.getAllByRole("slider");
      minimum.focus();
      for (const expected of dimensions.slice(1)) {
        await user.keyboard("{ArrowRight}");
        expect(minimum.getAttribute("aria-valuenow")).toBe(String(expected));
      }
      await user.keyboard("{Home}");
      // Page keys skip the kit's fixed step as well, so the thumb never snaps back to where it was.
      await user.keyboard("{PageUp}");
      expect(minimum.getAttribute("aria-valuenow")).toBe(String(dimensions[1]));
      await user.keyboard("{PageDown}");
      expect(minimum.getAttribute("aria-valuenow")).toBe(String(dimensions[0]));
      maximum.focus();
      for (const expected of dimensions.slice(0, -1).reverse()) {
        await user.keyboard("{ArrowLeft}");
        expect(maximum.getAttribute("aria-valuenow")).toBe(String(expected));
      }
      expect(screen.getAllByRole("row")).toHaveLength(2);
    },
  );

  it.each([
    // Projected owner rules (purchaseConstraints): first whole package, then whole packages.
    {
      minimumQuantity: 10,
      quantityStep: 10,
      packageQuantity: 10,
      stockCount: 26,
      first: 1,
      last: 2,
    },
    {
      minimumQuantity: 200,
      quantityStep: 200,
      packageQuantity: 200,
      stockCount: 210,
      first: 1,
      last: 1,
    },
    {
      minimumQuantity: 400,
      quantityStep: 200,
      packageQuantity: 200,
      stockCount: 1000,
      first: 2,
      last: 5,
    },
    {
      minimumQuantity: 100,
      quantityStep: 50,
      packageQuantity: 50,
      stockCount: 149,
      first: 2,
      last: 2,
    },
    {
      minimumQuantity: 1.5,
      quantityStep: 1.5,
      packageQuantity: 1.5,
      stockCount: 7,
      unit: "m",
      first: 1,
      last: 4,
    },
  ])(
    "sells a packaged variant only in whole packages: %j",
    async ({ first, last, ...constraints }) => {
      const user = userEvent.setup();
      const live = {
        ...variants[0],
        ...constraints,
        orderQuantityMode: "LEGACY_PACKAGES" as const,
      };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
          <CartLines />
        </CartProvider>,
      );
      expect(screen.queryByText(/Pouze celá balení/)).toBeNull();
      // No per-unit control or increment: the first order the shop sells is a whole package.
      expect(screen.queryByRole("spinbutton", { name: "Množství M 2 × 5" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Koupit M 2 × 5" })).toBeNull();
      expect(screen.queryByText(/^Odběr po/)).toBeNull();
      const packageInput = screen.getByRole<HTMLInputElement>("spinbutton", {
        name: "Počet celých balení M 2 × 5",
      });
      expect(packageInput.value).toBe(String(first));
      expect(packageInput.getAttribute("aria-valuemin")).toBe(String(first));
      expect(packageInput.getAttribute("aria-valuemax")).toBe(String(last));
      const buyPackage = screen.getByRole<HTMLButtonElement>("button", {
        name: "Koupit celé balení M 2 × 5",
      });
      // A typed count beyond the stock or below the first package snaps back into range at once.
      await user.clear(packageInput);
      await user.type(packageInput, "999");
      await user.tab();
      expect(packageInput.value).toBe(String(last));
      expect(buyPackage.disabled).toBe(false);
      await user.clear(packageInput);
      await user.type(packageInput, "0");
      expect(buyPackage.disabled).toBe(true);
      await user.tab();
      expect(packageInput.value).toBe(String(first));
      expect(screen.queryByRole("alert")).toBeNull();
      await user.click(buyPackage);
      await waitFor(() =>
        expect(
          JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")[0]?.quantity,
        ).toBe(Number((first * live.packageQuantity).toFixed(6))),
      );
      if (last > first) {
        await user.clear(packageInput);
        await user.type(packageInput, `${first}.5`);
        expect(buyPackage.disabled).toBe(true);
        await user.tab();
        const packageControl = packageInput.closest('[data-part="root"]') as HTMLElement;
        expect(within(packageControl).getByRole("alert").textContent).toBe(
          "Zadejte platný počet celých balení podle dostupného skladu.",
        );
      }
    },
  );

  it.each([false, true])(
    "rejects off-step quantities before purchase (variant list: %s)",
    async (variantList) => {
      const user = userEvent.setup();
      const live = { ...variants[0], minimumQuantity: 6, quantityStep: 6 };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={product}
            variant={variantList ? undefined : live}
            variants={variantList ? [live] : undefined}
          />
          <CartLines />
        </CartProvider>,
      );
      const input = screen.getByRole("spinbutton", {
        name: variantList ? "Množství M 2 × 5" : "Množství",
      });
      const buy = screen.getByRole<HTMLButtonElement>("button", {
        name: variantList ? "Koupit M 2 × 5" : "Koupit",
      });
      await user.clear(input);
      await user.type(input, "15");
      expect(buy.disabled).toBe(true);
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.keyboard("{Enter}");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      const error = screen.getByText("Zadejte násobek 6 ks, například 12 nebo 18.");
      expect(input.getAttribute("aria-errormessage")).toContain(
        error.closest('[role="alert"]')!.id,
      );
      expect((input as HTMLInputElement).value).toBe("15");
      await user.click(buy);
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toHaveLength(0);
      await user.clear(input);
      await user.type(input, "12");
      expect(buy.disabled).toBe(false);
      await user.click(buy);
      await waitFor(() =>
        expect(
          JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")[0]?.quantity,
        ).toBe(12),
      );
    },
  );

  it.each([false, true])(
    "explains an off-step quantity and corrects one out of range at once (variant list: %s)",
    async (variantList) => {
      const user = userEvent.setup();
      const live = {
        ...variants[0],
        minimumQuantity: 10,
        quantityStep: 10,
        stockCount: 280,
      };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={product}
            variant={variantList ? undefined : live}
            variants={variantList ? [live] : undefined}
          />
        </CartProvider>,
      );
      const input = screen.getByRole<HTMLInputElement>("spinbutton", {
        name: variantList ? "Množství M 2 × 5" : "Množství",
      });
      const hint = screen.getByText("Odběr po 10 ks").closest('[data-status="default"]')!;
      expect(input.getAttribute("aria-describedby")).toContain(hint.id);
      await user.clear(input);
      await user.type(input, "4");
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.type(input, "4");
      expect(screen.queryByRole("alert")).toBeNull();
      await user.tab();
      expect(screen.getByRole("alert").textContent).toBe(
        "Zadejte násobek 10 ks, například 40 nebo 50.",
      );
      expect(input.value).toBe("44");
      expect(input.getAttribute("aria-invalid")).toBe("true");
      await user.clear(input);
      await user.type(input, "40");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.click(screen.getByRole("button", { name: "Zvýšit množství" }));
      expect(input.value).toBe("50");
      await user.clear(input);
      await user.type(input, "4");
      await user.tab();
      await waitFor(() => expect(input.value).toBe("10"));
      expect(screen.queryByRole("alert")).toBeNull();
      await user.clear(input);
      await user.type(input, "285");
      await user.tab();
      await waitFor(() => expect(input.value).toBe("280"));
      expect(screen.queryByRole("alert")).toBeNull();
      await user.clear(input);
      await user.tab();
      expect(screen.getByRole("alert").textContent).toBe("Zadejte množství.");
      expect(input.value).toBe("");
    },
  );

  it.each([false, true])(
    "suggests valid fractional quantities using the market number format (variant list: %s)",
    async (variantList) => {
      const user = userEvent.setup();
      const live = {
        ...variants[0],
        minimumQuantity: 0.5,
        quantityStep: 0.5,
        unit: "m",
      };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={product}
            variant={variantList ? undefined : live}
            variants={variantList ? [live] : undefined}
          />
        </CartProvider>,
      );
      const input = screen.getByRole("spinbutton", {
        name: variantList ? "Množství M 2 × 5" : "Množství",
      });
      await user.clear(input);
      await user.type(input, "1.25");
      await user.keyboard("{Enter}");
      expect(screen.getByRole("alert").textContent).toBe(
        "Zadejte násobek 0,5 m, například 1 nebo 1,5.",
      );
    },
  );

  it("filters immediately and synchronizes typed range limits with the slider", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={variants} />
      </CartProvider>,
    );
    let minimum = screen.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" });
    await user.clear(minimum);
    await user.type(minimum, "3");
    const sliders = screen.getAllByRole("slider", { name: /Průměr/ });
    expect(sliders[0].getAttribute("aria-valuenow")).toBe("3");
    expect(screen.queryByRole("button", { name: /Koupit M 2/ })).toBeNull();
    await user.click(sliders[0]);
    await user.keyboard("{ArrowLeft}");
    minimum = screen.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" });
    expect((minimum as HTMLInputElement).value).toBe("2");
    await user.clear(minimum);
    await user.type(minimum, "3");
    expect(screen.queryByRole("button", { name: /Koupit M 2/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Koupit M 4/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Filtruj" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Obnovit filtry" }));
    expect(screen.getByRole("button", { name: /Koupit M 2/ })).toBeTruthy();
  });

  it("preserves the Czech decimal editing buffer and focus while filtering", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variants={variants.map((item, index) => ({ ...item, label: `M ${index + 3.5} × 16` }))}
        />
      </CartProvider>,
    );
    const minimum = screen.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" });
    await user.click(minimum);
    // Dispatch the input text while retaining the real input and its focus.
    fireEvent.input(minimum, { target: { value: "" } });
    expect((minimum as HTMLInputElement).value).toBe("");
    fireEvent.input(minimum, { target: { value: "3," } });
    expect((minimum as HTMLInputElement).value).toBe("3,");
    fireEvent.input(minimum, { target: { value: "3,6" } });
    expect((minimum as HTMLInputElement).value).toBe("3,6");
    expect(document.activeElement).toBe(minimum);
    await waitFor(() =>
      expect(
        screen.getAllByRole("slider", { name: /Průměr/ })[0].getAttribute("aria-valuenow"),
      ).toBe("3.6"),
    );
    expect(screen.queryByRole("button", { name: /Koupit M 3.5/ })).toBeNull();
    expect(
      (screen.getByRole("spinbutton", { name: "Množství M 4.5 × 16" }) as HTMLInputElement).value,
    ).toBe("10");
    await user.click(screen.getByRole("button", { name: "Obnovit filtry" }));
    const resetMinimum = screen.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" });
    await user.click(resetMinimum);
    fireEvent.input(resetMinimum, { target: { value: "3.6" } });
    await waitFor(() => expect(screen.queryByRole("button", { name: /Koupit M 3.5/ })).toBeNull());
    await user.tab();
    // ui-kit 0.57 writes a controlled string value back in the next animation frame.
    await waitFor(() => expect((resetMinimum as HTMLInputElement).value).toBe("3,6"));
  });

  it("keeps range limits ordered when an input exceeds the other endpoint", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={variants} />
      </CartProvider>,
    );
    const maximum = screen.getByRole("spinbutton", { name: "Maximum – Průměr (mm)" });
    await user.clear(maximum);
    await user.type(maximum, "1");
    await user.tab();
    const sliders = screen.getAllByRole("slider", { name: /Průměr/ });
    // NumericInput synchronizes its displayed value on the next animation frame.
    await waitFor(() => {
      expect(Number(sliders[0].getAttribute("aria-valuenow"))).toBeLessThanOrEqual(
        Number(sliders[1].getAttribute("aria-valuenow")),
      );
      expect(Number((maximum as HTMLInputElement).value)).toBeGreaterThanOrEqual(2);
    });
  });

  it("keeps source SKU and the unit of the price in each responsive variant row", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={variants} />
      </CartProvider>,
    );

    const row = screen.getByRole("button", { name: "Koupit M 2 × 5" }).closest("tr")!;
    expect(within(row).getByText("Kód:")).toBeTruthy();
    expect(within(row).getByText(variants[0].sku)).toBeTruthy();
    expect(within(row).getByText("/ ks")).toBeTruthy();
  });

  it("shows every variant without repeating the container name or requiring another page", async () => {
    const user = userEvent.setup();
    const allVariants = Array.from({ length: 8 }, (_, index) => ({
      ...variants[0],
      id: `item-${index + 1}`,
      sku: `100933000${index + 2}0005`,
      label: `M ${index + 2} × 5`,
    }));
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={allVariants} />
        <CartLines />
      </CartProvider>,
    );

    const table = screen.getByRole("table", { name: "Varianty produktu" });
    expect(within(table).getAllByRole("row")).toHaveLength(allVariants.length + 1);
    expect(within(table).queryByText(product.name)).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Stránkování variant" })).toBeNull();
    for (const item of allVariants) {
      expect(within(table).getByRole("link", { name: item.label })).toBeTruthy();
      expect(within(table).getByText(item.sku)).toBeTruthy();
    }

    const quantity = screen.getByRole("spinbutton", { name: "Množství M 9 × 5" });
    await user.clear(quantity);
    await user.type(quantity, "30");
    await user.click(screen.getByRole("button", { name: "Koupit M 9 × 5" }));
    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toEqual([
        expect.objectContaining({ variantId: "item-8", sku: allVariants[7].sku, quantity: 30 }),
      ]),
    );
  });

  it("pages a long table and reads every variant once for filters and later pages", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 45 }, (_, index) => ({
      ...variants[0],
      id: `item-${index + 1}`,
      sku: `SKU-${index + 1}`,
      label: `M ${index + 2} × 5`,
    }));
    const sorted = [...many].sort(compareVariants);
    variantReads = 0;
    render(
      <CartProvider storage={null}>
        <ProductVariantsProvider slug={product.slug}>
          <ProductPurchaseForm
            product={product}
            variants={sorted.slice(0, VARIANT_PAGE_SIZE)}
            variantPage={{
              total: many.length,
              matching: many.length,
              filters: getVariantRangeFilters(product, many).map(toFilterBounds),
            }}
          />
        </ProductVariantsProvider>
        <CartLines />
      </CartProvider>,
    );
    variantsAnswer = () => Response.json({ product: {}, variants: many });
    const table = screen.getByRole("table", { name: "Varianty produktu" });
    expect(within(table).getAllByRole("row")).toHaveLength(VARIANT_PAGE_SIZE + 1);
    expect(screen.getByText("Zobrazeno 45 z 45 variant")).toBeTruthy();
    expect(variantReads).toBe(0);
    await user.click(screen.getByRole("button", { name: "Strana 3 z 3" }));
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(5 + 1));
    expect(within(table).getByRole("link", { name: sorted[44].label })).toBeTruthy();
    const minimum = screen.getByRole("spinbutton", { name: "Minimum – Průměr (mm)" });
    await user.clear(minimum);
    await user.type(minimum, "40");
    await waitFor(() => expect(screen.getByText("Zobrazeno 7 z 45 variant")).toBeTruthy());
    expect(within(table).getAllByRole("row")).toHaveLength(7 + 1);
    await user.click(screen.getByRole("button", { name: "Koupit M 46 × 5" }));
    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toEqual([
        expect.objectContaining({ variantId: "item-45", quantity: 10 }),
      ]),
    );
    expect(variantReads).toBe(1);
  });

  it("adds the selected source variant with its minimum order quantity", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={variants} />
        <CartLines />
      </CartProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Koupit M 4 × 16" }));

    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toEqual([
        expect.objectContaining({
          productId: "product-hex-bolt",
          variantId: "item-2",
          sku: "10093300040016",
          priceMinor: 194,
          quantity: 10,
        }),
      ]),
    );
  });

  it("carries the source-feed weight of the variant and of a product without variants", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variants={[{ ...variants[0], sourceNetWeight: 0.0034 }, variants[1]]}
        />
        <ProductPurchaseForm product={{ ...product, id: "plain", netWeight: 1.25 }} />
        <CartLines />
      </CartProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Koupit M 2 × 5" }));
    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toHaveLength(1),
    );
    await user.click(screen.getByRole("button", { name: "Koupit M 4 × 16" }));
    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toHaveLength(2),
    );
    await user.click(screen.getByRole("button", { name: "Koupit" }));
    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toHaveLength(3),
    );
    const lines = JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]");
    expect(lines).toEqual([
      expect.objectContaining({ variantId: "item-1", unitWeightKg: 0.0034 }),
      expect.not.objectContaining({ unitWeightKg: expect.anything() }),
      expect.objectContaining({ productId: "plain", unitWeightKg: 1.25 }),
    ]);
  });

  it("does not allow buying an out-of-stock source variant", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={[{ ...variants[0], stockCount: 0 }]} />
      </CartProvider>,
    );

    expect(screen.getByRole("button", { name: "Koupit M 2 × 5" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(
      screen.getByRole("spinbutton", { name: "Množství M 2 × 5" }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("adds the source package quantity when buying a complete package", async () => {
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variants={[
            { ...variants[0], minimumQuantity: 100, quantityStep: 100, packageQuantity: 100 },
            variants[1],
          ]}
        />
        <CartLines />
      </CartProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Koupit celé balení M 2 × 5" }));

    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toEqual([
        expect.objectContaining({
          variantId: "item-1",
          quantity: 100,
        }),
      ]),
    );
  });

  it("opens a deep-linked source variant already filtered in the table", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          initialVariantSearch="10093300040016"
          product={product}
          variants={variants}
        />
      </CartProvider>,
    );

    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByRole("button", { name: /Koupit M 4/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Koupit M 2/ })).toBeNull();
  });

  it("keeps variants with different materials and prices without those filters", () => {
    const materialVariants = [
      { ...variants[0], label: "M 2 × 5 /A2" },
      { ...variants[1], label: "M 4 × 16 /A4" },
    ];

    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={materialVariants} />
      </CartProvider>,
    );

    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("spinbutton", { name: /Cena/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Koupit M 4/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Koupit M 2/ })).toBeTruthy();
  });

  it("omits an empty filter panel when the source dimensions are unknown", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={{ ...product, name: "KOHOUTY" }} variants={variants} />
      </CartProvider>,
    );
    expect(screen.queryByRole("form", { name: "Filtrování variant" })).toBeNull();
    expect(screen.getByRole("table", { name: "Varianty produktu" })).toBeTruthy();
  });

  it("adds a decimal source minimum without truncating it", async () => {
    const user = userEvent.setup();
    const profile = {
      ...product,
      id: "product-profile",
      slug: "profile",
      sku: "PROFILE-1",
      unit: "m",
      minimumQuantity: 0.5,
      stockCount: 3.5,
      detail: { descriptionParagraphs: [], parameters: [], priceTiers: [], variants: [] },
    };

    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={profile} />
        <CartLines />
      </CartProvider>,
    );

    expect((screen.getByRole("spinbutton") as HTMLInputElement).value).toBe("0.5");
    await user.click(screen.getByRole("button", { name: "Koupit" }));

    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toEqual([
        expect.objectContaining({
          minimumQuantity: 0.5,
          quantity: 0.5,
          stockCount: 3.5,
          unit: "m",
        }),
      ]),
    );
  });

  it.each([false, true])(
    "validates the cumulative quantity tier before adding a product (variant list: %s)",
    async (variantList) => {
      const user = userEvent.setup();
      const priceTiers = [
        { minimumQuantity: 4, priceMinor: 60, priceExcludingVatMinor: 50 },
        { minimumQuantity: 2, priceMinor: 70, priceExcludingVatMinor: 58 },
      ];
      const requests: { quantity: number; priceMinor: number }[] = [];
      answer = async (request) => {
        const { cart } = await request.json();
        const line = cart.lines[0];
        requests.push({ quantity: line.quantity, priceMinor: line.priceMinor });
        const priceMinor = line.quantity >= 4 ? 60 : 70;
        const priceChanged = line.priceMinor !== priceMinor;
        return Response.json({
          cart: { ...cart, lines: [{ ...line, priceMinor }] },
          priceChanged,
          issues: [],
          canCheckout: !priceChanged,
        });
      };
      const tieredProduct = { ...product, detail: { ...product.detail, priceTiers } };
      const tieredVariant = { ...variants[0], minimumQuantity: 1, packageQuantity: 1, priceTiers };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={tieredProduct}
            variants={variantList ? [tieredVariant] : undefined}
          />
          <CartLines />
        </CartProvider>,
      );
      const quantity = screen.getByRole("spinbutton", {
        name: variantList ? "Množství M 2 × 5" : "Množství",
      });
      await user.clear(quantity);
      await user.type(quantity, "2");
      await user.tab();
      const buy = screen.getByRole("button", { name: variantList ? "Koupit M 2 × 5" : "Koupit" });
      await user.click(buy);
      await waitFor(() =>
        expect(
          JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")[0],
        ).toMatchObject({
          quantity: 2,
          priceMinor: 70,
        }),
      );
      await user.click(buy);
      await waitFor(() =>
        expect(
          JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")[0],
        ).toMatchObject({
          quantity: 4,
          priceMinor: 60,
        }),
      );
      await settleBrowser();
      expect(requests).toEqual([
        { quantity: 2, priceMinor: 70 },
        { quantity: 4, priceMinor: 60 },
      ]);
    },
  );

  it("still rejects an owner price change instead of silently accepting it", async () => {
    const user = userEvent.setup();
    answer = async () =>
      Response.json({ cart: { version: 3, lines: [] }, priceChanged: true, canCheckout: false });
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} />
        <CartLines />
      </CartProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Koupit" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Chyba nákupu").textContent).toContain("Cena se změnila"),
    );
    await settleBrowser();
    expect(screen.getByLabelText("Řádky košíku").textContent).toBe("[]");
  });

  // 10835300: sold from 1 ks in packages of 10, projected as a first order of 10 in steps of 10.
  const singleVariant = {
    ...variants[0],
    id: "item-single",
    sku: "10835300330020",
    label: "destička kulatá s okem 33x20 AN 8353/A4",
    minimumQuantity: 10,
    quantityStep: 10,
    packageQuantity: 10,
    priceMinor: 6031,
    stockCount: 15,
  };

  it("cannot edit or buy a single source variant holding less than one package", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variant={{ ...singleVariant, stockCount: 0 }} />
      </CartProvider>,
    );
    expect(screen.getByRole("spinbutton", { name: "Množství" }).hasAttribute("disabled")).toBe(
      true,
    );
    expect(screen.getByRole("button", { name: "Koupit" }).hasAttribute("disabled")).toBe(true);
  });

  it("adds a single source variant through the simple purchase control", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variant={singleVariant} />
        <CartLines />
      </CartProvider>,
    );

    expect(screen.queryByRole("searchbox")).toBeNull();
    const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: "Množství" });
    // 15 ks in stock sell one package of 10: the control starts and stops there.
    expect(input.value).toBe("10");
    expect(input.getAttribute("aria-valuemin")).toBe("10");
    expect(input.getAttribute("aria-valuemax")).toBe("10");
    expect(screen.getByText("Odběr po 10 ks")).toBeTruthy();
    await user.clear(input);
    await user.type(input, "999");
    await user.tab();
    await waitFor(() => expect(input.value).toBe("10"));
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Koupit" }));

    await waitFor(() =>
      expect(JSON.parse(screen.getByLabelText("Řádky košíku").textContent ?? "[]")).toEqual([
        expect.objectContaining({
          productId: "product-hex-bolt",
          variantId: "item-single",
          sku: "10835300330020",
          priceMinor: 6031,
          quantity: 10,
        }),
      ]),
    );
  });
});

// Every purchase awaits a verdict served over real loopback HTTP.
let network: Awaited<ReturnType<typeof serveHttp>>;
let answer: Parameters<typeof serveHttp>[0];
let variantsAnswer: Parameters<typeof serveHttp>[0] = () =>
  new Response("Unknown", { status: 404 });
let variantReads = 0;
beforeEach(async () => {
  answer = async (request) => {
    const { cart } = await request.json();
    const blocked = cart.lines.some(
      (line: { quantity: number; stockCount: number }) => line.quantity > line.stockCount,
    );
    return Response.json({
      cart,
      priceChanged: false,
      issues: blocked ? ["OntOS: požadované množství není skladem."] : [],
      canCheckout: !blocked,
    });
  };
  network = await serveHttp((request) => {
    if (new URL(request.url).pathname.startsWith("/api/ontos/product-variants/")) {
      variantReads += 1;
      return variantsAnswer(request);
    }
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST")
      return new Response("Unknown endpoint", { status: 404 });
    return answer(request);
  });
  browserAt(network.origin);
});
afterEach(async () => {
  await network.idle();
  await network.close();
});
