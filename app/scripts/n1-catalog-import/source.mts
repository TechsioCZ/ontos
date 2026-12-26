import { Effect } from 'effect';
import { RecordsRequestSchema, RecordsResponseSchema } from '../../verticals/merchandise/shared/apis/records.ts';
import { fail } from './owner.mts';
import type { Owners } from './owner.mts';

type Page = typeof RecordsResponseSchema.Encoded;
export type SourceProduct = Page['products'][number];
export type Category = Pick<
  NonNullable<Page['categories']>[number],
  'id' | 'name' | 'parentId' | 'position' | 'published' | 'localized'
> & { readonly slug?: string };
export const categoryIds = (row: SourceProduct) => [
  ...new Set([row.categoryId ?? `label:${row.category}`, ...(row.additionalCategoryIds ?? [])]),
];
export const forms = (row: SourceProduct) => {
  const variants = row.variantRecords ?? [];
  if (variants.length === 0) {
    return [{ ...row, key: `single:${row.id}`, priceMinor: row.currentPriceMinor }];
  }
  return variants
    .filter((item) => item.active)
    .map((item) => ({ ...item, key: `variant:${item.id}`, unit: item.unit ?? row.unit }));
};
export type Form = ReturnType<typeof forms>[number];

const offersFor = (api: Owners, first: Page, marketId: string) =>
  Effect.gen(function* offers() {
    const market = first.markets?.find((item) => item.marketId === marketId);
    if (!market || market.currency !== api.currency || Number(market.exchangeRate) !== 1) {
      return yield* fail('Expected the base Merchandise market.');
    }
    const total = market.exceptionCounts.offered + market.exceptionCounts.notOffered;
    const exceptions = new Map<string, boolean>();
    while (exceptions.size < total) {
      const answer = yield* api.read(
        'merchandise',
        'records',
        RecordsRequestSchema,
        {
          view: {
            limit: 0,
            marketExceptions: { limit: 250, marketId, offset: exceptions.size },
            ordersLimit: 0,
            totals: [],
          },
        },
        RecordsResponseSchema,
      );
      const entries = answer.marketExceptions;
      if (
        answer.revision !== first.revision ||
        entries?.marketId !== marketId ||
        entries.total !== total ||
        !entries.items.length
      ) {
        return yield* fail('Incomplete market offer snapshot.');
      }
      for (const entry of entries.items) {
        if (exceptions.has(entry.productId)) {
          return yield* fail('Duplicate market exception.');
        }
        exceptions.set(entry.productId, entry.offered);
      }
    }
    return (productId: string) => exceptions.get(productId) ?? market.offerMode === 'WHOLE_CATALOGUE';
  });

const eligible = (row: SourceProduct, offered: (id: string) => boolean) =>
  row.active &&
  row.published !== false &&
  row.storefrontVisibility?.sellable !== false &&
  offered(row.id) &&
  forms(row).length > 0;
const categoriesKnown = (row: SourceProduct, categories: ReadonlyMap<string, Category>) =>
  categoryIds(row).every((key) => categories.has(key));
/** Read the whole company snapshot before dispatching anything. Detail pages may end early on the variant budget. */
export const snapshot = (api: Owners, marketId: string) =>
  Effect.gen(function* snapshotProgram() {
    const products: SourceProduct[] = [];
    const categories = new Map<string, Category>();
    const ids = new Set<string>();
    const skus = new Set<string>();
    const append = (page: Page, offered: (id: string) => boolean) =>
      Effect.gen(function* appendProducts() {
        for (const row of page.products) {
          if (ids.has(row.id) || (row.variantCount ?? row.variants?.length ?? 0) > (row.variantRecords?.length ?? 0)) {
            return yield* fail(`Incomplete detail for ${row.id}.`);
          }
          ids.add(row.id);
          if (!eligible(row, offered)) {
            continue;
          }
          if (row.categoryId === undefined) {
            const key = `label:${row.category}`;
            categories.set(key, { id: key, name: row.category, parentId: null, position: 0 });
          }
          if (!categoriesKnown(row, categories)) {
            return yield* fail(`Missing category for ${row.id}.`);
          }
          const variants = forms(row);

          for (const item of variants) {
            const sku = item.sku.trim().toLowerCase();
            if (
              !sku ||
              skus.has(sku) ||
              !Number.isSafeInteger(item.priceMinor) ||
              item.priceMinor < 0 ||
              (row.stockTracked !== false && item.stockOnHand < 0)
            ) {
              return yield* fail(`Invalid or duplicate SKU, price or stock: ${row.id}.`);
            }
            skus.add(sku);
          }
          products.push(row);
        }
        return yield* Effect.void;
      });
    let revision: number | undefined;
    let total: number | undefined;
    let offset = 0;
    let offered: ((productId: string) => boolean) | undefined;
    while (true) {
      const page = yield* api.read(
        'merchandise',
        'records',
        RecordsRequestSchema,
        {
          view: {
            includeCategories: offset === 0,
            limit: 100,
            markets: offset === 0,
            offset,
            ordersLimit: 0,
            summary: false,
            totals: ['matchingProducts'],
          },
        },
        RecordsResponseSchema,
      );
      if (offset === 0) {
        offered = yield* offersFor(api, page, marketId);
        for (const category of page.categories ?? []) {
          categories.set(category.id, category);
        }
        ({ revision } = page);
        total = page.totalProducts;
      }
      if (!offered || revision !== page.revision || total === undefined || total !== page.totalProducts) {
        return yield* fail('Merchandise snapshot changed or is incomplete.');
      }
      yield* append(page, offered);
      offset += page.products.length;
      if (offset === total) {
        break;
      }
      if (!page.products.length || offset > total || page.productsNextOffset !== offset) {
        return yield* fail('Incomplete Merchandise page.');
      }
    }
    if (!products.length || revision === undefined) {
      return yield* fail('Empty Merchandise snapshot.');
    }
    return { categories, products, revision, total, variants: skus.size };
  });
