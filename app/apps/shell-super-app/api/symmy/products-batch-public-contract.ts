import { encodeSymmyGtinCandidate } from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyProductHintKind, SymmyProductRows } from '@app/symmy-integration/symmy-internal-contracts';
import { DateTime, Effect } from 'effect';
import type { Types } from 'effect';

import type { SymmyProductsBatchRequest } from './products-batch-request-contract.ts';

type Product = SymmyProductsBatchRequest['products'][number];
type Variant = Product['variants'][number];
type Price = NonNullable<Variant['prices']>[number];
type Text = NonNullable<Variant['localized']>[number];

const filled = (values: readonly unknown[] | undefined): boolean => values !== undefined && values.length > 0;

/** A localized text with no name and no description states a language and nothing else, so it writes nothing. */
const hasText = ({ description, name }: Text): boolean => description !== undefined || name !== undefined;

/**
 * The public fields no Symmy intent writes, by the group each is reported under. A field is reported when the
 * body names it, so nothing a client sent is dropped without a trace: the owner admission turns each group into
 * an unsupported branch of the product item.
 */
const unsupportedGroups = (product: Product): readonly SymmyProductHintKind[] => {
  const { variants } = product;
  const groups: readonly (readonly [SymmyProductHintKind, boolean])[] = [
    ['AttributeHint', filled(product.attributes) || variants.some(({ attributes }) => filled(attributes))],
    ['MediaHint', filled(product.media)],
    [
      'VariantUpdateHint',
      variants.some(({ lifecycle }) => lifecycle !== undefined && lifecycle !== 'WORK_IN_PROGRESS'),
    ],
    [
      'DescriptiveHint',
      (product.localized ?? []).some((text) => !hasText(text)) ||
        product.sku !== undefined ||
        product.gtin !== undefined ||
        variants.some(({ localized }) => (localized ?? []).some((text) => !hasText(text))),
    ],
    [
      'ClassificationHint',
      product.productType !== undefined ||
        product.brand !== undefined ||
        product.manufacturer !== undefined ||
        filled(product.relationships) ||
        filled(product.sizes),
    ],
  ];
  return groups.flatMap(([kind, supplied]) => (supplied ? [kind] : []));
};

type PriceRow = SymmyProductRows[number]['variants'][number]['prices'][number];
type VariantRow = SymmyProductRows[number]['variants'][number];
type ProductRow = SymmyProductRows[number];

const mapPrice = (price: Price): PriceRow => {
  const mapped: Types.Mutable<PriceRow> = { amount: price.amount, currencyCode: price.currencyCode };
  const { commercialScope } = price;
  if (commercialScope !== undefined) {
    const scope: Types.Mutable<NonNullable<PriceRow['commercialScope']>> = {};
    if (commercialScope.channelRef !== undefined) {
      scope.channelId = commercialScope.channelRef.resourceId;
    }
    if (commercialScope.commerceMarketRef !== undefined) {
      scope.marketId = commercialScope.commerceMarketRef.resourceId;
    }
    if (commercialScope.sellingLegalEntityRef !== undefined) {
      scope.sellingLegalEntityId = commercialScope.sellingLegalEntityRef.resourceId;
    }
    mapped.commercialScope = scope;
  }
  if (price.effectiveFrom !== undefined) {
    mapped.effectiveFrom = DateTime.formatIso(price.effectiveFrom);
  }
  if (price.minimumQuantity !== undefined) {
    mapped.minimumQuantity = price.minimumQuantity;
  }
  if (price.priceGroupCode !== undefined) {
    mapped.priceGroupCode = price.priceGroupCode;
  }
  if (price.unitBasis !== undefined) {
    mapped.unitBasis = price.unitBasis;
  }
  return mapped;
};

const mapVariant = Effect.fn('SymmyProductsBatch.mapVariant')(function* mapVariant(variant: Variant) {
  const mapped: Types.Mutable<VariantRow> = {
    identifier: variant.identifier,
    localized: (variant.localized ?? []).filter(hasText),
    prices: (variant.prices ?? []).map(mapPrice),
  };
  // The ERP item number is the Variant's SKU in Catalog.
  if (variant.sku !== undefined) {
    mapped.sku = variant.sku;
  }
  if (variant.unitCode !== undefined) {
    mapped.unitCode = variant.unitCode;
  }
  if (variant.packaging !== undefined) {
    mapped.salesTerms = variant.packaging;
  }
  if (variant.gtin !== undefined) {
    mapped.gtin = {
      candidateJson: yield* encodeSymmyGtinCandidate(variant.gtin.code),
      effectiveAt: DateTime.formatIso(variant.gtin.effectiveAt),
    };
  }
  return mapped;
});

const mapProduct = Effect.fn('SymmyProductsBatch.mapProduct')(function* mapProduct(product: Product) {
  const [initial, ...further] = product.variants;
  const mapped: Types.Mutable<ProductRow> = {
    identifier: product.identifier,
    name: product.name,
    unsupported: unsupportedGroups(product),
    variants: [
      yield* mapVariant(initial),
      ...(yield* Effect.forEach(further, (variant) => mapVariant(variant), { concurrency: 1 })),
    ],
  };
  if (product.categories !== undefined) {
    mapped.categories = product.categories;
  }
  if (product.description !== undefined) {
    mapped.description = product.description;
  }
  if (product.lifecycle !== undefined) {
    mapped.lifecycle = product.lifecycle;
  }
  if (product.seoDescription !== undefined) {
    mapped.seoDescription = product.seoDescription;
  }
  if (product.seoTitle !== undefined) {
    mapped.seoTitle = product.seoTitle;
  }
  const texts = (product.localized ?? []).filter(hasText);
  if (texts.length > 0) {
    mapped.localized = texts;
  }
  return mapped;
});

/**
 * The public products as the owner admission receives them. The route never sends a reason, an evidence
 * reference, an identity, a source fact or a version: the route enrollment and the admission derive those.
 * The first variant stays first, because it is the initial variant created with the product.
 */
export const mapSymmyProductsBatchRequest = Effect.fn('SymmyProductsBatch.mapRequest')(function* mapRequest({
  products,
}: SymmyProductsBatchRequest) {
  const [first, ...rest] = products;
  const rows: SymmyProductRows = [
    yield* mapProduct(first),
    ...(yield* Effect.forEach(rest, (product) => mapProduct(product), { concurrency: 1 })),
  ];
  return rows;
});
