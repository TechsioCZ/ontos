/**
 * The filters the customer builds by clicking: this module only changes the question, never an answer. Equal
 * selections give equal filters, and a removed last value leaves no empty key behind.
 */
import type {
  StorefrontSearchFilters,
  StorefrontSearchFacetKey,
  StorefrontSearchFacetValue,
} from '@app/storefront-foundation/render/view';
import { Match, Option } from 'effect';

type AttributeFilter = NonNullable<StorefrontSearchFilters['attributes']>[number];
type AttributeValue = Exclude<StorefrontSearchFacetValue, { readonly kind: 'brand' | 'category' }>;

/** The filters an empty selection leaves: a mutable shape the builder fills key by key. */
interface FilterBuilder {
  attributes?: readonly AttributeFilter[];
  brandIds?: NonNullable<StorefrontSearchFilters['brandIds']>;
  categoryIds?: NonNullable<StorefrontSearchFilters['categoryIds']>;
  price?: NonNullable<StorefrontSearchFilters['price']>;
  stock?: NonNullable<StorefrontSearchFilters['stock']>;
}

/** The attribute value of a facet value, or none when the value names a category or a brand. */
const attributeValueOf = (value: StorefrontSearchFacetValue): AttributeValue | undefined =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: () => Option.none(),
      category: () => Option.none(),
      controlled: Option.some,
      measurement: Option.some,
      special: Option.some,
      text: Option.some,
    }),
    Option.getOrUndefined,
  );

/** The exact value a facet value states: a measured value compares by its unit and amount, whatever its spelling. */
const valueKeyOf = (value: StorefrontSearchFacetValue): string =>
  Match.value(value).pipe(
    Match.discriminatorsExhaustive('kind')({
      brand: ({ brandId }) => `brand:${brandId}`,
      category: ({ categoryId }) => `category:${categoryId}`,
      controlled: ({ valueId }) => `controlled:${valueId}`,
      measurement: ({ amount, unitId }) => `measurement:${unitId}:${amount}`,
      special: ({ state }) => `special:${state}`,
      text: ({ text }) => `text:${text}`,
    }),
  );

const attributesOf = (filters: StorefrontSearchFilters): readonly AttributeFilter[] => filters.attributes ?? [];

/** Drops what selects nothing, so two equal selections compare equal and an emptied key disappears. */
const withoutEmpty = (filters: StorefrontSearchFilters): StorefrontSearchFilters => {
  const attributes = attributesOf(filters).filter(
    (entry) => entry.range !== undefined || (entry.values?.length ?? 0) > 0,
  );
  const brandIds = filters.brandIds ?? [];
  const categoryIds = filters.categoryIds ?? [];
  const next: FilterBuilder = {};
  if (attributes.length > 0) {
    next.attributes = attributes;
  }
  if (brandIds.length > 0) {
    next.brandIds = brandIds;
  }
  if (categoryIds.length > 0) {
    next.categoryIds = categoryIds;
  }
  if (filters.price !== undefined) {
    next.price = filters.price;
  }
  if (filters.stock !== undefined) {
    next.stock = filters.stock;
  }
  return next;
};

export const toggleInStock = ({ stock, ...rest }: StorefrontSearchFilters): StorefrontSearchFilters =>
  stock?.inStock === true ? rest : { ...rest, stock: { inStock: true } };

/** Appends a value at the end when it is missing, removes it when it is selected. */
const toggled = <Item>(items: readonly Item[], item: Item): readonly Item[] =>
  items.includes(item) ? items.filter((existing) => existing !== item) : [...items, item];

export const isValueSelected = (
  filters: StorefrontSearchFilters,
  key: StorefrontSearchFacetKey,
  value: StorefrontSearchFacetValue,
): boolean =>
  Match.value(key).pipe(
    Match.discriminatorsExhaustive('kind')({
      attribute: ({ attributeId }) => {
        const attributeValue = attributeValueOf(value);
        return (
          attributeValue !== undefined &&
          attributesOf(filters).some(
            (entry) =>
              entry.attributeId === attributeId &&
              (entry.values ?? []).some((existing) => valueKeyOf(existing) === valueKeyOf(attributeValue)),
          )
        );
      },
      brand: () => value.kind === 'brand' && (filters.brandIds ?? []).includes(value.brandId),
      category: () => value.kind === 'category' && (filters.categoryIds ?? []).includes(value.categoryId),
    }),
  );

/** One entry per attribute: its values in click order, and a removed last value removes the entry. */
const toggledAttribute = (
  attributes: readonly AttributeFilter[],
  attributeId: string,
  value: AttributeValue,
): readonly AttributeFilter[] => {
  const values = attributes.find((entry) => entry.attributeId === attributeId)?.values ?? [];
  const next = values.some((existing) => valueKeyOf(existing) === valueKeyOf(value))
    ? values.filter((existing) => valueKeyOf(existing) !== valueKeyOf(value))
    : [...values, value];
  const others = attributes.filter((entry) => entry.attributeId !== attributeId);
  return next.length === 0 ? others : [...others, { attributeId, values: next }];
};

export const toggleValue = (
  filters: StorefrontSearchFilters,
  key: StorefrontSearchFacetKey,
  value: StorefrontSearchFacetValue,
): StorefrontSearchFilters =>
  Match.value(key).pipe(
    Match.discriminatorsExhaustive('kind')({
      attribute: ({ attributeId }) => {
        const attributeValue = attributeValueOf(value);
        return attributeValue === undefined
          ? filters
          : withoutEmpty({
              ...filters,
              attributes: toggledAttribute(attributesOf(filters), attributeId, attributeValue),
            });
      },
      brand: () =>
        value.kind === 'brand'
          ? withoutEmpty({ ...filters, brandIds: toggled(filters.brandIds ?? [], value.brandId) })
          : filters,
      category: () =>
        value.kind === 'category'
          ? withoutEmpty({ ...filters, categoryIds: toggled(filters.categoryIds ?? [], value.categoryId) })
          : filters,
    }),
  );

/** Sets or removes the range entry of one attribute; a range selects the attribute on its own. */
export const withRange = (
  filters: StorefrontSearchFilters,
  attributeId: string,
  range?: { readonly max?: string; readonly min?: string; readonly unitId: string },
): StorefrontSearchFilters => {
  const others = attributesOf(filters).filter((entry) => entry.attributeId !== attributeId);
  return withoutEmpty({
    ...filters,
    attributes: range === undefined ? others : [...others, { attributeId, range }],
  });
};
