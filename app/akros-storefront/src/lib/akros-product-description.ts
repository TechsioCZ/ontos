import { cs } from "@/i18n/cs";
import { cache } from "react";
import { getProductDescriptionParagraphs } from "./product-description";
import { getVariantRangeFilters } from "./product-variant-filters";
import type { CatalogProduct } from "@/ontos/catalog-types";

/** Describe the whole Czech catalog entry, never just a filtered page of variants. */
export const akrosProductDescription = cache((product: CatalogProduct) => {
  const { descriptionParagraphs, variants } = product.detail;
  const paragraphs = getProductDescriptionParagraphs(
    descriptionParagraphs.length ? descriptionParagraphs : [product.description],
  );
  if (paragraphs.length) {
    return paragraphs;
  }
  const ranges = getVariantRangeFilters(product, variants).map(
    ({ bounds, dimension, label, unit }) => {
      const [min, max] = bounds.map((value) =>
        value.toLocaleString("cs-CZ", { maximumFractionDigits: 6 }),
      );
      return dimension === undefined
        ? `${label}: ${min}–${max}`
        : `${cs.variants.dimensions[dimension]}: ${min}–${max} ${unit}`;
    },
  );
  return ranges.length ? [`${ranges.join(". ")}.`] : [];
});
