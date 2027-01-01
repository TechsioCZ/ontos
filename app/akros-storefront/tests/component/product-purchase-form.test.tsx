import { act } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { settleBrowser } from "../support/browser";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Schema } from "effect";
import { afterEach, describe, expect, it, rstest } from "@rstest/core";

import { CartNotifications } from "@/features/cart/cart-notifications";
import { CartProvider, useCart } from "@/features/cart/cart-provider";
import { ProductPurchaseForm } from "@/features/cart/product-purchase-form";
import { ProductVariantsProvider } from "@/features/cart/product-variants-context";
import { getVariantRangeFilters } from "@app/merchandise-storefront-contracts/variant-ranges";
import { toFilterBounds } from "@/lib/product-variant-table";
import { createCatalog } from "@/ontos/catalog-model";
import type { CatalogProduct, CatalogProductVariant } from "@/ontos/catalog-types";

import { testMarket } from "../support/market-fixture";
import { MarketProvider } from "@/ontos/market-context";
import { browserAt, serveHttp } from "../support/http";
import { renderStorefront as render, StorefrontProviders } from "../support/storefront";

const variants: CatalogProductVariant[] = [
  {
    id: "item-1",
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    label: "M 2 × 5",
    minimumQuantity: 10,
    orderQuantityMode: "MINIMUM_MULTIPLE",
    parameters: [],
    priceMinor: 84,
    priceTiers: [],
    sku: "10093300020005",
    sourceId: "1",
    stockCount: 24_000,
    unit: "ks",
  },
  {
    id: "item-2",
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    label: "M 4 × 16",
    minimumQuantity: 10,
    parameters: [],
    priceMinor: 194,
    priceTiers: [],
    sku: "10093300040016",
    sourceId: "2",
    stockCount: 8500,
    unit: "ks",
  },
];

const product: CatalogProduct = {
  alternateSlugs: { cs: "hex-bolt" },
  categoryId: "bolts",
  currency: "CZK",
  description: "",
  detail: { descriptionParagraphs: [], parameters: [], priceTiers: [], variants },
  featuredPosition: null,
  id: "product-hex-bolt",
  imageAlt: "Bolt",
  imageSrc: "/bolt.png",
  isAction: false,
  isNew: false,
  isRecommended: false,
  isSale: false,
  minimumQuantity: 1,
  name: "ŠROUBY S ŠESTIHRANNOU HLAVOU DIN 933/A2",
  priceMinor: 84,
  sku: "10093300",
  slug: "hex-bolt",
  stockCount: 32_500,
  unit: "ks",
  variantSummary: { count: 2, minGrossPriceMinor: 84, stockOnHand: 32_500, units: ["ks"] },
};

const requiredElement = (selector: string) => {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) {
    throw new Error(`Missing ${selector}`);
  }
  return element;
};
const rowFor = (item: CatalogProductVariant) => {
  const row = requiredElement(`td[aria-label="${item.sku}"]`).closest("tr");
  if (!row) {
    throw new Error("Missing variant row");
  }
  return row;
};
const quantityFor = (item?: CatalogProductVariant, mode = "minimum") =>
  item
    ? within(rowFor(item)).getByRole<HTMLInputElement>("spinbutton", {
        name: mode === "package" ? /^Počet celých balení /u : /^Množství /u,
      })
    : screen.getByRole<HTMLInputElement>("spinbutton", { name: "Množství" });
const buyFor = (item?: CatalogProductVariant, mode = "minimum") =>
  item
    ? within(rowFor(item)).getByRole<HTMLButtonElement>("button", {
        name: mode === "package" ? /^Koupit celé balení /u : /^Koupit (?!celé balení )/u,
      })
    : screen.getByRole<HTMLButtonElement>("button", { name: "Koupit" });
const rangeInputs = () =>
  within(screen.getByRole("form")).getAllByRole<HTMLInputElement>("spinbutton");
const shownSizes = () =>
  within(screen.getByRole("table"))
    .getAllByRole("link")
    .map((link) => Number(link.textContent?.split(" ")[1]));
const sizes = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => from + index);
const cutTrigger = 'button[aria-haspopup="dialog"]';

const CartLines = () => {
  const { cart } = useCart();
  return <data data-testid="lines" value={JSON.stringify(cart.lines)} />;
};
const cartLines = () => JSON.parse(screen.getByTestId<HTMLDataElement>("lines").value);

const akrosDetail = (item: CatalogProduct, variant?: CatalogProductVariant) => (
  <MarketProvider market={{ ...testMarket, brand: "akros" }}>
    <CartProvider storage={null}>
      <ProductPurchaseForm product={item} variant={variant} />
      <CartLines />
    </CartProvider>
  </MarketProvider>
);

const isCartRequest = Schema.is(
  Schema.Struct({
    cart: Schema.Struct({
      lines: Schema.Array(Schema.Struct({ quantity: Schema.Number, stockCount: Schema.Number })),
    }),
  }),
);

type Handler = Parameters<typeof serveHttp>[0];
let network: Awaited<ReturnType<typeof serveHttp>> | null = null;
const verifyCart: Handler = async (request) => {
  const body: unknown = await request.json();
  if (!isCartRequest(body)) {
    return new Response("Invalid test cart request", { status: 400 });
  }
  const { cart } = body;
  const blocked = cart.lines.some((line) => line.quantity > line.stockCount);
  return Response.json({
    canCheckout: !blocked,
    cart,
    issues: blocked ? ["OntOS: požadované množství není skladem."] : [],
    priceChanged: false,
  });
};
const servePurchases = async (answer: Handler = verifyCart, variantsAnswer?: Handler) => {
  network = await serveHttp((request) => {
    if (
      variantsAnswer &&
      new URL(request.url).pathname.startsWith("/api/ontos/product-variants/")
    ) {
      return variantsAnswer(request);
    }
    if (new URL(request.url).pathname !== "/api/ontos/cart" || request.method !== "POST") {
      return new Response("Unknown endpoint", { status: 404 });
    }
    return answer(request);
  });
  browserAt(network.origin);
};
afterEach(async () => {
  cleanup();
  await network?.idle();
  await network?.close();
  network = null;
});

describe("ProductPurchaseForm", () => {
  it("shows the full ABRA variant names in the table instead of shortening them to dimensions", () => {
    const full = [
      { ...variants[0], label: "šroub M 2 x 5,(6hr.cz), DIN 933/A2" },
      { ...variants[1], label: "šroub s okem 4 x 10 AN 9078/A2" },
    ];
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={full} />
      </CartProvider>,
    );
    for (const item of full) {
      expect(within(rowFor(item)).getByRole("link").textContent).toBe(item.label);
    }
  });

  it("uses the supplied cutting limits and keeps the ruler and length editor in sync", async () => {
    await servePurchases();
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          cuttingSettings={{ minimumLengthMm: 1000, productionLengthMm: 6000, stepMm: 1000 }}
          product={product}
          variant={{ ...variants[0], unit: "m" }}
        />
      </CartProvider>,
    );
    const trigger = requiredElement(cutTrigger);
    await user.click(trigger);
    const dialog = within(screen.getByRole("dialog"));
    const [slider, desktopSlider] = dialog.getAllByRole("slider");
    const [length, pieces] = dialog.getAllByRole<HTMLInputElement>("spinbutton");
    expect(slider.getAttribute("aria-valuemax")).toBe("6000");
    slider.focus();
    await user.keyboard("{ArrowRight}");
    expect(length.value.replaceAll(/\s/gu, "")).toBe("2000");
    await user.clear(length);
    await user.type(length, "3500");
    expect(slider.getAttribute("aria-valuenow")).toBe("2000");
    expect(length.getAttribute("aria-invalid")).toBe("true");
    await user.clear(length);
    await user.type(length, "4000");
    expect(slider.getAttribute("aria-valuenow")).toBe("4000");
    expect(desktopSlider.getAttribute("aria-valuenow")).toBe("4000");

    await user.clear(pieces);
    await user.type(pieces, "0");
    expect(pieces.getAttribute("aria-invalid")).toBe("true");
    await user.clear(pieces);
    await user.type(pieces, "2");
    expect(pieces.getAttribute("aria-invalid")).not.toBe("true");
    expect(
      within(dialog.getByRole("complementary")).getByRole<HTMLButtonElement>("button").disabled,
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
          cuttingSettings={{ minimumLengthMm: 1000, productionLengthMm: 6000, stepMm: 1000 }}
          product={product}
          variant={variants[0]}
        />
      </CartProvider>,
    );
    expect(document.querySelector(cutTrigger)).toBeNull();
  });

  it("locks the cutting action until the current configuration has an owner offer and adds that exact cut", async () => {
    const url = window.location.href;
    const user = userEvent.setup();
    const cutNetwork = await serveHttp(async (request) => {
      const { cart } = await request.json();
      const [line] = cart.lines;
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
        cuttingGrossMinor: billableCutCount * 3630,
        cuttingVatMinor: billableCutCount * 630,
        kerfMm: 0,
        productionLengthMm: 6000,
      };
      return Response.json({
        canCheckout: true,
        cart: { ...cart, lines: [{ ...line, cutQuote }] },
        issues: [],
        priceChanged: false,
        totals: {
          netMinor: line.quantity * 10_000 + cutQuote.cuttingGrossMinor - cutQuote.cuttingVatMinor,
        },
      });
    });
    try {
      browserAt(cutNetwork.origin);
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            cuttingSettings={{
              maximumPieces: 100,
              minimumLengthMm: 1000,
              productionLengthMm: 6000,
              stepMm: 1000,
            }}
            product={product}
            variant={{
              ...variants[0],
              minimumQuantity: 1,
              priceMinor: 12_100,
              stockCount: 6,
              unit: "m",
            }}
          />
          <CartLines />
        </CartProvider>,
      );
      await user.click(requiredElement(cutTrigger));
      const dialog = within(screen.getByRole("dialog"));
      const add = within(dialog.getByRole("complementary")).getByRole<HTMLButtonElement>("button");
      expect(add.disabled).toBe(true);
      await waitFor(() => expect(add.disabled).toBe(false));
      const [length, count] = dialog.getAllByRole<HTMLInputElement>("spinbutton");
      await user.clear(length);
      await user.type(length, "2000");
      await user.clear(count);
      await user.type(count, "4");
      await waitFor(() => expect(add.disabled).toBe(true));
      await user.clear(count);
      await user.type(count, "3");
      expect(add.disabled).toBe(true);
      await waitFor(() => expect(add.disabled).toBe(false));
      await user.click(add);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      const lines = cartLines();
      expect(lines).toMatchObject([
        {
          cut: { cutLengthMm: 2000, pieceCount: 3 },
          cutQuote: { bars: 1, billableCutCount: 1, cutCount: 2, cuttingGrossMinor: 3630 },
          quantity: 6,
        },
      ]);
    } finally {
      cleanup();
      await cutNetwork.close();
      browserAt(url);
    }
  });

  it("adds the actual AKROS 100 m pack over 95.5 m of stock, even before the minimum is reached", async () => {
    const user = userEvent.setup();
    const chain = {
      ...variants[0],
      minimumQuantity: 0.5,
      packageQuantity: 100,
      quantityStep: 0.5,
      stockCount: 95.5,
      unit: "m",
    };
    await servePurchases(async (request) => {
      const { cart } = await request.json();
      return Response.json({
        belowMinimum: true,
        canCheckout: false,
        cart,
        issues: ["minimum"],
        priceChanged: false,
      });
    });
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[chain]} />
          <CartLines />
        </CartProvider>
      </MarketProvider>,
    );
    const quantity = quantityFor(chain);
    const shortcut = within(rowFor(chain)).getByRole("button", {
      name: "Zvolit balení (100 m)",
    });
    expect(shortcut.hasAttribute("disabled")).toBe(false);
    await user.click(shortcut);
    await waitFor(() => expect(quantity.value).toBe("100"));
    const buy = buyFor(chain);
    expect(buy.disabled).toBe(false);
    await user.click(buy);
    await waitFor(() =>
      expect(cartLines()).toMatchObject([{ quantity: 100, stockCount: 95.5, unit: "m" }]),
    );
  });

  it("buys two 500-piece packs of a standalone AKROS product at its 1,000-piece price", async () => {
    await servePurchases();
    const user = userEvent.setup();
    const standalone = {
      ...product,
      detail: {
        ...product.detail,
        priceTiers: [
          { minimumQuantity: 100, priceExcludingVatMinor: 200, priceMinor: 242 },
          { minimumQuantity: 1000, priceExcludingVatMinor: 100, priceMinor: 121 },
        ],
        variants: [],
      },
      minimumQuantity: 100,
      packageQuantity: 500,
      priceMinor: 242,
      quantityStep: 1,
      variantSummary: {
        count: 0,
        minGrossPriceMinor: null,
        stockOnHand: product.stockCount,
        units: [],
      },
    };
    render(akrosDetail(standalone));
    expect(quantityFor().value).toBe("100");
    const packs = screen.getByRole<HTMLInputElement>("spinbutton", {
      name: `Počet celých balení ${product.name}`,
    });
    expect(packs.value).toBe("1");
    await user.clear(packs);
    await user.type(packs, "2");
    await user.click(screen.getByRole("button", { name: `Koupit celé balení ${product.name}` }));
    await waitFor(() => {
      const lines = cartLines();
      expect(lines).toMatchObject([
        { priceMinor: 121, productId: product.id, quantity: 1000, sku: product.sku },
      ]);
      expect(lines[0]).not.toHaveProperty("variantId");
    });
  });

  it("drops the previous AKROS variant's quantity and correction when switching to single pieces", async () => {
    await servePurchases();
    const user = userEvent.setup();
    const { rerender } = render(
      akrosDetail(product, { ...variants[0], minimumQuantity: 30, quantityStep: 20 }),
    );
    const first = quantityFor();
    await user.clear(first);
    await user.type(first, "41");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(first.value).toBe("60"));
    expect(screen.getByText(/41 ks.*60 ks/u)).toBeTruthy();
    rerender(akrosDetail(product, { ...variants[1], minimumQuantity: 1, quantityStep: 1 }));
    const second = quantityFor();
    expect(second.value).toBe("1");
    expect(screen.queryByText(/41 ks.*60 ks/u)).toBeNull();
    await user.clear(second);
    await user.type(second, "3");
    await user.tab();
    expect(second.value).toBe("3");
    await user.click(buyFor());
    await waitFor(() =>
      expect(cartLines()).toMatchObject([{ quantity: 3, variantId: variants[1].id }]),
    );
  });

  it("uses the approved B2B aggregate and the matching net tier, not the first or cheapest tier", () => {
    const live = {
      ...variants[0],
      minimumQuantity: 100,
      priceMinor: 12_100,
      priceTiers: [
        { minimumQuantity: 1, priceExcludingVatMinor: 12_000, priceMinor: 14_520 },
        { minimumQuantity: 100, priceExcludingVatMinor: 10_000, priceMinor: 12_100 },
        { minimumQuantity: 500, priceExcludingVatMinor: 9000, priceMinor: 10_890 },
      ],
      quantityStep: 1,
      stockCount: 500,
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros", business: true }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
        </CartProvider>
      </MarketProvider>,
    );
    const row = rowFor(live);
    expect(row.textContent).toMatch(/Skladem 500 ks/iu);
    expect(row.textContent).toMatch(/100,00\sKč bez DPH.*121,00\sKč s DPH/u);
  });

  it.each([false, true])("shows AKROS warehouse rows only to B2B (business: %s)", (business) => {
    const live = {
      ...variants[0],
      catalogVariantId: "11111111-1111-4111-8111-111111111111",
      stockCount: 500,
      stockLocations: [
        { name: "Sklad Praha", quantity: "400" },
        { name: "Sklad Ostrava", quantity: "100" },
      ],
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros", business }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
        </CartProvider>
      </MarketProvider>,
    );
    const row = rowFor(live);
    expect(row.querySelector(".sf-variant-table__availability")?.textContent).toBe(
      business ? "Skladem 500 ks" : "Skladem",
    );
    const button = within(row).queryByRole("button", { name: "Sklady" });
    expect(Boolean(button)).toBe(business);
    if (!business) {
      expect(row.textContent).not.toContain("Sklad Praha");
      expect(row.textContent).not.toContain("Ostrava");
    }
  });

  it("updates both unit prices and the net-first total at the selected pack's tier", async () => {
    const user = userEvent.setup();
    const live = {
      ...variants[0],
      minimumQuantity: 1,
      packageQuantity: 100,
      priceMinor: 36,
      priceTiers: [
        { minimumQuantity: 1, priceExcludingVatMinor: 30, priceMinor: 36 },
        { minimumQuantity: 100, priceExcludingVatMinor: 20, priceMinor: 24 },
        { minimumQuantity: 200, priceExcludingVatMinor: 10, priceMinor: 12 },
      ],
      quantityStep: 1,
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={{ ...product, vatRate: 21 }} variants={[live]} />
        </CartProvider>
      </MarketProvider>,
    );
    const row = rowFor(live);
    const input = quantityFor(live);
    expect(input.value).toBe("10");
    expect(row.textContent).toMatch(/0,36\sKč s DPH.*0,30\sKč bez DPH/u);
    expect(within(row).getByText(/3,63\sKč/u)).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Zvolit balení (100 ks)" }));
    expect(row.textContent).toMatch(/0,24\sKč s DPH.*0,20\sKč bez DPH/u);
    expect(within(row).getByText(/24,20\sKč/u)).toBeTruthy();
    await user.clear(input);
    expect(within(row).queryByText("Celkem s DPH")).toBeNull();
    await user.type(input, "99");
    expect(row.textContent).toMatch(/0,36\sKč s DPH.*0,30\sKč bez DPH/u);
    expect(within(row).getByText(/35,94\sKč/u)).toBeTruthy();
  });

  it("applies the dealer discount once to the selected tier's whole line", () => {
    const live = {
      ...variants[0],
      customerPrice: {
        basePriceMinor: 25,
        catalogVariantId: "item-1",
        dealerDiscountBps: 1000,
        netMinor: 19,
      },
      priceMinor: 23,
      priceTiers: [
        {
          beforeDiscountMinor: 21,
          minimumQuantity: 10,
          priceExcludingVatMinor: 19,
          priceMinor: 23,
        },
      ],
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros", business: true }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={{ ...product, vatRate: 21 }} variants={[live]} />
        </CartProvider>
      </MarketProvider>,
    );
    const row = rowFor(live);
    expect(row.textContent).toMatch(/0,19\sKč bez DPH.*0,23\sKč s DPH/u);
    // Ten units at 21 haléřů less 10% gives 189 net, not 10 × the rounded 19.
    expect(within(row).getByText(/2,29\sKč/u)).toBeTruthy();
  });

  it("names the unrounded decimal pack and step in the affected variant's warning", async () => {
    const user = userEvent.setup();
    const live = {
      ...variants[0],
      minimumQuantity: 0.001,
      packageQuantity: 0.0025,
      quantityStep: 0.001,
      unit: "kg",
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
        </CartProvider>
      </MarketProvider>,
    );
    const input = quantityFor(live);
    expect(input.value.replace(",", ".")).toBe("0.001");
    const shortcut = within(rowFor(live)).getByRole("button", {
      name: "Zvolit balení (0,0025 kg)",
    });
    expect(shortcut.hasAttribute("disabled")).toBe(false);
    await user.click(shortcut);
    await waitFor(() => expect(input.value.replace(",", ".")).toBe("0.005"));
    const warning = screen.getByText(/0,0025 kg.*0,001 kg/u);
    expect(input.getAttribute("aria-describedby")).toContain(warning.id);
  });

  it("does not silently invent a 300 piece pack when the AKROS pack of 250 conflicts with the step of 100", async () => {
    const user = userEvent.setup();
    const live = {
      ...variants[0],
      minimumQuantity: 100,
      packageQuantity: 250,
      quantityStep: 100,
      stockCount: 0,
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
        </CartProvider>
      </MarketProvider>,
    );
    const input = quantityFor(live);
    expect(input.value).toBe("100");
    expect(screen.getAllByText("Na objednání").length).toBeGreaterThan(0);
    expect(screen.getByText(/250 ks.*100 ks.*balení/u)).toBeTruthy();
    const shortcut = within(rowFor(live)).getByRole("button", {
      name: "Zvolit balení (250 ks)",
    });
    expect(shortcut.hasAttribute("disabled")).toBe(false);
    await user.click(shortcut);
    await waitFor(() => expect(input.value).toBe("500"));
    expect(buyFor(live).disabled).toBe(false);
  });

  it.each([45, 9])(
    "states the exact rounded purchase quantity for an incompatible package (stock %s)",
    async (stockCount) => {
      await servePurchases();
      const user = userEvent.setup();
      const live = {
        ...variants[0],
        minimumQuantity: 4.5,
        packageQuantity: 30,
        quantityStep: 4.5,
        stockCount,
        unit: "m",
      };
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={[live]} />
          <CartLines />
        </CartProvider>,
      );
      const input = quantityFor(live);
      expect(input.value.replace(",", ".")).toBe("4.5");
      const shortcut = within(rowFor(live)).getByRole("button", {
        name: "Zvolit balení (30 m)",
      });
      if (stockCount < 31.5) {
        expect(shortcut.hasAttribute("disabled")).toBe(true);
        await user.click(shortcut);
        expect(input.value.replace(",", ".")).toBe("4.5");
        return;
      }
      expect(shortcut.hasAttribute("disabled")).toBe(false);
      await user.click(shortcut);
      await waitFor(() => expect(input.value.replace(",", ".")).toBe("31.5"));
      const buy = buyFor(live);
      expect(buy.disabled).toBe(false);
      await user.click(buy);
      await waitFor(() =>
        expect(cartLines()).toEqual([expect.objectContaining({ quantity: 31.5 })]),
      );
    },
  );
  it("enables compatible boxes when their fractional unit quantity has binary rounding noise", async () => {
    const user = userEvent.setup();
    const live = {
      ...variants[0],
      minimumQuantity: 0.3,
      packageQuantity: 0.2,
      quantityStep: 0.3,
      stockCount: 2,
    };
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={[live]} />
      </CartProvider>,
    );
    const input = quantityFor(live);
    expect(input.value.replace(",", ".")).toBe("0.3");
    const shortcut = within(rowFor(live)).getByRole("button", {
      name: "Zvolit balení (0,2 ks)",
    });
    expect(shortcut.hasAttribute("disabled")).toBe(false);
    await user.click(shortcut);
    await waitFor(() => expect(input.value.replace(",", ".")).toBe("0.6"));
    expect(buyFor(live).disabled).toBe(false);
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
              label: `M ${diameter} × 20`,
              sku: `diameter-${index}`,
            }))}
          />
        </CartProvider>,
      );
      const [minimum, maximum] = screen.getAllByRole("slider");
      minimum.focus();
      const minimumExpected = dimensions.slice(1);
      let minimumSteps = Promise.resolve<string[]>([]);
      for (const _expected of minimumExpected) {
        minimumSteps = minimumSteps.then(async (values) => {
          await user.keyboard("{ArrowRight}");
          return [...values, minimum.getAttribute("aria-valuenow") ?? ""];
        });
      }
      expect(await minimumSteps).toEqual(minimumExpected.map(String));
      await user.keyboard("{Home}");
      // Page keys skip the kit's fixed step as well, so the thumb never snaps back to where it was.
      await user.keyboard("{PageUp}");
      expect(minimum.getAttribute("aria-valuenow")).toBe(String(dimensions[1]));
      await user.keyboard("{PageDown}");
      expect(minimum.getAttribute("aria-valuenow")).toBe(String(dimensions[0]));
      maximum.focus();
      const maximumExpected = dimensions.slice(0, -1).toReversed();
      let maximumSteps = Promise.resolve<string[]>([]);
      for (const _expected of maximumExpected) {
        maximumSteps = maximumSteps.then(async (values) => {
          await user.keyboard("{ArrowLeft}");
          return [...values, maximum.getAttribute("aria-valuenow") ?? ""];
        });
      }
      expect(await maximumSteps).toEqual(maximumExpected.map(String));
      expect(screen.getAllByRole("row")).toHaveLength(2);
    },
  );

  const packagedCases = [
    // Projected owner rules (purchaseConstraints): first whole package, then whole packages.
    {
      first: 1,
      last: 2,
      minimumQuantity: 10,
      packageQuantity: 10,
      quantityStep: 10,
      stockCount: 26,
    },
    {
      first: 1,
      last: 1,
      minimumQuantity: 200,
      packageQuantity: 200,
      quantityStep: 200,
      stockCount: 210,
    },
    {
      first: 2,
      last: 5,
      minimumQuantity: 400,
      packageQuantity: 200,
      quantityStep: 200,
      stockCount: 1000,
    },
    {
      first: 2,
      last: 2,
      minimumQuantity: 100,
      packageQuantity: 50,
      quantityStep: 50,
      stockCount: 149,
    },
    {
      first: 1,
      last: 4,
      minimumQuantity: 1.5,
      packageQuantity: 1.5,
      quantityStep: 1.5,
      stockCount: 7,
      unit: "m",
    },
  ];

  it("uses legacy pack counts for input and sales units for pricing and purchase", async () => {
    await servePurchases();
    const user = userEvent.setup();
    const live = {
      ...variants[0],
      minimumQuantity: 400,
      orderQuantityMode: "LEGACY_PACKAGES" as const,
      packageQuantity: 200,
      priceMinor: 121,
      priceTiers: [
        { minimumQuantity: 400, priceExcludingVatMinor: 100, priceMinor: 121 },
        { minimumQuantity: 600, priceExcludingVatMinor: 50, priceMinor: 61 },
      ],
      quantityStep: 200,
    };
    render(
      <MarketProvider market={{ ...testMarket, brand: "akros" }}>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={{ ...product, vatRate: 21 }} variants={[live]} />
          <CartLines />
        </CartProvider>
      </MarketProvider>,
    );
    const row = within(rowFor(live));
    const input = quantityFor(live, "package");
    expect(row.getByText("balení")).toBeTruthy();
    await user.clear(input);
    await user.type(input, "3");
    expect(row.getByText(/363,00\sKč/u)).toBeTruthy();
    await user.click(row.getByRole("button", { name: "Zvolit balení (200 ks)" }));
    await waitFor(() => expect(input.value).toBe("2"));
    expect(row.getByText(/484,00\sKč/u)).toBeTruthy();
    await user.click(buyFor(live, "package"));
    await waitFor(() => expect(cartLines()).toMatchObject([{ priceMinor: 121, quantity: 400 }]));
  });

  it.each(packagedCases)(
    "sells a packaged variant only in whole packages: %j",
    async ({ first, last, ...constraints }) => {
      await servePurchases();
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
      // No per-unit control or increment: the first order the shop sells is a whole package.
      expect(within(rowFor(live)).getAllByRole("spinbutton")).toHaveLength(1);
      const packageInput = quantityFor(variants[0], "package");
      expect(packageInput.value).toBe(String(first));
      expect(packageInput.getAttribute("aria-valuemin")).toBe(String(first));
      expect(packageInput.getAttribute("aria-valuemax")).toBe(String(last));
      const buyPackage = buyFor(variants[0], "package");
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
      await waitFor(() => expect(cartLines()[0]?.quantity).toBe(live.minimumQuantity));
      if (last > first) {
        await user.clear(packageInput);
        await user.type(packageInput, `${first}.5`);
        expect(buyPackage.disabled).toBe(true);
        await user.tab();
        expect(within(rowFor(live)).getByRole("alert").textContent).toMatch(/celých balení/u);
      }
    },
  );

  it.each([false, true])(
    "commits loose pieces upwards on Enter and buys the announced count (variant list: %s)",
    async (variantList) => {
      await servePurchases();
      const user = userEvent.setup();
      const live = { ...variants[0], minimumQuantity: 30, quantityStep: 20 };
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
      const input = quantityFor(variantList ? variants[0] : undefined);
      const buy = buyFor(variantList ? variants[0] : undefined);
      expect(input.value).toBe("40");
      await user.clear(input);
      await user.type(input, "41");
      expect(buy.disabled).toBe(true);
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(input.value).toBe("60"));
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      const warning = screen.getByText(/41 ks.*60 ks/u).closest('[role="status"]');
      expect(warning?.id).toBeTruthy();
      expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(warning?.id);
      expect(cartLines()).toHaveLength(0);
      expect(buy.disabled).toBe(false);
      await user.click(buy);
      await waitFor(() => expect(cartLines()[0]?.quantity).toBe(60));
    },
  );

  it.each([false, true])(
    "corrects on blur, not while typing, and clears stale notices on edit (variant list: %s)",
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
      const input = quantityFor(variantList ? variants[0] : undefined);
      expect(
        document.querySelector(`[id="${input.getAttribute("aria-describedby")}"]`)?.textContent,
      ).toContain("10 ks");
      await user.clear(input);
      await user.type(input, "4");
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.type(input, "4");
      expect(screen.queryByRole("alert")).toBeNull();
      await user.tab();
      await waitFor(() => expect(input.value).toBe("50"));
      expect(screen.getByText(/44 ks.*50 ks/u)).toBeTruthy();
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.clear(input);
      await user.type(input, "40");
      expect(screen.queryByText(/44 ks.*50 ks/u)).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
      await user.click(screen.getByRole("button", { name: "Zvýšit množství" }));
      expect(input.value).toBe("50");
      await user.clear(input);
      await user.type(input, "4");
      await user.tab();
      await waitFor(() => expect(input.value).toBe("10"));
      expect(screen.getByText(/4 ks.*10 ks/u)).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      await user.clear(input);
      await user.type(input, "285");
      await user.tab();
      await waitFor(() => expect(input.value).toBe("280"));
      expect(screen.queryByRole("alert")).toBeNull();
      await user.clear(input);
      await user.tab();
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(input.value).toBe("");
    },
  );

  it.each([false, true])(
    "rounds fractional metres to the next half metre (variant list: %s)",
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
      const input = quantityFor(variantList ? variants[0] : undefined);
      await user.clear(input);
      await user.type(input, "1.25");
      await user.keyboard("{Enter}");
      await waitFor(() => expect(input.value.replace(",", ".")).toBe("1.5"));
      expect(screen.getByText(/1,25 m.*1,5 m/u)).toBeTruthy();
      expect(input.getAttribute("aria-invalid")).not.toBe("true");
    },
  );

  it.each([false, true])(
    "never turns zero, negative or fractional pieces into a purchase (variant list: %s)",
    async (variantList) => {
      const user = userEvent.setup();
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm
            product={product}
            variant={variantList ? undefined : variants[0]}
            variants={variantList ? [variants[0]] : undefined}
          />
        </CartProvider>,
      );
      const item = variantList ? variants[0] : undefined;
      const input = quantityFor(item);
      const expectRejected = async (typed: string) => {
        await user.clear(input);
        await user.type(input, typed);
        await user.tab();
        await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("true"));
        expect(buyFor(item).disabled).toBe(true);
        const alert = screen.getByRole("alert");
        expect(input.getAttribute("aria-errormessage")).toContain(alert.id);
      };
      await expectRejected("0");
      await expectRejected("-1");
      await expectRejected("1.5");
    },
  );

  it("filters immediately and synchronizes typed range limits with the slider", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={variants} />
      </CartProvider>,
    );
    let [minimum] = rangeInputs();
    await user.clear(minimum);
    await user.type(minimum, "3");
    const sliders = within(screen.getByRole("form")).getAllByRole("slider");
    expect(sliders[0].getAttribute("aria-valuenow")).toBe("3");
    expect(document.querySelector(`td[aria-label="${variants[0].sku}"]`)).toBeNull();
    await user.click(sliders[0]);
    await user.keyboard("{ArrowLeft}");
    [minimum] = rangeInputs();
    expect(minimum.value).toBe("2");
    await user.clear(minimum);
    await user.type(minimum, "3");
    expect(document.querySelector(`td[aria-label="${variants[0].sku}"]`)).toBeNull();
    expect(buyFor(variants[1])).toBeTruthy();
    await user.click(within(screen.getByRole("form")).getByRole("button"));
    expect(buyFor(variants[0])).toBeTruthy();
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
    const [minimum] = rangeInputs();
    await user.click(minimum);
    // Dispatch the input text while retaining the real input and its focus.
    fireEvent.input(minimum, { target: { value: "" } });
    expect(minimum.value).toBe("");
    fireEvent.input(minimum, { target: { value: "3," } });
    expect(minimum.value).toBe("3,");
    fireEvent.input(minimum, { target: { value: "3,6" } });
    expect(minimum.value).toBe("3,6");
    expect(document.activeElement).toBe(minimum);
    await waitFor(() =>
      expect(
        within(screen.getByRole("form")).getAllByRole("slider")[0].getAttribute("aria-valuenow"),
      ).toBe("3.6"),
    );
    expect(document.querySelector(`td[aria-label="${variants[0].sku}"]`)).toBeNull();
    expect(quantityFor(variants[1]).value).toBe("10");
    await user.click(within(screen.getByRole("form")).getByRole("button"));
    const [resetMinimum] = rangeInputs();
    await user.click(resetMinimum);
    fireEvent.input(resetMinimum, { target: { value: "3.6" } });
    await waitFor(() =>
      expect(document.querySelector(`td[aria-label="${variants[0].sku}"]`)).toBeNull(),
    );
    await user.tab();
    // ui-kit 0.57 writes a controlled string value back in the next animation frame.
    await waitFor(() => expect(resetMinimum.value).toBe("3,6"));
  });

  it("keeps range limits ordered when an input exceeds the other endpoint", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={variants} />
      </CartProvider>,
    );
    const [, maximum] = rangeInputs();
    await user.clear(maximum);
    await user.type(maximum, "1");
    await user.tab();
    const sliders = within(screen.getByRole("form")).getAllByRole("slider");
    // NumericInput synchronizes its displayed value on the next animation frame.
    await waitFor(() => {
      expect(Number(sliders[0].getAttribute("aria-valuenow"))).toBeLessThanOrEqual(
        Number(sliders[1].getAttribute("aria-valuenow")),
      );
      expect(Number(maximum.value)).toBeGreaterThanOrEqual(2);
    });
  });

  it("offers each variant on a short list and buys the chosen quantity from the last row", async () => {
    await servePurchases();
    const user = userEvent.setup();
    const allVariants = Array.from({ length: 8 }, (_, index) => ({
      ...variants[0],
      id: `item-${index + 1}`,
      label: `M ${index + 2} × 5`,
      sku: `100933000${index + 2}0005`,
    }));
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={allVariants} />
        <CartLines />
      </CartProvider>,
    );

    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(allVariants.length + 1);
    expect(screen.queryByRole("navigation")).toBeNull();
    for (const item of allVariants) {
      expect(within(rowFor(item)).getByRole("link")).toBeTruthy();
    }

    const quantity = quantityFor(allVariants[7]);
    await user.clear(quantity);
    await user.type(quantity, "30");
    await user.click(buyFor(allVariants[7]));
    await waitFor(() =>
      expect(cartLines()).toEqual([
        expect.objectContaining({ quantity: 30, sku: allVariants[7].sku, variantId: "item-8" }),
      ]),
    );
  });

  it("renders a long variant code inside the product cell of the seven-column row", () => {
    const longSku = "SYMMY-T26-10799920060020";
    const longVariant = { ...variants[0], sku: longSku };
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={[longVariant]} />
      </CartProvider>,
    );
    const productCell = requiredElement(`td[aria-label="${longSku}"]`);
    const row = productCell.closest("tr");
    if (!row) {
      throw new Error("Missing variant row");
    }
    expect(row.children).toHaveLength(7);
    expect(row.children[0]).toBe(productCell);
    expect(within(productCell).getByText(longSku).textContent).toBe(longSku);
    expect(row.children[1]?.textContent).toMatch(/Skladem/iu);
    expect(row.children[2]?.textContent).toContain("Kč");
    expect(row.children[3]?.textContent).toContain("Odběr po");
    expect(row.children[4]?.querySelector("input")).toBeTruthy();
    expect(row.children[5]?.textContent).toContain("Kč");
    expect(row.children[6]?.querySelector("button")).toBeTruthy();
  });

  it("pages a long table and reads every variant once for filters and later pages", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 45 }, (_, index) => ({
      ...variants[0],
      id: `item-${index + 1}`,
      label: `M ${index + 2} × 5`,
      sku: `SKU-${index + 1}`,
    }));
    const catalog = createCatalog(
      { homepageFeaturedProductIds: [], products: [product] },
      { categories: [] },
    );
    let variantReads = 0;
    await servePurchases(verifyCart, () => {
      variantReads += 1;
      return Response.json({ product: catalog.toProductSummary(product), variants: many });
    });
    render(
      <CartProvider storage={null}>
        <ProductVariantsProvider slug={product.slug}>
          <ProductPurchaseForm
            product={product}
            variantPage={{
              filters: getVariantRangeFilters(product, many).map(toFilterBounds),
              matching: many.length,
              total: many.length,
            }}
            variants={many.slice(0, 20)}
          />
        </ProductVariantsProvider>
        <CartLines />
      </CartProvider>,
    );
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(21);
    expect(screen.getByText("Odpovídající varianty: 45 z 45")).toBeTruthy();
    expect(variantReads).toBe(0);
    await user.click(screen.getByRole("button", { name: "Strana 3 z 3" }));
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(5 + 1));
    expect(within(rowFor(many[44])).getByRole("link")).toBeTruthy();
    const [minimum] = rangeInputs();
    await user.clear(minimum);
    await user.type(minimum, "40");
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(7 + 1));
    expect(screen.getByText("Odpovídající varianty: 7 z 45")).toBeTruthy();
    await user.click(buyFor(many[44]));
    await waitFor(() =>
      expect(cartLines()).toEqual([
        expect.objectContaining({ quantity: 10, variantId: "item-45" }),
      ]),
    );
    expect(variantReads).toBe(1);
  });

  it.each([
    { first: "succeeds", reads: 1 },
    { first: "fails", reads: 2 },
  ])(
    "reads every variant when the shopper reaches for a filter, before a value is typed (read $first)",
    async ({ first, reads }) => {
      const user = userEvent.setup();
      const many = Array.from({ length: 45 }, (_, index) => ({
        ...variants[0],
        id: `item-${index + 1}`,
        label: `M ${index + 2} × 5`,
        sku: `SKU-${index + 1}`,
      }));
      const catalog = createCatalog(
        { homepageFeaturedProductIds: [], products: [product] },
        { categories: [] },
      );
      let variantReads = 0;
      await servePurchases(verifyCart, () => {
        variantReads += 1;
        return first === "fails" && variantReads === 1
          ? new Response(null, { status: 503 })
          : Response.json({ product: catalog.toProductSummary(product), variants: many });
      });
      render(
        <CartProvider storage={null}>
          <ProductVariantsProvider slug={product.slug}>
            <ProductPurchaseForm
              product={product}
              variantPage={{
                filters: getVariantRangeFilters(product, many).map(toFilterBounds),
                matching: many.length,
                total: many.length,
              }}
              variants={many.slice(0, 20)}
            />
          </ProductVariantsProvider>
        </CartProvider>,
      );
      const [minimum] = rangeInputs();
      fireEvent.pointerEnter(minimum, { pointerType: "touch" });
      expect(variantReads).toBe(0);

      act(() => minimum.focus());
      await waitFor(() => expect(variantReads).toBe(1));
      await network?.idle();
      await act(settleBrowser);
      // Nothing is asked of the shopper while no filter waits for the read, also when it failed.
      expect(shownSizes()).toEqual(sizes(2, 21));
      expect(screen.queryByRole("alert")).toBeNull();

      await user.clear(minimum);
      await user.type(minimum, "40");
      await waitFor(() => expect(shownSizes()).toEqual(sizes(40, 46)));
      expect(screen.queryByRole("alert")).toBeNull();
      expect(variantReads).toBe(reads);
    },
  );

  it("pages and filters a sorted table without reading every variant again", async () => {
    const user = userEvent.setup();
    let hiddenReads = 0;
    // Out of table order; the 23rd size in order is never on a page this test opens.
    const many = Array.from({ length: 45 }, (_, index) => {
      const size = ((index * 7) % 45) + 2;
      const item = { ...variants[0], id: `item-${size}`, sku: `SKU-${size}` };
      return Object.defineProperty(item, "label", {
        enumerable: true,
        get: () => {
          hiddenReads += size === 24 ? 1 : 0;
          return `M ${size} × 5`;
        },
      });
    });
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={many} />
      </CartProvider>,
    );
    expect(shownSizes()).toEqual(sizes(2, 21));
    expect(hiddenReads).toBeGreaterThan(0);
    hiddenReads = 0;

    await user.click(screen.getByRole("button", { name: "Strana 3 z 3" }));
    expect(shownSizes()).toEqual(sizes(42, 46));
    const [minimum] = rangeInputs();
    await user.clear(minimum);
    await user.type(minimum, "43");
    expect(shownSizes()).toEqual(sizes(43, 46));
    expect(hiddenReads).toBe(0);
    await user.click(within(screen.getByRole("form")).getByRole("button"));
    expect(shownSizes()).toEqual(sizes(2, 21));

    // A row that stays on the page keeps its typed quantity while a filter moves.
    const kept = many.find((item) => item.id === "item-5");
    await user.clear(quantityFor(kept));
    await user.type(quantityFor(kept), "70");
    within(screen.getByRole("form")).getAllByRole("slider")[1].focus();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByText("Odpovídající varianty: 44 z 45")).toBeTruthy();
    expect(shownSizes()).toEqual(sizes(2, 21));
    expect(quantityFor(kept).value).toBe("70");
    expect(hiddenReads).toBe(0);
  });

  it.each(["success", "failure"])(
    "keeps all purchases blocked through a slow verification ending in %s",
    async (outcome) => {
      const user = userEvent.setup();
      const gate = Promise.withResolvers<null>();
      const arrived = Promise.withResolvers<null>();
      let requests = 0;
      await servePurchases(async (request) => {
        requests += 1;
        if (requests === 1) {
          arrived.resolve(null);
          await gate.promise;
          if (outcome === "failure") {
            return new Response(null, { status: 503 });
          }
        }
        return await verifyCart(request);
      });
      render(
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} variants={variants} />
          <CartLines />
        </CartProvider>,
      );
      const first = buyFor(variants[0]);
      const second = buyFor(variants[1]);
      rstest.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        fireEvent.click(first);
        await arrived.promise;
        await act(async () => await rstest.advanceTimersByTimeAsync(8100));
        expect(second.hasAttribute("disabled")).toBe(true);
        expect(first.hasAttribute("disabled")).toBe(true);
        fireEvent.click(second);
      } finally {
        rstest.useRealTimers();
        gate.resolve(null);
      }
      await waitFor(() => expect(second.hasAttribute("disabled")).toBe(false));
      expect(first.hasAttribute("disabled")).toBe(false);
      expect(requests).toBe(1);
      await user.click(second);
      const firstLine = expect.objectContaining({ quantity: 10, variantId: "item-1" });
      const expected = outcome === "success" ? [firstLine] : [];
      await waitFor(() =>
        expect(cartLines()).toEqual([
          ...expected,
          expect.objectContaining({ quantity: 10, variantId: "item-2" }),
        ]),
      );
      expect(requests).toBe(2);
    },
  );

  it("carries the source-feed weight of the variant and of a product without variants", async () => {
    await servePurchases();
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

    await user.click(buyFor(variants[0]));
    await waitFor(() => expect(cartLines()).toHaveLength(1));
    await user.click(buyFor(variants[1]));
    await waitFor(() => expect(cartLines()).toHaveLength(2));
    await user.click(buyFor());
    await waitFor(() => expect(cartLines()).toHaveLength(3));
    const lines = cartLines();
    expect(lines[1].unitWeightKg).toBeUndefined();
    expect(lines).toEqual([
      expect.objectContaining({ unitWeightKg: 0.0034, variantId: "item-1" }),
      expect.objectContaining({
        priceMinor: 194,
        productId: "product-hex-bolt",
        quantity: 10,
        sku: "10093300040016",
        variantId: "item-2",
      }),
      expect.objectContaining({ productId: "plain", unitWeightKg: 1.25 }),
    ]);
  });

  it("does not allow buying an out-of-stock source variant", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={[{ ...variants[0], stockCount: 0 }]} />
      </CartProvider>,
    );

    expect(buyFor(variants[0]).hasAttribute("disabled")).toBe(true);
    expect(quantityFor(variants[0]).hasAttribute("disabled")).toBe(true);
  });

  it("adds the source package quantity when buying a complete package", async () => {
    await servePurchases();
    const user = userEvent.setup();

    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variants={[
            { ...variants[0], minimumQuantity: 100, packageQuantity: 100, quantityStep: 100 },
            variants[1],
          ]}
        />
        <CartLines />
      </CartProvider>,
    );

    const packed = {
      ...variants[0],
      minimumQuantity: 100,
      packageQuantity: 100,
      quantityStep: 100,
    };
    const shortcut = within(rowFor(packed)).getByRole("button", {
      name: "Zvolit balení (100 ks)",
    });
    expect(shortcut.hasAttribute("disabled")).toBe(false);
    await user.click(shortcut);
    await user.click(buyFor(variants[0]));

    await waitFor(() =>
      expect(cartLines()).toEqual([
        expect.objectContaining({
          quantity: 100,
          variantId: "item-1",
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

    expect(buyFor(variants[1])).toBeTruthy();
    expect(document.querySelector(`td[aria-label="${variants[0].sku}"]`)).toBeNull();
  });

  it("omits an empty filter panel when the source dimensions are unknown", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={{ ...product, name: "KOHOUTY" }} variants={variants} />
      </CartProvider>,
    );
    expect(screen.queryByRole("form", { name: "Filtrování variant" })).toBeNull();
    expect(screen.getByRole("table")).toBeTruthy();
  });

  it("adds a decimal source minimum without truncating it", async () => {
    await servePurchases();
    const user = userEvent.setup();
    const profile = {
      ...product,
      detail: { descriptionParagraphs: [], parameters: [], priceTiers: [], variants: [] },
      id: "product-profile",
      minimumQuantity: 0.5,
      sku: "PROFILE-1",
      slug: "profile",
      stockCount: 3.5,
      unit: "m",
    };

    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={profile} />
        <CartLines />
      </CartProvider>,
    );

    expect(screen.getByRole<HTMLInputElement>("spinbutton").value).toBe("0.5");
    await user.click(buyFor());

    await waitFor(() =>
      expect(cartLines()).toEqual([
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
        { minimumQuantity: 4, priceExcludingVatMinor: 50, priceMinor: 60 },
        { minimumQuantity: 2, priceExcludingVatMinor: 58, priceMinor: 70 },
      ];
      const requests: { priceMinor: number; quantity: number }[] = [];
      await servePurchases(async (request) => {
        const { cart } = await request.json();
        const [line] = cart.lines;
        requests.push({ priceMinor: line.priceMinor, quantity: line.quantity });
        const priceMinor = line.quantity >= 4 ? 60 : 70;
        const priceChanged = line.priceMinor !== priceMinor;
        return Response.json({
          canCheckout: !priceChanged,
          cart: { ...cart, lines: [{ ...line, priceMinor }] },
          issues: [],
          priceChanged,
        });
      });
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
      const quantity = quantityFor(variantList ? variants[0] : undefined);
      await user.clear(quantity);
      await user.type(quantity, "2");
      await user.tab();
      const buy = buyFor(variantList ? variants[0] : undefined);
      await user.click(buy);
      await waitFor(() =>
        expect(cartLines()[0]).toMatchObject({
          priceMinor: 70,
          quantity: 2,
        }),
      );
      await user.click(buy);
      await waitFor(() =>
        expect(cartLines()[0]).toMatchObject({
          priceMinor: 60,
          quantity: 4,
        }),
      );
      await settleBrowser();
      expect(requests).toEqual([
        { priceMinor: 70, quantity: 2 },
        { priceMinor: 60, quantity: 4 },
      ]);
    },
  );

  it("still rejects an owner price change instead of silently accepting it", async () => {
    const user = userEvent.setup();
    await servePurchases(() =>
      Response.json({
        canCheckout: false,
        cart: { lines: [], version: 3 },
        issues: [],
        priceChanged: true,
      }),
    );
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} />
        <CartLines />
        <CartNotifications />
      </CartProvider>,
    );
    await user.click(buyFor());
    const refusalMessage = await screen.findByRole("alert");
    expect(refusalMessage.textContent).toContain("Cena se změnila.");
    await settleBrowser();
    expect(cartLines()).toEqual([]);
  });

  // 10835300: sold from 1 ks in packages of 10, projected as a first order of 10 in steps of 10.
  const singleVariant = {
    ...variants[0],
    id: "item-single",
    label: "destička kulatá s okem 33x20 AN 8353/A4",
    minimumQuantity: 10,
    packageQuantity: 10,
    priceMinor: 6031,
    quantityStep: 10,
    sku: "10835300330020",
    stockCount: 15,
  };

  it("cannot edit or buy a single source variant holding less than one package", () => {
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variant={{ ...singleVariant, stockCount: 0 }} />
      </CartProvider>,
    );
    expect(quantityFor().hasAttribute("disabled")).toBe(true);
    expect(buyFor().hasAttribute("disabled")).toBe(true);
  });

  it("adds a single source variant through the simple purchase control", async () => {
    await servePurchases();
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variant={singleVariant} />
        <CartLines />
      </CartProvider>,
    );

    const input = quantityFor();
    // 15 ks in stock sell one package of 10: the control starts and stops there.
    expect(input.value).toBe("10");
    expect(input.getAttribute("aria-valuemin")).toBe("10");
    expect(input.getAttribute("aria-valuemax")).toBe("10");
    await user.clear(input);
    await user.type(input, "999");
    await user.tab();
    await waitFor(() => expect(input.value).toBe("10"));
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(buyFor());

    await waitFor(() =>
      expect(cartLines()).toEqual([
        expect.objectContaining({
          priceMinor: 6031,
          productId: "product-hex-bolt",
          quantity: 10,
          sku: "10835300330020",
          variantId: "item-single",
        }),
      ]),
    );
  });

  it("serves the buy buttons disabled, so a click before hydration is never silently lost", async () => {
    await servePurchases();
    const ui = (
      <StorefrontProviders>
        <CartProvider storage={null}>
          <ProductPurchaseForm product={product} />
          <CartLines />
        </CartProvider>
      </StorefrontProviders>
    );
    const container = document.createElement("div");
    container.append(document.createRange().createContextualFragment(renderToString(ui)));
    document.body.append(container);
    const buy = () => within(container).getByRole("button", { name: "Koupit" });
    // The server's HTML has no click handler until React hydrates it: it must not look ready.
    expect(buy().hasAttribute("disabled")).toBe(true);
    const root = await act(async () => hydrateRoot(container, ui));
    expect(buy().hasAttribute("disabled")).toBe(false);
    await userEvent.setup().click(buy());
    await waitFor(() =>
      expect(JSON.parse(within(container).getByTestId<HTMLDataElement>("lines").value)).toEqual([
        expect.objectContaining({ productId: "product-hex-bolt", quantity: 1 }),
      ]),
    );
    act(() => root.unmount());
    container.remove();
  });

  it("tells the shopper the stock when the typed quantity is above it, before and after the clamp", async () => {
    const user = userEvent.setup();
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm
          product={product}
          variants={[{ ...variants[1], minimumQuantity: 1, quantityStep: 1, stockCount: 2 }]}
        />
      </CartProvider>,
    );
    const input = quantityFor(variants[1]);
    const buy = buyFor(variants[1]);
    await user.clear(input);
    await user.type(input, "3");
    // Announced: a live status region next to the field, which also describes the field.
    const notice = within(rowFor(variants[1])).getByRole("status");
    expect(notice).not.toBeNull();
    expect(input.getAttribute("aria-describedby")).toContain(notice?.id);
    expect(buy.hasAttribute("disabled")).toBe(true);
    await user.tab();
    await waitFor(() => expect(input.value).toBe("2"));
    expect(notice.isConnected).toBe(true);
    expect(buy.hasAttribute("disabled")).toBe(false);
    await user.clear(input);
    await user.type(input, "1");
    expect(notice.isConnected).toBe(false);
  });

  it("defaults loose table pieces to 10 and offers the whole-package shortcut only where a package exists", async () => {
    await servePurchases();
    const user = userEvent.setup();
    const packed = {
      ...variants[0],
      minimumQuantity: 1,
      packageQuantity: 200,
      quantityStep: 1,
      stockCount: 1000,
    };
    const loose = { ...variants[1], minimumQuantity: 1, quantityStep: 1, stockCount: 1000 };
    render(
      <CartProvider storage={null}>
        <ProductPurchaseForm product={product} variants={[packed, loose]} />
      </CartProvider>,
    );
    const packedRow = rowFor(packed);
    const packedInput = quantityFor(packed);
    expect(packedInput.value).toBe("10");
    expect(within(packedRow).getByText(/8,40\s*Kč/u)).toBeTruthy();
    const shortcut = within(packedRow).getByRole("button", { name: "Zvolit balení (200 ks)" });
    await user.click(shortcut);
    await waitFor(() => expect(quantityFor(packed).value).toBe("200"));
    expect(within(packedRow).getByText(/168,00\s*Kč/u)).toBeTruthy();
    expect(quantityFor(loose).value).toBe("10");
    expect(within(rowFor(loose)).getByText("Pouze po kusech")).toBeTruthy();
    expect(within(rowFor(loose)).queryByRole("button", { name: /^Zvolit balení/u })).toBeNull();
  });
});
