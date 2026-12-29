import { staffDirectories } from '@app/shared-contracts/staff-addresses';
import type { ProductListQuery } from './products-api.ts';
import { SORTS } from './select-items.ts';
import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import {
  CatalogCategoryIdSchema,
  PriceGroupIdReferenceSchema,
  ProductIdReferenceSchema,
  VariantIdReferenceSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { Option, Schema } from 'effect';
import { useMemo } from 'react';
import type { PriceListTarget, ProductRecord } from '../../../../../shared/apis/records.ts';
import type { ProductsPage } from './products-table.tsx';

// A deep link may select a stored record, never a draft, authority, permission or return URL.
const parameter = Schema.optionalKey(Schema.String);
const queryFields = Schema.Struct({
  archived: parameter,
  category: parameter,
  categoryId: Schema.optionalKey(CatalogCategoryIdSchema),
  create: parameter,
  guide: parameter,
  imported: parameter,
  itemsPage: parameter,
  itemsSize: parameter,
  itemsSort: parameter,
  lowStock: parameter,
  page: parameter,
  priceListId: Schema.optionalKey(PriceGroupIdReferenceSchema),
  priceListSearch: parameter,
  productId: Schema.optionalKey(ProductIdReferenceSchema),
  productRevision: parameter,
  products: parameter,
  q: parameter,
  size: parameter,
  sort: parameter,
  state: parameter,
  tab: parameter,
  tag: parameter,
  variantId: Schema.optionalKey(VariantIdReferenceSchema),
});
const searchSchema = queryFields.pipe(Schema.fromURLSearchParams, Schema.toCodecJson);
export type CatalogQuery = typeof queryFields.Type;
type Change = Partial<Record<keyof CatalogQuery, string | null | undefined>>;
export const catalogSearch = (search: string): CatalogQuery =>
  Option.getOrElse(Schema.decodeOption(searchSchema)(search), () => ({}));
const numberFromUrl = Schema.NumberFromString.check(
  Schema.isInt(),
  Schema.isBetween({ maximum: 1_000_000, minimum: 1 }),
);
const positive = (text: string | undefined) =>
  text === undefined ? undefined : Option.getOrUndefined(Schema.decodeOption(numberFromUrl)(text));
export const pageOf = (query: CatalogQuery, sizes: readonly number[], detail = false): ProductsPage => {
  const size = positive(detail ? query.itemsSize : query.size);
  return {
    pageIndex: (positive(detail ? query.itemsPage : query.page) ?? 1) - 1,
    pageSize: size !== undefined && sizes.includes(size) ? size : (sizes[0] ?? 50),
  };
};
export const boundedPage = (page: ProductsPage, count: number): ProductsPage => ({
  ...page,
  pageIndex: Math.min(page.pageIndex, Math.max(0, Math.ceil(count / page.pageSize) - 1)),
});
export const pageChange = ({ pageIndex, pageSize }: ProductsPage, detail = false): Change => {
  const page = pageIndex === 0 ? undefined : String(pageIndex + 1);
  return detail ? { itemsPage: page, itemsSize: String(pageSize) } : { page, size: String(pageSize) };
};

/** Only allowlisted query fields cross navigation boundaries. Identifiers remain opaque, including leading zeroes. */
export const catalogHref = (path: string, query: CatalogQuery, change: Change = {}) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries({ ...query, ...change })) {
    if (value !== null && value !== undefined && value !== '') {
      params.set(name, value);
    }
  }
  return params.size === 0 ? path : `${path}?${params.toString()}`;
};

export const useCatalogUrl = () => {
  const { language } = useModernI18n();
  const navigate = useNavigate();
  const path = useRouterState({ select: ({ location }) => location.pathname });
  const search = useRouterState({ select: ({ location }) => location.searchStr });
  const query = useMemo(() => catalogSearch(search), [search]);
  const go = (href: string, replace = false) => {
    void navigate({ href, replace, resetScroll: false });
  };
  const update = (change: Change, replace = false) => go(catalogHref(path, query, change), replace);
  const directory = (name: keyof typeof staffDirectories) => `/${language ?? 'cs'}${staffDirectories[name]}`;
  return { directory, go, path, query, update };
};
export type CatalogUrl = ReturnType<typeof useCatalogUrl>;

export const directorySizes = [50, 100, 200];
export const memberSizes = [25, 50];
const ProductDetailTabSchema = Schema.Literals([
  'detail',
  'variants',
  'priceLists',
  'eshop',
  'content',
  'markets',
  'prices',
  'movements',
]);
/** The tabs of the product editor, owned by the page so the active tab survives a product reload. */
export type ProductDetailTab = typeof ProductDetailTabSchema.Type;
export const isProductDetailTab = Schema.is(ProductDetailTabSchema);

const isPriceListId = Schema.is(PriceGroupIdReferenceSchema.check(Schema.isUUID()));
export const productTab = (
  { priceListId, tab }: CatalogQuery,
  variantId: string | undefined,
  product: ProductRecord,
): ProductDetailTab => {
  const imported = product.importedVia === 'symmy';
  if (isProductDetailTab(tab) && (tab !== 'priceLists' || imported)) {
    return tab;
  }
  if (variantId === undefined) {
    return 'detail';
  }
  // The variant editor requires a local price. The read-only comparison also shows a linked SKU without one.
  if (
    imported &&
    isPriceListId(priceListId) &&
    product.variants?.some(
      (variant) =>
        variant.id === variantId &&
        variant.catalogVariantId !== undefined &&
        variant.priceMinor === undefined &&
        variant.active !== false,
    ) === true
  ) {
    return 'priceLists';
  }
  return 'variants';
};

/** A product detail can have its own price-list query. Keep the product directory filters separate,
 * and rebuild the return destination from known fields only, never from a caller-supplied path. */
export const productDirectorySearch = (query: CatalogQuery) =>
  catalogHref(
    '',
    {},
    {
      archived: query.archived,
      category: query.category,
      categoryId: query.categoryId,
      imported: query.imported,
      lowStock: query.lowStock,
      page: query.page,
      q: query.q,
      size: query.size,
      sort: query.sort,
      tag: query.tag,
    },
  );

/** Keep the comparison selection and both pages separate from the product's own variant and tabs. */
const priceListSearch = (query: CatalogQuery) =>
  catalogHref(
    '',
    {},
    {
      guide: query.guide,
      itemsPage: query.itemsPage,
      itemsSize: query.itemsSize,
      itemsSort: query.itemsSort,
      page: query.page,
      productId: query.productId,
      q: query.q,
      size: query.size,
      sort: query.sort,
      state: query.state,
      variantId: query.variantId,
    },
  );

export const priceListEntryHref = (url: CatalogUrl, listId: string, target: PriceListTarget) =>
  catalogHref(
    `${url.directory('products')}/${encodeURIComponent(target.productId)}`,
    {},
    {
      priceListId: listId,
      priceListSearch: priceListSearch(url.query),
      variantId: target.variantId,
    },
  );

export const productBackDestination = ({ directory, query }: CatalogUrl) =>
  isPriceListId(query.priceListId)
    ? {
        href: `${directory('priceLists')}/${query.priceListId}${priceListSearch(catalogSearch(query.priceListSearch ?? ''))}`,
        label: 'priceLists.backToDetail',
      }
    : {
        href: `${directory('products')}${productDirectorySearch(catalogSearch(query.products ?? ''))}`,
        label: 'detail.back',
      };

export const productDirectoryQuery = (query: CatalogQuery): ProductListQuery => {
  const { pageIndex, pageSize } = pageOf(query, directorySizes);
  const category = query.category?.trim() ?? '';
  return {
    archived: query.archived === '1',
    category: query.categoryId === undefined && category !== '' ? category : null,
    categoryId: query.categoryId ?? null,
    limit: pageSize,
    lowStockOnly: query.lowStock === '1',
    offset: pageIndex * pageSize,
    search: query.q ?? '',
    sort: SORTS.find((item) => item === query.sort) ?? null,
    symmyOnly: query.imported === '1',
    taggedIds: null,
  };
};
