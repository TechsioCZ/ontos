import { useModernI18n } from '@modern-js/plugin-i18n/runtime';
import { useNavigate, useRouterState } from '@modern-js/plugin-tanstack/runtime';
import {
  CatalogCategoryIdSchema,
  ProductIdSchema,
  VariantIdSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { Option, Schema } from 'effect';
import { useMemo } from 'react';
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
  productId: Schema.optionalKey(ProductIdSchema),
  productRevision: parameter,
  products: parameter,
  q: parameter,
  size: parameter,
  sort: parameter,
  state: parameter,
  tab: parameter,
  tag: parameter,
  variantId: Schema.optionalKey(VariantIdSchema),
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
  return { go, path, query, root: `/${language ?? 'cs'}/provoz`, update };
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

export const productTab = (
  name: string | undefined,
  variantId: string | undefined,
  imported: boolean,
): ProductDetailTab => {
  if (isProductDetailTab(name) && (name !== 'priceLists' || imported)) {
    return name;
  }
  return variantId === undefined ? 'detail' : 'variants';
};
