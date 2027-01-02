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

/** The dimension ranges of a product's variants, one text each. */
const dimensionRanges = (name: string, variants: readonly RangeVariant[]): string[] =>
  getVariantRangeFilters({ name }, variants).map(({ bounds, dimension, label, unit }) => {
    const [min, max] = bounds.map((value) => value.toLocaleString('cs-CZ', { maximumFractionDigits: 6 }));
    return dimension === undefined
      ? `${label}: ${min}–${max}`
      : `${variantDimensionNames[dimension]}: ${min}–${max} ${unit}`;
  });

const productCopy = ({ paragraphs, shortDescription }: DescribedProduct) =>
  getProductDescriptionParagraphs(paragraphs.length > 0 ? paragraphs : [shortDescription]);

/** The AKROS description of a product: its own copy, else the dimension ranges of its variants. */
export const describeAkrosProduct = (product: DescribedProduct): string[] => {
  const copy = productCopy(product);
  if (copy.length > 0) {
    return copy;
  }
  const ranges = dimensionRanges(product.name, product.variants);
  return ranges.length > 0 ? [`${ranges.join('. ')}.`] : [];
};

export interface PageSeo {
  readonly description: string;
  readonly title: string;
}

/** What a search result shows of a meta description; a longer one is cut there. */
const DESCRIPTION_LENGTH = 160;

const sentence = (text: string) => {
  const line = text.replaceAll(/\s+/gu, ' ').trim();
  return line === '' || /[.!?…]$/u.test(line) ? line : `${line}.`;
};
/** The text cut after a whole word. */
const clipped = (text: string) => {
  if (text.length <= DESCRIPTION_LENGTH) {
    return text;
  }
  const head = text.slice(0, DESCRIPTION_LENGTH);
  const words = head.slice(0, head.lastIndexOf(' ')).replace(/(?<![\s,;:.–-])[\s,;:.–-]+$/u, '');
  return `${words === '' ? head.slice(0, -1) : words}…`;
};
/** The opening text and each further sentence that still fits whole. */
const metaDescription = (opening: string, facts: readonly string[]) => {
  let description = clipped(sentence(opening));
  for (const fact of facts.map(sentence)) {
    if (fact !== '' && description.length + 1 + fact.length <= DESCRIPTION_LENGTH) {
      description = `${description} ${fact}`;
    }
  }
  return description;
};

/** The metric threads of fasteners without a readable dimension range (nuts): "Závit: M3–M10". */
const threadRange = (variants: readonly RangeVariant[]): string[] => {
  const threads = variants.map(
    ({ label }) => /(?<![\p{L}\d])M\s?(?<size>\d+(?:[.,]\d+)?)/u.exec(label)?.groups?.['size'],
  );
  const sizes = threads.flatMap((size) => (size === undefined ? [] : [Number(size.replace(',', '.'))]));
  if (sizes.length === 0 || sizes.length !== variants.length) {
    return [];
  }
  const [min, max] = [Math.min(...sizes), Math.max(...sizes)].map((size) => `M${size.toLocaleString('cs-CZ')}`);
  return [min === max ? `Závit: ${min}` : `Závit: ${min}–${max}`];
};
/** The stainless grade an AKROS name ends its standard with: "DIN 466/A1". */
const stainlessGrade = (name: string): string[] => {
  const grade = /[/\s](?<grade>A[1-5])(?![\p{L}\d])/u.exec(name)?.groups?.['grade'];
  return grade === undefined ? [] : [`Materiál: nerez ${grade}`];
};
const variantCount = (count: number): string[] =>
  count < 2 ? [] : [`Na výběr ${count} ${count < 5 ? 'varianty' : 'variant'}`];

/** What the storefront publishes for a product without its own SEO. Only AKROS generates a description. */
export const automaticProductSeo = (product: DescribedProduct, akros: boolean): PageSeo => {
  const { name, paragraphs, shortDescription, sku, variants } = product;
  if (!akros) {
    return { description: paragraphs[0] ?? shortDescription, title: name };
  }
  const ranges = dimensionRanges(name, variants);
  return {
    description: metaDescription([name, ...productCopy(product)].map(sentence).join(' '), [
      ...(ranges.length > 0 ? ranges : threadRange(variants)),
      ...stainlessGrade(name),
      ...variantCount(variants.length),
      `Kód produktu: ${sku}`,
    ]),
    title: name,
  };
};

/** The AKROS shop's own description, which its pages without another one publish. */
export const AKROS_SHOP_DESCRIPTION =
  'AKROS nabízí nerezový spojovací a hutní materiál. Vyberte si šrouby, matice, vruty, plechy, trubky a tyče pro svůj projekt.';

export interface DescribedCategory {
  /** The names of its published subcategories, in the shop's order. */
  readonly children: readonly string[];
  /** Its short description. */
  readonly description?: string | undefined;
  /** The heading its page shows. */
  readonly heading?: string | undefined;
  readonly name: string;
  /** The names of the categories above it, the main one first. */
  readonly parents: readonly string[];
}

/** The standard, type or steel number a name starts with: "DIN 84", "Typ 310", "Materiál 1.4301". */
const LEADING_CODE = /^(?:(?:AN|DIN|EN|ISO|Typ|Materiál)\s*)+\d[\d.]*/iu;
/** An adjective on its own: "Pružné" below "Podložky". */
const LONE_ADJECTIVE = /^\p{L}+é$/u;
/** "DIN 84", "A2", "Materiál 1.4301" or "Pružné" says nothing without the category above it. */
const isDescriptive = (name: string) =>
  /\p{L}{4,}|\p{Ll}{3,}/u.test(name) && !LEADING_CODE.test(name) && !LONE_ADJECTIVE.test(name);
/** Its name, led by the nearest category above that says what it sells. */
const fullCategoryName = ({ name, parents }: DescribedCategory) => {
  if (isDescriptive(name)) {
    return name;
  }
  const nearest = parents.findLastIndex(isDescriptive);
  if (nearest === -1) {
    return name;
  }
  const names = [...parents.slice(nearest), name];
  return names
    .flatMap((part, index) => {
      // "DIN 439 B" adds nothing before "DIN 439 B levý závit".
      if (names[index + 1]?.startsWith(part) === true) {
        return [];
      }
      return [index > 0 && LONE_ADJECTIVE.test(part) ? part.toLowerCase() : part];
    })
    .join(' ');
};
const compact = (text: string) => text.replaceAll(/[^\p{L}\d]/gu, '').toLowerCase();
/** The page heading says more than the name ("DIN 84 Nerezové šrouby válcová hlava s drážkou"), unless it is another category's. */
const categoryTitle = (category: DescribedCategory) => {
  const heading = category.heading?.replaceAll(/\s+/gu, ' ').trim() ?? '';
  const name = category.name.trim();
  const code = LEADING_CODE.exec(name)?.[0].replace(/^Materiál/iu, '') ?? (isDescriptive(name) ? '' : name);
  const saysMore = /\p{L}{4,}/u.test(heading) && compact(heading) !== compact(name);
  return saysMore && (LONE_ADJECTIVE.test(name) || compact(heading).includes(compact(code)))
    ? heading
    : fullCategoryName(category);
};
/** The names that fit one after another into `length` characters. */
const namesWithin = (names: readonly string[], length: number) => {
  let list = '';
  for (const name of names) {
    const next = list === '' ? name : `${list}, ${name}`;
    if (next.length > length) {
      break;
    }
    list = next;
  }
  return list;
};

/** What the storefront publishes for a category without its own SEO. Only AKROS generates a description. */
export const automaticCategorySeo = (category: DescribedCategory, akros: boolean, shopDescription: string): PageSeo => {
  const own = category.description?.trim() ?? '';
  if (!akros) {
    return { description: own === '' ? shopDescription : own, title: category.name };
  }
  const title = categoryTitle(category);
  const offer = `${title} v e-shopu AKROS`;
  const children = namesWithin(category.children, DESCRIPTION_LENGTH - offer.length - 3);
  const above = category.parents.filter((name) => isDescriptive(name) && !title.startsWith(name));
  const facts = [
    ...(above.length === 0 ? [] : [`Sortiment: ${above.join(', ')}`]),
    'Ceny a skladová dostupnost online',
  ];
  if (own !== '') {
    return { description: metaDescription(own, own.length < 60 ? [offer, ...facts] : []), title };
  }
  return { description: metaDescription(children === '' ? offer : `${offer}: ${children}`, facts), title };
};

const filledOr = (manual: string | undefined, automatic: string): string => {
  const text = manual?.trim() ?? '';
  return text === '' ? automatic : text;
};

/** A stored SEO text (from the ERP or staff) wins field by field; an empty field is automatic. */
export const effectiveSeo = (
  manual: { readonly seoDescription?: string | undefined; readonly seoTitle?: string | undefined },
  automatic: PageSeo,
): PageSeo => ({
  description: filledOr(manual.seoDescription, automatic.description),
  title: filledOr(manual.seoTitle, automatic.title),
});
