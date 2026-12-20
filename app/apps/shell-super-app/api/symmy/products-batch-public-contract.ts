import { encodeSymmyGtinCandidate } from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyProductHintKind, SymmyProductRows } from '@app/symmy-integration/symmy-internal-contracts';
import { DateTime, Effect } from 'effect';
import type { Types } from 'effect';

import type { SymmyProductsBatchRequest } from './products-batch-request-contract.ts';

type Product = SymmyProductsBatchRequest['products'][number];
type Variant = Product['variants'][number];
type Price = NonNullable<Variant['prices']>[number];
type Text = NonNullable<Variant['localized']>[number];

/** A localized text with no name and no description states a language and nothing else, so it writes nothing. */
const hasText = ({ description, name }: Text): boolean => description !== undefined || name !== undefined;

/**
 * The public fields no Symmy intent writes. A field is reported when the body names it, so nothing a client sent is
 * dropped without a trace: the owner admission turns the group into an unsupported branch of the product item.
 */
const unsupportedGroups = ({ localized, variants }: Product): readonly SymmyProductHintKind[] =>
  (localized ?? []).length > 0 || variants.some((variant) => (variant.localized ?? []).some((text) => !hasText(text)))
    ? ['DescriptiveHint']
    : [];

type PriceRow = SymmyProductRows[number]['variants'][number]['prices'][number];
type VariantRow = SymmyProductRows[number]['variants'][number];
type ProductRow = SymmyProductRows[number];

const mapPrice = (price: Price): PriceRow => {
  const mapped: Types.Mutable<PriceRow> = { amount: price.amount, currencyCode: price.currencyCode };
  if (price.amountWithVat !== undefined) {
    mapped.amountWithVat = price.amountWithVat;
  }
  if (price.effectiveFrom !== undefined) {
    mapped.effectiveFrom = DateTime.formatIso(price.effectiveFrom);
  }
  if (price.priceGroupCode !== undefined) {
    mapped.priceGroupCode = price.priceGroupCode;
  }
  return mapped;
};

const mapVariant = Effect.fn('SymmyProductsBatch.mapVariant')(function* mapVariant(variant: Variant) {
  const mapped: Types.Mutable<VariantRow> = {
    identifier: { type: 'sku', value: variant.sku },
    localized: (variant.localized ?? []).filter(hasText),
    prices: (variant.prices ?? []).map(mapPrice),
  };
  if (variant.lifecycle !== undefined) {
    mapped.lifecycle = variant.lifecycle;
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
    identifier: { type: 'sku', value: product.sku },
    name: product.name,
    unsupported: unsupportedGroups(product),
    variants: [yield* mapVariant(initial), ...(yield* Effect.forEach(further, mapVariant, { concurrency: 1 }))],
  };
  if (product.description !== undefined) {
    mapped.description = product.description;
  }
  if (product.categories !== undefined) {
    mapped.categories = product.categories;
  }
  if (product.images !== undefined) {
    mapped.images = product.images;
  }
  if (product.internalDescription !== undefined) {
    mapped.internalDescription = product.internalDescription;
  }
  if (product.shortDescription !== undefined) {
    mapped.shortDescription = product.shortDescription;
  }
  if (product.unit !== undefined) {
    mapped.unit = product.unit;
  }
  if (product.vatRate !== undefined) {
    mapped.vatRate = product.vatRate;
  }
  if (product.visibleIn !== undefined) {
    mapped.visibleIn = product.visibleIn;
  }
  if (product.volumeUnit !== undefined) {
    mapped.volumeUnit = product.volumeUnit;
  }
  if (product.warrantyMonths !== undefined) {
    mapped.warrantyMonths = product.warrantyMonths;
  }
  if (product.lifecycle !== undefined) {
    mapped.lifecycle = product.lifecycle;
  }
  return mapped;
});

/**
 * The public products as the owner admission receives them. The route never sends a reason, an evidence
 * reference, an identity, a source fact or a version: the route enrollment and the admission derive those.
 * The variants keep the order of the body; for a product Catalog already holds, Catalog says which one is initial.
 */
export const mapSymmyProductsBatchRequest = Effect.fn('SymmyProductsBatch.mapRequest')(function* mapRequest({
  products,
}: SymmyProductsBatchRequest) {
  const [first, ...rest] = products;
  const rows: SymmyProductRows = [
    yield* mapProduct(first),
    ...(yield* Effect.forEach(rest, mapProduct, { concurrency: 1 })),
  ];
  return rows;
});
