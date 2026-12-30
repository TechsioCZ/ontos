import type { LocalizedVariantNames } from "@app/merchandise-storefront-contracts/localized-names";
import { describe, expect, it } from "@rstest/core";
import { createCatalog } from "@/ontos/catalog-model";
import { projectCategories, projectProducts } from "@/ontos/catalog-projection";
import { searchOf, shownSlugPath } from "@/ontos/localized-pages";
import { localizedHrefsFor } from "@/sroubshop/localized-hrefs";

const offer = (name: string, localized: LocalizedVariantNames) => ({
  availability: "IN_STOCK",
  currency: "CZK",
  grossPriceMinor: 121,
  id: "m6",
  localized,
  name,
  priceMinor: 100,
  sku: "NUT-934-M6",
  stockOnHand: 10,
  unit: "ks",
});
const owner = () => ({
  categories: [
    {
      hasChildren: false,
      heading: "Šrouby z nerezu",
      id: "screws",
      localized: { en: { name: "Screws", slug: "screws" } },
      name: "Šrouby",
      parentId: null,
      position: 0,
      slug: "srouby",
    },
    { hasChildren: false, id: "nuts", name: "Matice", parentId: null, position: 1, slug: "matice" },
  ],
  products: [
    {
      active: true,
      availability: "IN_STOCK",
      categoryId: "screws",
      id: "nut",
      localized: { en: { name: "Hexagon nuts DIN 934 A2", slug: "hexagon-nuts-din-934-a2" } },
      name: "Matice šestihranné DIN 934 A2",
      published: true,
      searchMatch: { kind: "single", variant: offer("M6 (CZ)", { en: { name: "M6 (EN)" } }) },
      slug: "matice-sestihranne-din-934-a2",
      variantRecords: [
        {
          active: true,
          availability: "IN_STOCK",
          grossPriceMinor: 121,
          id: "m6",
          localized: { en: { name: "M6 (EN)" } },
          name: "M6 (CZ)",
          priceMinor: 100,
          sku: "NUT-934-M6",
          stockOnHand: 10,
        },
      ],
      variantSummary: { count: 1, minGrossPriceMinor: 121, stockOnHand: 10, units: ["ks"] },
    },
  ],
  revision: 1,
});

describe("names and slugs in the shopper's language", () => {
  it("shows the English name and slug on /en and keeps every language's slug", () => {
    const [product] = projectProducts(owner(), "en").products;
    expect(product?.name).toBe("Hexagon nuts DIN 934 A2");
    expect(product?.slug).toBe("hexagon-nuts-din-934-a2");
    expect(product?.imageAlt).toBe("Hexagon nuts DIN 934 A2");
    expect(product?.detail.variants.map((variant) => variant.label)).toEqual(["M6 (EN)"]);
    expect(product?.searchMatch).toMatchObject({ kind: "single", variant: { label: "M6 (EN)" } });
    expect(product?.alternateSlugs).toEqual({
      cs: "matice-sestihranne-din-934-a2",
      en: "hexagon-nuts-din-934-a2",
      sk: "matice-sestihranne-din-934-a2",
    });
  });

  it("falls back to the Czech name and slug where a language has no name", () => {
    const [slovak] = projectProducts(owner(), "sk").products;
    expect(slovak?.name).toBe("Matice šestihranné DIN 934 A2");
    expect(slovak?.slug).toBe("matice-sestihranne-din-934-a2");
    expect(slovak?.detail.variants.map((variant) => variant.label)).toEqual(["M6 (CZ)"]);
    const [czech] = projectProducts(owner(), "cs").products;
    expect(czech?.name).toBe("Matice šestihranné DIN 934 A2");
  });

  it("names categories and their pages in the shopper's language", () => {
    const english = projectCategories(owner(), "en");
    expect(english.map(({ heading, name, slug }) => [name, slug, heading])).toEqual([
      ["Screws", "screws", "Screws"],
      ["Matice", "matice", undefined],
    ]);
    expect(english[0]?.alternateSlugs).toEqual({ cs: "srouby", en: "screws", sk: "srouby" });
    const czech = projectCategories(owner(), "cs");
    expect(czech.map(({ heading, name }) => [name, heading])).toEqual([
      ["Šrouby", "Šrouby z nerezu"],
      ["Matice", undefined],
    ]);
  });

  it("finds a page by its Czech slug under /en, whose shown slug then differs", () => {
    const body = owner();
    const catalog = createCatalog(projectProducts(body, "en"), {
      categories: projectCategories(body, "en"),
    });
    expect(catalog.getProductBySlug("matice-sestihranne-din-934-a2")?.slug).toBe(
      "hexagon-nuts-din-934-a2",
    );
    expect(catalog.getProductBySlug("hexagon-nuts-din-934-a2")?.id).toBe("nut");
    expect(catalog.getCategoryBySlug("srouby")?.slug).toBe("screws");
  });
});

describe("localized page URLs", () => {
  it("moves the Czech slug under /en to the English one, keeping the query, and leaves a shown slug alone", () => {
    expect(
      shownSlugPath(
        "matice-sestihranne-din-934-a2",
        "hexagon-nuts-din-934-a2",
        (slug) => `/produkt/${slug}`,
        searchOf({ variant: "M6", variantIds: ["a", "b"] }),
      ),
    ).toBe("/produkt/hexagon-nuts-din-934-a2?variant=M6&variantIds=a&variantIds=b");
    expect(shownSlugPath("screws", "screws", (slug) => `/kategorie/${slug}`)).toBeUndefined();
  });

  it("points hreflang alternates at each language's own page words and slug", () => {
    expect(
      localizedHrefsFor(
        (slug) => `/kategorie/${slug}`,
        { cs: "srouby", en: "screws", sk: "srouby" },
        "en",
        ["cs", "en", "sk"],
      ),
    ).toEqual({
      canonical: "/en/category/screws",
      languages: {
        cs: "/cs/kategorie/srouby",
        en: "/en/category/screws",
        sk: "/sk/kategoria/srouby",
      },
    });
  });
});
