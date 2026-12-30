import type { StorefrontSuggestionSchema } from "@app/merchandise-storefront-contracts/storefront-records";
import { normalizeCatalogSearchTerm } from "@/lib/product-variant-search";

type Suggestion = typeof StorefrontSuggestionSchema.Encoded;

/** The fold of merchandise's stored search texts (`storefront_search_text`), stated apart from the shop's own. */
export const foldedText = (...fields: readonly string[]) =>
  fields
    .map((field) =>
      field
        .normalize("NFD")
        .replaceAll(/\p{Mn}/gu, "")
        .toLowerCase()
        .replaceAll(/(?<digit>\d)\s*[x×]\s*(?=\d)/gu, "$<digit>x")
        .replaceAll(/\b(?<standard>din|iso|csn)\s+(?=\d)/gu, "$<standard>"),
    )
    .join("\u001F");

export interface FixtureVariant {
  readonly id: string;
  readonly name: string;
  readonly priceMinor?: number;
  readonly sku: string;
  readonly text?: string;
}
export interface FixtureProduct {
  readonly catalogProductId?: string;
  readonly catalogVariantId?: string;
  readonly hasPhoto?: boolean;
  readonly id: string;
  readonly name: string;
  readonly priceMinor?: number;
  readonly sku: string;
  readonly slug?: string;
  readonly text?: string;
  readonly variants?: readonly FixtureVariant[];
}

const variantRow = (variant: FixtureVariant): Suggestion["variants"][number] => {
  const net = variant.priceMinor ?? 100;
  return [
    variant.id,
    variant.name,
    variant.sku,
    foldedText(variant.name, variant.sku, variant.text ?? ""),
    "IN_STOCK",
    20,
    Math.round(net * 1.21),
    net,
    net,
    "ks",
    null,
    null,
    null,
    null,
    null,
  ];
};

/** One product of merchandise's `mode: "suggestions"` answer. */
export const suggestionRow = (product: FixtureProduct): Suggestion => {
  const net = product.priceMinor ?? 100;
  const gross = Math.round(net * 1.21);
  const variants = (product.variants ?? []).map(variantRow);
  return {
    hasPhoto: product.hasPhoto ?? true,
    nameKey: normalizeCatalogSearchTerm(product.name),
    product: {
      availability: "IN_STOCK",
      ...(product.catalogProductId !== undefined && { catalogProductId: product.catalogProductId }),
      ...(product.catalogVariantId !== undefined && { catalogVariantId: product.catalogVariantId }),
      currentPriceMinor: net,
      gallery: ["/akros/products/product-02.jpg"],
      grossPriceMinor: gross,
      id: product.id,
      name: product.name,
      sku: product.sku,
      slug: product.slug ?? product.id,
      stockOnHand: 20,
      stockTracked: true,
      unit: "ks",
      variantSummary: {
        count: variants.length,
        firstOrderableQuantity: variants.length > 0 ? 1 : null,
        minGrossPriceMinor: variants.length > 0 ? gross : null,
        stockOnHand: 20,
        units: ["ks"],
      },
      vatRate: 21,
    },
    skuKey: product.sku.trim().toLowerCase(),
    text: foldedText(product.name, product.sku, product.text ?? ""),
    variants,
  };
};
