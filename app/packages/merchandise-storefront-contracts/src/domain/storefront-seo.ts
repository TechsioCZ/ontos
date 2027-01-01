// The title and meta description a storefront publishes for a page, computed in one place for the storefront that
// renders them and the admin that shows them.
import { getVariantRangeFilters, variantDimensionNames } from './variant-ranges.ts';
import type { RangeVariant } from './variant-ranges.ts';

// Remove only the feed's known introductory notice, never an entire mixed paragraph.
const quantityPricingNotice =
  /^Limity množstevních slev:\s*nižší cena od \d+ kusů\s+další snížení ceny od \d+ kusů\s+Snížená cena se projeví po vložení zboží do košíku(?:\.(?=\s|$))?\s*/iu;

export const getProductDescriptionParagraphs = (paragraphs: readonly string[]): string[] =>
  paragraphs.flatMap((paragraph) => {
    const text = paragraph.trim().replace(quantityPricingNotice, '').trim();
    return text === '' ? [] : [text];
  });

/** A stored description as the storefront shows it: split on blank lines. */
export const descriptionParagraphsOf = (description: string | undefined): string[] =>
  (description ?? '').split(/\n\s*\n/u).flatMap((part) => {
    const paragraph = part.trim();
    return paragraph === '' ? [] : [paragraph];
  });

export interface DescribedProduct {
  readonly name: string;
  readonly paragraphs: readonly string[];
  /** Used when the product has no paragraphs. */
  readonly shortDescription: string;
  readonly sku: string;
  /** Every variant the product page shows. */
  readonly variants: readonly RangeVariant[];
}

/** The AKROS description of a product: its own copy, else the dimension ranges of its variants. */
export const describeAkrosProduct = ({ name, paragraphs, shortDescription, variants }: DescribedProduct): string[] => {
  const copy = getProductDescriptionParagraphs(paragraphs.length > 0 ? paragraphs : [shortDescription]);
  if (copy.length > 0) {
    return copy;
  }
  const ranges = getVariantRangeFilters({ name }, variants).map(({ bounds, dimension, label, unit }) => {
    const [min, max] = bounds.map((value) => value.toLocaleString('cs-CZ', { maximumFractionDigits: 6 }));
    return dimension === undefined
      ? `${label}: ${min}–${max}`
      : `${variantDimensionNames[dimension]}: ${min}–${max} ${unit}`;
  });
  return ranges.length > 0 ? [`${ranges.join('. ')}.`] : [];
};

export interface PageSeo {
  readonly description: string;
  readonly title: string;
}

/** What the storefront publishes for a product without manual SEO. Only AKROS generates a description. */
export const automaticProductSeo = (product: DescribedProduct, akros: boolean): PageSeo => {
  if (!akros) {
    return { description: product.paragraphs[0] ?? product.shortDescription, title: product.name };
  }
  const [summary = `Kód produktu: ${product.sku}`] = describeAkrosProduct(product);
  return { description: `${product.name}. ${summary}`, title: product.name };
};

/** The AKROS shop's own description, which its pages without another one publish. */
export const AKROS_SHOP_DESCRIPTION =
  'AKROS nabízí nerezový spojovací a hutní materiál. Vyberte si šrouby, matice, vruty, plechy, trubky a tyče pro svůj projekt.';

/** What the storefront publishes for a category without manual SEO. */
export const automaticCategorySeo = (category: { readonly name: string }, shopDescription: string): PageSeo => ({
  description: shopDescription,
  title: category.name,
});

const filledOr = (manual: string | undefined, automatic: string): string => {
  const text = manual?.trim() ?? '';
  return text === '' ? automatic : text;
};

/** Manual SEO wins field by field; an empty field is automatic. */
export const effectiveSeo = (
  manual: { readonly seoDescription?: string | undefined; readonly seoTitle?: string | undefined },
  automatic: PageSeo,
): PageSeo => ({
  description: filledOr(manual.seoDescription, automatic.description),
  title: filledOr(manual.seoTitle, automatic.title),
});
