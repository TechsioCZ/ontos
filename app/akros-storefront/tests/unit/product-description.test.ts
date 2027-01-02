import { describe, expect, it } from "@rstest/core";
import {
  automaticCategorySeo,
  automaticProductSeo,
  effectiveSeo,
  getProductDescriptionParagraphs,
} from "@app/merchandise-storefront-contracts/storefront-seo";

const pricingNotice =
  "Limity množstevních slev: nižší cena od 100 kusů další snížení ceny od 500 kusů Snížená cena se projeví po vložení zboží do košíku";

describe("getProductDescriptionParagraphs", () => {
  it("omits only the known standalone quantity-pricing notice", () => {
    expect(getProductDescriptionParagraphs([pricingNotice, `${pricingNotice}.`])).toEqual([]);
  });

  it("preserves material and safety information following the pricing notice", () => {
    const material =
      "Tuto položku zadávejte v případě, že trváte na přesném dodání materiálu A4 - 70.";
    const resistance = "Odolnost: dlouhodobě- 90-100 stupňůkrátkodobě- 140 stupňů";
    expect(
      getProductDescriptionParagraphs([
        `${pricingNotice} ${material}`,
        `${pricingNotice}. ${resistance}`,
      ]),
    ).toEqual([material, resistance]);
  });

  it("keeps other mentions of discounts and preserves paragraph order", () => {
    const paragraphs = [
      "Snížená cena výrobku nemění požadovanou pevnost materiálu.",
      "Přehled množstevních slev je součástí technických podmínek.",
      "Kompletní sortiment pro fotovoltaické panely",
    ];
    expect(getProductDescriptionParagraphs(paragraphs)).toEqual(paragraphs);
  });

  it("handles missing and whitespace-only descriptions", () => {
    expect(getProductDescriptionParagraphs([])).toEqual([]);
    expect(getProductDescriptionParagraphs(["", "  ", "  Technický popis  "])).toEqual([
      "Technický popis",
    ]);
  });
});

describe("product SEO", () => {
  const rivets = {
    name: "NÝTY TRHACÍ ISO 15983/A2",
    paragraphs: [],
    shortDescription: "",
    sku: "10733700",
    variants: [
      { id: "a", label: "nýt 3 x 6 /A2", parameters: [] },
      { id: "b", label: "nýt 6,4 x 40 /A2", parameters: [] },
    ],
  };
  const automatic = automaticProductSeo(rivets, true);

  it("generates the description from the copy, the variants or the code", () => {
    expect(automatic).toEqual({
      description:
        "NÝTY TRHACÍ ISO 15983/A2. Průměr: 3–6,4 mm. Délka: 6–40 mm. Materiál: nerez A2. Na výběr 2 varianty. Kód produktu: 10733700.",
      title: "NÝTY TRHACÍ ISO 15983/A2",
    });
    expect(
      automaticProductSeo({ ...rivets, paragraphs: ["Technický popis"] }, true).description,
    ).toBe(
      "NÝTY TRHACÍ ISO 15983/A2. Technický popis. Průměr: 3–6,4 mm. Délka: 6–40 mm. Materiál: nerez A2. Na výběr 2 varianty. Kód produktu: 10733700.",
    );
    expect(automaticProductSeo({ ...rivets, variants: [] }, true).description).toBe(
      "NÝTY TRHACÍ ISO 15983/A2. Materiál: nerez A2. Kód produktu: 10733700.",
    );
    expect(automaticProductSeo({ ...rivets, shortDescription: "Krátký" }, false).description).toBe(
      "Krátký",
    );
  });

  it("names the threads of nuts and cuts a long text after a word", () => {
    const nuts = {
      ...rivets,
      name: "MATICE DIN 934/A4",
      variants: ["M3", "M 10"].map((size) => ({
        id: size,
        label: `matice ${size}`,
        parameters: [],
      })),
    };
    expect(automaticProductSeo(nuts, true).description).toContain(
      "Závit: M3–M10. Materiál: nerez A4.",
    );
    const long = automaticProductSeo(
      { ...rivets, paragraphs: ["popis ".repeat(60)] },
      true,
    ).description;
    expect(long.length).toBeLessThanOrEqual(160);
    expect(long).toMatch(/popis…$/u);
  });

  it("gives each category its own text and names a bare standard or grade by the category above", () => {
    const parents = ["Nerezový spojovací materiál", "Šrouby s válcovou hlavou"];
    const seo = (category: Partial<Parameters<typeof automaticCategorySeo>[0]>, akros = true) =>
      automaticCategorySeo(
        { children: [], name: "Závlačky", parents, ...category },
        akros,
        "Obchod",
      );
    expect(seo({ name: "A2", parents: [...parents, "DIN 84"] })).toEqual({
      description:
        "Šrouby s válcovou hlavou DIN 84 A2 v e-shopu AKROS. Sortiment: Nerezový spojovací materiál. Ceny a skladová dostupnost online.",
      title: "Šrouby s válcovou hlavou DIN 84 A2",
    });
    expect(seo({ children: ["DIN 94", "ISO 1234"] }).description).toMatch(
      /^Závlačky v e-shopu AKROS: DIN 94, ISO 1234\./u,
    );
    const description = "Závlačky z nerezové oceli pro zajištění čepů a matic proti uvolnění.";
    expect(seo({ description }).description).toBe(description);
    expect(seo({ description }, false)).toEqual({ description, title: "Závlačky" });
    expect(seo({}, false).description).toBe("Obchod");
  });

  // Names, trails and headings of the live shop; `before` is the title this generator gave without the heading.
  it.each([
    {
      before: "Šrouby s válcovou hlavou DIN 84 A2",
      category: {
        heading: "DIN 84 - A2 - Nerezové šrouby válcová hlava s drážkou",
        name: "A2",
        parents: ["Šrouby s válcovou hlavou", "DIN 84"],
      },
      title: "DIN 84 - A2 - Nerezové šrouby válcová hlava s drážkou",
    },
    {
      before: "Matice",
      category: { heading: "Nerezové matice", name: "Matice", parents: [] },
      title: "Nerezové matice",
    },
    {
      before: "Materiál 1.4404",
      category: {
        heading: "Materiál 1.4404",
        name: "Materiál 1.4404",
        parents: ["Plechy", "Plechy leštěné IIId+F"],
      },
      title: "Plechy leštěné IIId+F Materiál 1.4404",
    },
    {
      before: "Šestihranné matice DIN 439 B DIN 439 B levý závit A2",
      category: {
        name: "A2",
        parents: ["Šestihranné matice", "DIN 439 B", "DIN 439 B levý závit"],
      },
      title: "Šestihranné matice DIN 439 B levý závit A2",
    },
    {
      // The live heading of this A2 category names A4, so it is not used.
      before: "Šrouby se šestihrannou hlavou DIN 933 SZ A2",
      category: {
        heading: "DIN 933 SZ nerez A4 - Šroub šestihranná hlava s drážkou, celý závit",
        name: "A2",
        parents: ["Šrouby se šestihrannou hlavou", "DIN 933 SZ"],
      },
      title: "Šrouby se šestihrannou hlavou DIN 933 SZ A2",
    },
  ])("titles the category titled '$before' as '$title'", ({ category, title }) => {
    const seo = automaticCategorySeo({ children: [], ...category }, true, "Obchod");
    expect(seo.title).toBe(title);
    expect(seo.description.startsWith(`${title} v e-shopu AKROS`)).toBe(true);
    expect(seo.description.length).toBeLessThanOrEqual(160);
    expect(automaticCategorySeo({ children: [], ...category }, false, "Obchod").title).toBe(
      category.name,
    );
  });

  it("lets each manual value win until it is cleared", () => {
    expect(effectiveSeo({ seoDescription: "", seoTitle: "Vlastní" }, automatic)).toEqual({
      ...automatic,
      title: "Vlastní",
    });
    expect(effectiveSeo({ seoDescription: " ", seoTitle: "" }, automatic)).toEqual(automatic);
  });
});
