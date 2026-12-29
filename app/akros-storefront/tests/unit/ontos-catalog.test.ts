import { Struct } from "effect";
import { describe, it, expect } from "@rstest/core";
import { imagePlaceholder } from "@/ontos/media-path";
import {
  projectCategories,
  projectProducts,
  purchaseProductOf,
  purchaseVariantOf,
  CatalogSearchMatchError,
} from "@/ontos/catalog-projection";
import raw from "@/catalog-import/generated/catalog.generated.json";
import { createCatalog } from "@/ontos/catalog-model";
import { createCheckoutDraft, getCheckoutTotals } from "@/features/checkout/checkout-state";
import { cs } from "@/i18n/cs";
import {
  matchSearchVariants,
  toRemoteSuggestion,
  toSearchGridItem,
} from "@/ontos/search-suggestions";
/** One owner response projected the way catalog-server merges products and navigation. */
const project = (body: Parameters<typeof projectProducts>[0]) => {
  const page = projectProducts(body);
  return {
    ...page,
    catalog: {
      homepageFeaturedProductIds: page.homepageFeaturedProductIds,
      products: page.products,
    },
    categories: { categories: projectCategories(body) },
  };
};
const template = raw.products.find((p) => p.detail.variants.length > 1);
if (!template) {
  throw new Error("Catalog fixture must contain a product with multiple variants");
}
const [templateVariant] = template.detail.variants;
const insecureImage = new URL("https://www.akros.cz/data/x.jpg");
insecureImage.protocol = "http:";
const live = () => ({
  active: true,
  availability: "IN_STOCK",
  id: template.id,
  name: template.name,
  published: true,
  slug: template.slug,
  variantRecords: [
    {
      active: true,
      availability: "IN_STOCK",
      grossPriceMinor: 121,
      id: templateVariant.id,
      minimumQuantity: 2,
      packageQuantity: 10,
      priceMinor: 100,
      priceTiers: [{ minimumQuantity: 20, priceExcludingVatMinor: 91, priceMinor: 110 }],
      sku: templateVariant.sku,
      stockOnHand: 40,
    },
  ],
  variantSummary: {
    count: 1,
    minGrossPriceMinor: 121,
    stockOnHand: 40,
    units: ["ks"],
  },
});
// Synthetic owner offer: these are supplied facts, never reconstructed from a group/card price.
const offer = () => ({
  availability: "IN_STOCK",
  currency: "CZK",
  displayPriceExcludingVatMinor: 207,
  grossPriceMinor: 254,
  id: "item-6692",
  imageSrc: "media:0b6b0c7e-1f2a-4c3d-8e9f-a0b1c2d3e4f5",
  minimumQuantity: 2,
  name: "Varianta z vlastníka",
  packageQuantity: 10,
  priceMinor: 210,
  sku: "10799700035016",
  stockOnHand: 13.5,
  unit: "ks",
});
const card = () => {
  const { variantRecords: _records, ...product } = live();
  return {
    ...product,
    currency: "CZK",
    minimumQuantity: 200,
    packageQuantity: 100,
    variantSummary: { count: 47, minGrossPriceMinor: 121, stockOnHand: 500, units: ["ks"] },
  };
};
const summary = (product: ReturnType<typeof projectProducts>["products"][number]) =>
  createCatalog(
    { homepageFeaturedProductIds: [], products: [product] },
    { categories: [] },
  ).toProductSummary(product);

describe("OntOS source-of-truth boundary", () => {
  it("keeps every product and shows availability for an unknown warehouse display", () => {
    const products = [live(), { ...live(), id: "second", slug: "second" }];
    const answer = { products, warehouseDisplay: "future-mode" };
    const page = projectProducts(answer);
    expect(page.products.map((product) => product.id)).toEqual([template.id, "second"]);
    expect(page.warehouseDisplay).toBe("availability");
  });

  it("does not impose parent minimum or packaging on an unpackaged variant", () => {
    const product = live();
    const [{ minimumQuantity: _minimum, packageQuantity: _pack, ...ownVariant }] =
      product.variantRecords;
    const {
      products: [projected],
    } = projectProducts({
      products: [
        {
          ...product,
          minimumQuantity: 20,
          packageQuantity: 10,
          variantRecords: [{ ...ownVariant, stockOnHand: 5 }],
        },
      ],
    });
    expect(projected.detail.variants[0]).toMatchObject({
      minimumQuantity: 1,
      quantityStep: 1,
      stockCount: 5,
    });
    expect(projected.detail.variants[0].packageQuantity).toBeUndefined();
    expect(projected.minimumQuantity).toBe(1);
    expect(projected.packageQuantity).toBeUndefined();
  });
  it("sends only purchase fields to the form without losing authoritative price or stock constraints", () => {
    const {
      products: [product],
    } = projectProducts({ products: [live()] });
    const purchase = purchaseProductOf(product);
    expect(purchase.detail).toEqual({ priceTiers: product.detail.priceTiers });
    expect(purchase).not.toHaveProperty("description");
    expect(purchase).not.toHaveProperty("variantSummary");
    const [variant] = product.detail.variants;
    const compact = purchaseVariantOf(variant);
    expect(compact).toMatchObject({
      id: variant.id,
      minimumQuantity: variant.minimumQuantity,
      parameters: variant.parameters,
      priceMinor: variant.priceMinor,
      priceTiers: variant.priceTiers,
      quantityStep: variant.quantityStep,
      stockCount: variant.stockCount,
    });
    expect(compact).not.toHaveProperty("sourceId");
    expect(compact).not.toHaveProperty("isRecommended");
    expect(purchase).toMatchObject({
      priceMinor: product.priceMinor,
      stockCount: product.stockCount,
    });
  });
  it("offers only owner products and variants, never the rest of the prototype", () => {
    const s = project({ products: [live()], revision: 7 });
    const model = createCatalog(s.catalog, s.categories);
    expect(model.getProducts()).toHaveLength(1);
    expect(model.getProducts()[0].detail.variants).toHaveLength(1);
    expect(model.getProducts()[0].detail.variants[0]).toMatchObject({
      priceMinor: 121,
      stockCount: 40,
      // The owner sells it from its first whole package (minimum 2 rounded up to 10), in packages.
      minimumQuantity: 10,
      packageQuantity: 10,
      quantityStep: 10,
    });
    expect(s.revision).toBe(7);
  });
  it("excludes unpublished, inactive and identity-less products", () => {
    const { slug: _slug, ...withoutSlug } = live();
    expect(
      project({
        products: [
          { ...live(), published: false },
          { ...live(), active: false },
          { ...live(), id: "" },
          withoutSlug,
        ],
      }).catalog.products,
    ).toEqual([]);
    expect(project({ products: [] }).catalog.products).toEqual([]);
  });
  it("offers a new owner product that Kai's prototype JSON does not know", () => {
    const s = project({
      products: [{ ...live(), id: "owner-new", sku: "NEW-1", slug: "novy-produkt" }],
    });
    expect(s.catalog.products.map((p) => p.slug)).toEqual(["novy-produkt"]);
  });
  it("takes every customer-visible text, image, parameter and label from the owner", () => {
    const s = project({
      categories: [
        {
          description: "Popis kategorie",
          id: "c1",
          name: "Nerez",
          parentId: null,
          position: 2,
          slug: "nerez",
        },
        {
          id: "c2",
          imageSrc: "https://evil.example/x.jpg",
          name: "Šrouby",
          parentId: "c1",
          position: 1,
          slug: "srouby",
        },
      ],
      homepageFeaturedProductIds: [template.id],
      page: 2,
      pageSize: 24,
      products: [
        {
          ...live(),
          categoryId: "c2",
          description: "První odstavec.\n\nDruhý odstavec.",
          descriptionParagraphs: ["Starý odstavec"],
          flags: { isAction: true, isNew: true, isRecommended: false, isSale: false },
          gallery: ["https://www.akros.cz/data/product/a.jpg", "/akros/products/product-02.jpg"],
          imageSrc: "https://www.akros.cz/data/product/a.jpg",
          name: "Upravený název z OntOS",
          parameters: [{ label: "Materiál", unit: "", value: "A2" }],
        },
      ],
      revision: 3,
      total: 1289,
    });
    const [product] = s.catalog.products;
    expect(product).toMatchObject({
      description: "První odstavec.",
      imageSrc: "https://www.akros.cz/data/product/a.jpg",
      isAction: true,
      isNew: true,
      isSale: false,
      name: "Upravený název z OntOS",
      secondaryImageSrc: "/akros/products/product-02.jpg",
    });
    expect(product.detail.descriptionParagraphs).toEqual(["První odstavec.", "Druhý odstavec."]);
    expect(product.detail.parameters).toEqual([{ label: "Materiál", unit: "", value: "A2" }]);
    expect(s).toMatchObject({ page: 2, pageSize: 24, revision: 3, total: 1289 });
    expect(s.catalog.homepageFeaturedProductIds).toEqual([template.id]);
    const model = createCatalog(s.catalog, s.categories);
    expect(model.getCategoryBySlug("nerez")).toMatchObject({
      description: "Popis kategorie",
      hasChildren: true,
    });
    expect(model.getCategoryBySlug("srouby")).toMatchObject({
      hasChildren: false,
    });
    expect(model.getCategoryBySlug("srouby")).toHaveProperty("imageSrc");
    expect(model.getCategoryBySlug("srouby")?.imageSrc).toBeUndefined();
    const category = model.getCategoryBySlug("srouby");
    if (!category) {
      throw new Error("Projected category srouby must exist");
    }
    expect(model.getCategoryTrail(category).map((c) => c.slug)).toEqual(["nerez", "srouby"]);
  });
  it("replaces images next/image cannot serve with the honest placeholder", () => {
    const p = {
      ...live(),
      gallery: ["https://cdn.example/x.jpg"],
      imageSrc: insecureImage.href,
    };
    expect(project({ products: [p] }).catalog.products[0].imageSrc).toBe(imagePlaceholder);
  });
  it("serves the placeholder stored under its original path from the brand-neutral path", () => {
    const p = { ...live(), gallery: [], imageSrc: "/akros/products/image-unavailable.svg" };
    expect(project({ products: [p] }).catalog.products[0].imageSrc).toBe(
      "/storefront/products/image-unavailable.svg",
    );
  });
  it("uses the first OntOS gallery image as the main image after a staff image change", () => {
    const p = {
      ...live(),
      gallery: ["https://www.akros.cz/data/product/b.jpg"],
      imageSrc: "/akros/products/image-unavailable.svg",
    };
    const [product] = project({ products: [p] }).catalog.products;
    expect(product).toMatchObject({
      imageSrc: "https://www.akros.cz/data/product/b.jpg",
    });
    expect(product).toHaveProperty("secondaryImageSrc");
    expect(product.secondaryImageSrc).toBeUndefined();
  });
  it("projects every OntOS gallery image in staff order, not only the first two", () => {
    const p = {
      ...live(),
      gallery: [
        "https://www.akros.cz/data/product/c.jpg",
        "https://www.akros.cz/data/product/a.jpg",
        "https://www.akros.cz/data/product/b.jpg",
        "https://www.akros.cz/data/product/10091200.jpg",
        "https://www.akros.cz/data/product/a.jpg",
      ],
    };
    expect(project({ products: [p] }).catalog.products[0]).toMatchObject({
      additionalImageSrcs: [
        "https://www.akros.cz/data/product/a.jpg",
        "https://www.akros.cz/data/product/b.jpg",
        "https://www.akros.cz/data/product/10091200.jpg",
      ],
      imageSrc: "https://www.akros.cz/data/product/c.jpg",
      secondaryImageSrc: "https://www.akros.cz/data/product/a.jpg",
    });
  });
  it("never backfills an absent owner price from JSON: shows 'cena není dostupná' instead", () => {
    for (const field of ["grossPriceMinor", "priceMinor"]) {
      const p = live();
      const [{ grossPriceMinor, priceMinor, ...variantWithoutPrices }] = p.variantRecords;
      const variantRecords = [
        field === "priceMinor"
          ? { ...variantWithoutPrices, grossPriceMinor }
          : { ...variantWithoutPrices, priceMinor },
      ];
      // The owner summary counts only priced variants and has no lowest price without a gross one.
      const variantSummary =
        field === "priceMinor"
          ? { count: 0, minGrossPriceMinor: null, stockOnHand: 0, units: [] }
          : { ...p.variantSummary, minGrossPriceMinor: null };
      const [product] = project({ products: [{ ...p, variantRecords, variantSummary }] }).catalog
        .products;
      expect(product.priceUnavailableReason).toBe("missing-price");
      expect(product.detail.variants[0]).toMatchObject({ priceMinor: 0, priceTiers: [] });
    }
  });
  it("treats a zero or non-CZK owner price as unavailable, with a reason", () => {
    const zero = live();
    zero.variantRecords[0].grossPriceMinor = 0;
    zero.variantRecords[0].priceMinor = 0;
    zero.variantSummary.minGrossPriceMinor = 0;
    expect(project({ products: [zero] }).catalog.products[0].priceUnavailableReason).toBe(
      "zero-price",
    );
    const eur = { ...live(), currency: "EUR" };
    expect(project({ products: [eur] }).catalog.products[0].priceUnavailableReason).toBe(
      "currency:EUR",
    );
  });
  it("never derives 'skladem' from the raw ledger: UNKNOWN or untracked availability is not sellable", () => {
    for (const availability of ["UNKNOWN", undefined]) {
      const patch = { availability };
      const p = live();
      Object.assign(p.variantRecords[0], patch);
      Object.assign(p, patch);
      const [product] = project({ products: [p] }).catalog.products;
      expect(product.detail.variants[0]).toMatchObject({
        availabilityUnknown: true,
        stockCount: 0,
      });
      expect(product.availabilityUnknown).toBe(true);
    }
    const untracked = { ...live(), stockTracked: false };
    expect(project({ products: [untracked] }).catalog.products[0].availabilityUnknown).toBe(true);
    const simple = {
      active: true,
      availability: "UNKNOWN",
      currentPriceMinor: 100,
      grossPriceMinor: 121,
      id: "s",
      name: "S",
      slug: "s",
      stockOnHand: 50,
    };
    expect(project({ products: [simple] }).catalog.products[0]).toMatchObject({
      availabilityUnknown: true,
      stockCount: 0,
    });
  });
  it("applies owner quantity price tiers of a product without variants", () => {
    const simple = {
      active: true,
      availability: "IN_STOCK",
      currentPriceMinor: 1000,
      grossPriceMinor: 1210,
      id: "s",
      name: "S",
      priceTiers: [
        { minimumQuantity: 1, priceExcludingVatMinor: 1000, priceMinor: 1210 },
        { minimumQuantity: 100, priceExcludingVatMinor: 950, priceMinor: 1150 },
        { minimumQuantity: 500, priceExcludingVatMinor: 900, priceMinor: 1089 },
      ],
      slug: "s",
      stockOnHand: 5000,
    };
    expect(
      project({ products: [simple] }).catalog.products[0].detail.priceTiers.map(
        (tier) => tier.minimumQuantity,
      ),
    ).toEqual([1, 100, 500]);
  });
  it("sells products created in OntOS without a minimum quantity from 1 unit, like the owner", () => {
    // Shape of a product made via "Nový produkt": no variants, no minimum/package quantity.
    const created = {
      active: true,
      currentPriceMinor: 1000,
      grossPriceMinor: 1210,
      id: "fa73896a-c9d6-47f4-b092-e8f0955cd4f8",
      name: "Ověřovací produkt",
      published: true,
      slug: "overovaci-produkt",
      stockOnHand: 0,
      variantRecords: [],
    };
    const [product] = project({ products: [created] }).catalog.products;
    expect(product).toMatchObject({ minimumQuantity: 1, priceMinor: 1210, stockCount: 0 });
  });
  it("prices and stocks a listing card of a variant group from the owner's variant summary", () => {
    const listingCard = Struct.omit(live(), ["variantRecords"]);
    const [product] = project({
      products: [
        {
          ...listingCard,
          grossPriceMinor: 121,
          variantSummary: { count: 3, minGrossPriceMinor: 99, stockOnHand: 75, units: ["ks"] },
        },
      ],
    }).catalog.products;
    expect(product).toMatchObject({ priceMinor: 99, stockCount: 75 });
    expect(product.detail.variants).toEqual([]);
    expect(
      createCatalog(
        { homepageFeaturedProductIds: [], products: [product] },
        { categories: [] },
      ).toProductSummary(product),
    ).toMatchObject({
      hasVariants: true,
      priceIsFrom: true,
      stock: { kind: "quantity", status: "in-stock", stockCount: 75, unit: "ks" },
    });
    const {
      catalog: {
        products: [unpriced],
      },
    } = project({
      products: [
        {
          ...listingCard,
          variantSummary: { count: 2, minGrossPriceMinor: null, stockOnHand: 5, units: [] },
        },
      ],
    });
    expect(unpriced).toMatchObject({
      priceMinor: 0,
      priceUnavailableReason: "missing-price",
    });
  });
  it("serves variant photos from the parent product's gallery and keeps /obrazky category images", () => {
    const asset = "0b6b0c7e-1f2a-4c3d-8e9f-a0b1c2d3e4f5";
    const p = live();
    const body = {
      categories: [
        { id: "c1", imageSrc: `/obrazky/${p.id}/${asset}`, name: "Šrouby", slug: "srouby" },
      ],
      products: [
        { ...p, variantRecords: [{ ...p.variantRecords[0], imageSrc: `media:${asset}` }] },
      ],
    };
    const projected = project(body);
    expect(projected.catalog.products[0].detail.variants[0].imageSrc).toBe(
      `/obrazky/${encodeURIComponent(p.id)}/${asset}`,
    );
    expect(projected.categories.categories[0].imageSrc).toBe(`/obrazky/${p.id}/${asset}`);
  });
  it("uses the reached tier, not a synthetic base at the ERP minimum, for the first valid order", () => {
    const p = live();
    const row = {
      ...p.variantRecords[0],
      grossPriceMinor: 110,
      minimumQuantity: 30,
      orderQuantityMode: "MINIMUM_MULTIPLE",
      sourceOrderMultiple: 20,
    };
    const [item] = project({
      products: [
        {
          ...p,
          variantRecords: [row],
          variantSummary: { ...p.variantSummary, minGrossPriceMinor: 110, minNetPriceMinor: 91 },
        },
      ],
    }).catalog.products;
    expect(item.detail.variants[0]).toMatchObject({
      minimumQuantity: 40,
      priceTiers: [{ minimumQuantity: 20, priceExcludingVatMinor: 91, priceMinor: 110 }],
      quantityStep: 20,
    });
    expect(summary(item).priceExcludingVatMinor).toBe(91);
  });
  it("shows the AKROS buyer's actual unit in suggestions and no price for a wholly backordered listing", () => {
    const p = { ...card(), variantSummary: { ...card().variantSummary, minNetPriceMinor: 100 } };
    const [available, unavailable] = project({
      products: [
        p,
        {
          ...p,
          availability: "OUT_OF_STOCK",
          id: "other",
          slug: "other",
          variantSummary: { ...p.variantSummary, stockOnHand: 0 },
        },
      ],
    }).catalog.products;
    expect(toRemoteSuggestion(available, "term", cs, undefined, "B2B")).toMatchObject({
      priceExcludesVat: true,
      priceIsFrom: true,
      priceMinor: 100,
    });
    expect(toRemoteSuggestion(available, "term", cs, undefined, "B2C")).toMatchObject({
      priceIsFrom: true,
      priceMinor: 121,
    });
    expect(toRemoteSuggestion(unavailable, "term", cs, undefined, "B2C")).toMatchObject({
      onOrder: true,
      priceMinor: 0,
      stockLabel: "Na objednání",
    });
    const [single] = project({
      products: [{ ...p, searchMatch: { kind: "single", variant: offer() } }],
    }).catalog.products;
    expect(toRemoteSuggestion(single, "x", cs, single.searchMatch, "B2B")).toMatchObject({
      priceExcludesVat: true,
      priceIsFrom: false,
      priceMinor: 207,
    });
  });
  it("keeps tier net/gross values and filters inactive variants", () => {
    const p = live();
    expect(
      project({ products: [p] }).catalog.products[0].detail.variants[0].priceTiers,
    ).toContainEqual({
      minimumQuantity: 20,
      priceExcludingVatMinor: 91,
      priceMinor: 110,
    });
    p.variantRecords[0].active = false;
    expect(project({ products: [p] }).catalog.products).toEqual([]);
  });
  it("leaves net/VAT to the OntOS quote", () => {
    const draft = { ...createCheckoutDraft(), deliveryId: "osobni" };
    const cart = {
      lines: [
        {
          imageAlt: "",
          imageSrc: "",
          minimumQuantity: 20,
          name: "Materiál",
          priceExcludingVatMinor: 80,
          priceMinor: 97,
          productId: "p",
          quantity: 200,
          sku: "P",
          slug: "p",
          stockCount: 1000,
          unit: "ks",
          vatRate: 21,
        },
      ],
      version: 3 as const,
    };
    // Net, VAT and the total come from the server quote; the goods' gross is net first: 160,00 + 21 % = 193,60.
    expect(getCheckoutTotals(cart, draft, [])).toMatchObject({
      net: null,
      subtotal: 19_360,
      total: null,
      vat: null,
    });
  });
  it("never mutates Kai's prototype snapshot", () => {
    const before = JSON.stringify(template);
    project({ products: [live()] });
    expect(JSON.stringify(template)).toBe(before);
  });
});

describe("compact owner search evidence", () => {
  it.each(["CZK", "EUR", "PLN"])(
    "preserves full-leaf header/grid presentation in %s without full records",
    (currency) => {
      const leaf = { ...offer(), currency };
      const product = { ...card(), currency };
      const market = { configured: true, currency, marketId: "owner-market" };
      const {
        products: [full],
      } = projectProducts({
        market,
        products: [
          {
            ...product,
            variantRecords: [
              {
                ...leaf,
                active: true,
                priceTiers: [{ minimumQuantity: 2, priceExcludingVatMinor: 207, priceMinor: 254 }],
              },
            ],
          },
        ],
      });
      const {
        products: [compact],
      } = projectProducts({
        market,
        products: [
          {
            ...product,
            searchMatch: { kind: "single", variant: leaf },
          },
        ],
      });
      const legacyMatch = matchSearchVariants(full, leaf.sku);
      expect(toRemoteSuggestion(compact, leaf.sku, cs, compact.searchMatch)).toEqual(
        toRemoteSuggestion(full, leaf.sku, cs, legacyMatch),
      );
      expect(toSearchGridItem(summary(compact), leaf.sku, cs, compact.searchMatch)).toEqual(
        toSearchGridItem(summary(full), leaf.sku, cs, legacyMatch),
      );
      expect(compact.searchMatch).toMatchObject({
        kind: "single",
        variant: {
          currency,
          id: leaf.id,
          imageSrc: `/obrazky/${encodeURIComponent(product.id)}/0b6b0c7e-1f2a-4c3d-8e9f-a0b1c2d3e4f5`,
          label: leaf.name,
          minimumQuantity: 10,
          packageQuantity: 10,
          priceExcludingVatMinor: 207,
          priceMinor: 254,
          quantityStep: 10,
          sku: leaf.sku,
          stockCount: 13.5,
        },
      });
      expect(compact.detail.variants).toEqual([]);
      expect(compact.searchMatch).not.toHaveProperty("variant.priceTiers");
      expect(compact.searchMatch).not.toHaveProperty("variant.parameters");
    },
  );

  it("uses the owner post-dedup display-net scalar, including absence, without recomputing VAT", () => {
    for (const display of [0, 67, undefined]) {
      const {
        products: [product],
      } = projectProducts({
        products: [
          {
            ...card(),
            searchMatch: {
              kind: "single",
              variant: { ...offer(), displayPriceExcludingVatMinor: display },
            },
          },
        ],
      });
      expect(
        toSearchGridItem(summary(product), "leaf", cs, product.searchMatch).priceExcludingVatMinor,
      ).toBe(display);
    }
  });

  it.each([
    { availability: "UNKNOWN", status: "unknown", stockCount: 0, stockOnHand: 500 },
    { availability: "OUT_OF_STOCK", status: "out-of-stock", stockCount: 0, stockOnHand: 500 },
    // 6 pieces held, packages of 10: the owner does not sell them and the card says so.
    { availability: "OUT_OF_STOCK", status: "below-package", stockCount: 0, stockOnHand: 6 },
    { availability: "IN_STOCK", status: "out-of-stock", stockCount: 0, stockOnHand: -1 },
    { availability: "IN_STOCK", status: "in-stock", stockCount: 11.5, stockOnHand: 11.5 },
  ])(
    "retains stock semantics for $availability / $stockOnHand",
    ({ availability, status, stockCount, stockOnHand }) => {
      const {
        products: [product],
      } = projectProducts({
        products: [
          {
            ...card(),
            searchMatch: {
              kind: "single",
              variant: { ...offer(), availability, stockOnHand },
            },
          },
        ],
      });
      expect(
        toSearchGridItem(summary(product), "leaf", cs, product.searchMatch).stock,
      ).toMatchObject({
        kind: "quantity",
        minimumQuantity: 10,
        quantityStep: 10,
        status,
        stockCount,
      });
    },
  );

  it("retains untracked stock, zero-price, source-unit precedence and unpackaged minimum rules", () => {
    const { minimumQuantity: _minimum, packageQuantity: _package, ...unpackagedOffer } = offer();
    const {
      products: [product],
    } = projectProducts({
      products: [
        {
          ...card(),
          searchMatch: {
            kind: "single",
            variant: {
              ...unpackagedOffer,
              grossPriceMinor: 0,
              priceMinor: 0,
              sourceUnit: "m",
            },
          },
          stockTracked: false,
        },
      ],
    });
    const suggestion = toRemoteSuggestion(product, "leaf", cs, product.searchMatch);
    const grid = toSearchGridItem(summary(product), "leaf", cs, product.searchMatch);
    expect(suggestion).toMatchObject({
      priceMinor: 0,
      priceUnavailableReason: "zero-price",
      variantLabel: offer().name,
    });
    expect(grid).toMatchObject({
      priceMinor: 0,
      priceUnavailableReason: "zero-price",
      stock: {
        kind: "quantity",
        minimumQuantity: 1,
        quantityStep: 1,
        status: "unknown",
        stockCount: 0,
        unit: "m",
      },
    });
    expect(grid.priceExcludingVatMinor).toBeUndefined();
    expect(grid.stock).not.toHaveProperty("packageQuantity", 100);
  });

  it.each(["https://evil.example/x.jpg", insecureImage.href, "//evil.example/x"])(
    "retains the safe parent image fallback for %s",
    (imageSrc) => {
      const {
        products: [product],
      } = projectProducts({
        products: [
          {
            ...card(),
            imageSrc: "/storefront/parent.jpg",
            searchMatch: {
              kind: "single",
              variant: { ...offer(), imageSrc },
            },
          },
        ],
      });
      expect(toRemoteSuggestion(product, "leaf", cs, product.searchMatch).imageSrc).toBe(
        "/storefront/parent.jpg",
      );
    },
  );

  it.each(["product", "unattributed"])(
    "uses a true onlyVariant for header presentation only (%s)",
    (kind) => {
      const {
        products: [product],
      } = projectProducts({
        products: [
          {
            ...card(),
            searchMatch: { kind, onlyVariant: offer() },
            variantSummary: { ...card().variantSummary, count: 1 },
          },
        ],
      });
      expect(toRemoteSuggestion(product, "query", cs, product.searchMatch)).toMatchObject({
        path: `/produkt/${product.slug}`,
        priceMinor: 254,
        variantLabel: offer().name,
        variantSku: offer().sku,
      });
      const grid = toSearchGridItem(summary(product), "query", cs, product.searchMatch);
      expect(grid).toMatchObject({ detailHref: `/produkt/${product.slug}`, priceMinor: 121 });
      expect(grid.variantId).toBeUndefined();
      expect(grid.searchMatchLabel).toBeUndefined();
    },
  );

  it("preserves complete multi-match counts and known-zero unattributed routing", () => {
    for (const match of [
      { count: 47, kind: "multiple" },
      { kind: "unattributed" },
      { kind: "product" },
    ]) {
      const {
        products: [product],
      } = projectProducts({ products: [{ ...card(), searchMatch: match }] });
      const grid = toSearchGridItem(summary(product), "query", cs, product.searchMatch);
      expect(grid.detailHref).toBe(
        match.kind === "multiple"
          ? `/produkt/${product.slug}?variant=query#product-variants`
          : `/produkt/${product.slug}`,
      );
      expect(grid.searchMatchLabel).toBe(
        match.kind === "multiple" ? cs.search.matchingVariants(47) : undefined,
      );
      expect(grid.variantId).toBeUndefined();
    }
  });

  it("does not truncate unrelated full-detail variant arrays or grant purchase authority", () => {
    const variants = Array.from({ length: 47 }, (_, index) => ({
      ...offer(),
      active: true,
      id: `fixture-leaf-${index}`,
    }));
    const {
      products: [product],
    } = projectProducts({ products: [{ ...card(), variantRecords: variants }] });
    expect(product.detail.variants.map(({ id }) => id)).toEqual(variants.map(({ id }) => id));
    expect(purchaseProductOf(product)).not.toHaveProperty("searchMatch");
  });

  const { priceMinor: _netPrice, ...offerWithoutNet } = offer();
  const malformed = [
    ["unknown kind", () => ({ kind: "group" })],
    ["array", () => []],
    ["null", () => null],
    ["missing singleton", () => ({ kind: "single" })],
    ["singleton array", () => ({ kind: "single", variant: [offer()] })],
    ["empty identity", () => ({ kind: "single", variant: { ...offer(), id: "" } })],
    ["wrong currency", () => ({ kind: "single", variant: { ...offer(), currency: "EUR" } })],
    ["unsupported currency", () => ({ kind: "single", variant: { ...offer(), currency: "ZZZ" } })],
    ["missing net", () => ({ kind: "single", variant: offerWithoutNet })],
    ["negative gross", () => ({ kind: "single", variant: { ...offer(), grossPriceMinor: -1 } })],
    ["fractional money", () => ({ kind: "single", variant: { ...offer(), priceMinor: 1.5 } })],
    [
      "invalid display net",
      () => ({
        kind: "single",
        variant: { ...offer(), displayPriceExcludingVatMinor: Number.NaN },
      }),
    ],
    ["unknown stock", () => ({ kind: "single", variant: { ...offer(), stockOnHand: Infinity } })],
    [
      "invalid availability",
      () => ({ kind: "single", variant: { ...offer(), availability: "YES" } }),
    ],
    ["invalid minimum", () => ({ kind: "single", variant: { ...offer(), minimumQuantity: "2" } })],
    ["invalid optional unit", () => ({ kind: "single", variant: { ...offer(), sourceUnit: 3 } })],
    ["raw tiers", () => ({ kind: "single", variant: { ...offer(), priceTiers: [] } })],
    ["multiple singleton", () => ({ count: 1, kind: "multiple" })],
    ["fractional count", () => ({ count: 2.5, kind: "multiple" })],
    ["overcount", () => ({ count: 48, kind: "multiple" })],
    ["arbitrary onlyVariant", () => ({ kind: "product", onlyVariant: offer() })],
    ["mixed branches", () => ({ count: 2, kind: "multiple", variant: offer() })],
  ] as const;
  it.each(malformed)("rejects malformed evidence: %s", (_name, makeMatch) => {
    expect(() => projectProducts({ products: [{ ...card(), searchMatch: makeMatch() }] })).toThrow(
      CatalogSearchMatchError,
    );
  });
  it("does not treat an invalid catalog market as a historical unmarketed page", () => {
    expect(projectProducts({ products: [card()] }).products).toHaveLength(1);
    for (const market of [null, { marketId: "m" }, { currency: "ZZZ", marketId: "m" }]) {
      expect(() => projectProducts({ market, products: [card()] })).toThrow(Error);
    }
  });
  it("rejects malformed/unconfigured market evidence rather than falling back to CZK", () => {
    for (const market of [
      { currency: "ZZZ", marketId: "m" },
      { configured: false, currency: "CZK", marketId: "m" },
    ]) {
      expect(() =>
        projectProducts({
          market,
          products: [{ ...card(), searchMatch: { kind: "single", variant: offer() } }],
        }),
      ).toThrow(CatalogSearchMatchError);
    }
  });
  it("requires the only-variant offer for a one-variant product-level hit instead of dropping its presentation", () => {
    expect(() =>
      projectProducts({
        products: [
          {
            ...card(),
            searchMatch: { kind: "product" },
            variantSummary: { ...card().variantSummary, count: 1 },
          },
        ],
      }),
    ).toThrow(CatalogSearchMatchError);
  });
  it("never shows a compare-at price on a single-variant card, even when the product card carries one", () => {
    // The owner search offer has no compare-at field, so one variant never inherits the product-level price.
    const {
      products: [product],
    } = projectProducts({
      products: [{ ...card(), searchMatch: { kind: "single", variant: offer() } }],
    });
    const grid = toSearchGridItem(
      { ...summary(product), originalPriceMinor: 330 },
      "leaf",
      cs,
      product.searchMatch,
    );
    expect(grid).toMatchObject({ priceMinor: 254, variantId: offer().id });
    expect(grid.originalPriceMinor).toBeUndefined();
  });
});
