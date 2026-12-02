import type {
  CatalogProductInventoryBasis,
  CatalogProductInventoryItem,
} from '@app/catalog-selection-contracts/catalog-product-inventory';
import { representationResourceKey } from '@app/core-runtime/search/representations/contracts';
import { callAnswer } from '@app/core-runtime/sdk';
import { Array as Arr, Effect, Option } from 'effect';

import { traverseProductInventory } from './product-inventory.ts';
import { productTitleProjectionUnavailable } from './product-title-catalog-source.ts';
import type { ProductTitleCatalogSource } from './product-title-catalog-source.ts';

export type ProductTitleTuple = readonly [productId: string, sourceRevision: string, title: string];

const readCurrentTitle = Effect.fn('CommerceSearch.observeCurrentProductTitle')(function* readCurrentTitle(
  source: ProductTitleCatalogSource,
  item: CatalogProductInventoryItem,
  languageTag: string,
) {
  const { currentRevision, productRef } = item;
  const detail = callAnswer(yield* source.product({ locale: languageTag, productRef }));
  if (
    Option.isNone(detail) ||
    representationResourceKey(detail.value.product.productRef) !== representationResourceKey(productRef) ||
    detail.value.product.revision < currentRevision ||
    detail.value.product.lifecycle !== 'ACTIVE'
  ) {
    return yield* productTitleProjectionUnavailable('Catalog Product no longer matches the observed active inventory');
  }
  const { localized, product } = detail.value;
  if (localized.kind === 'MISSING_TRANSLATION') {
    if (localized.requestedLocale !== languageTag) {
      return yield* productTitleProjectionUnavailable('Catalog Product answered for a different language');
    }
    return Option.none();
  }
  if (localized.locale !== languageTag) {
    return yield* productTitleProjectionUnavailable('Catalog Product answered for a different language');
  }
  const title = localized.name.trim();
  if (title.length === 0) {
    return Option.none();
  }
  return Option.some([productRef.resourceId, String(product.revision), title] satisfies ProductTitleTuple);
});

export const observeProductTitles = Effect.fn('CommerceSearch.observeProductTitles')(function* observeProductTitles(
  source: ProductTitleCatalogSource,
  tenantId: string,
  languageTag: string,
) {
  const inventory = yield* traverseProductInventory(tenantId, source.inventory);
  if (inventory.kind === 'partial') {
    return yield* productTitleProjectionUnavailable(`Catalog Product inventory is incomplete: ${inventory.reason}`);
  }
  const titles = yield* Effect.forEach(inventory.active, (item) => readCurrentTitle(source, item, languageTag), {
    concurrency: 4,
  });
  return { epoch: inventory.basis.epoch, tuples: Arr.getSomes(titles) };
});

export const confirmProductInventoryEpoch = Effect.fn('CommerceSearch.confirmProductInventoryEpoch')(
  function* confirmProductInventoryEpoch(
    source: Pick<ProductTitleCatalogSource, 'inventory'>,
    basis: Pick<CatalogProductInventoryBasis, 'epoch' | 'tenantId'>,
  ) {
    const root = callAnswer(yield* source.inventory({ kind: 'root', limit: 1 }));
    if (
      Option.isNone(root) ||
      root.value.kind !== 'page' ||
      root.value.interval.kind !== 'root' ||
      root.value.basis.tenantId !== basis.tenantId ||
      root.value.basis.epoch !== basis.epoch
    ) {
      return yield* productTitleProjectionUnavailable(
        'Catalog Product identity or lifecycle changed during projection rebuild',
      );
    }
    return yield* Effect.void;
  },
);
