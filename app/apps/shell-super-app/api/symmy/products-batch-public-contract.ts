import { ProductCategoryRefSchema } from '@app/catalog-selection-contracts/resources/product-category';
import { encodeSymmyGtinCandidate } from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyProductHintKind, SymmyProductRows } from '@app/symmy-integration/symmy-internal-contracts';
import { DateTime, Effect } from 'effect';
import type { Types } from 'effect';

import { symmyOwnerRef } from './owner-ref.ts';
import { symmyOwnerUnitBasis } from './price-request-fields.ts';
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
      filled(product.localized) ||
        product.sku !== undefined ||
        product.gtin !== undefined ||
        variants.some(({ localized, sku }) => sku !== undefined || (localized ?? []).some((text) => !hasText(text))),
    ],
    [
      'ClassificationHint',
      product.productTypeId !== undefined ||
        product.brand !== undefined ||
        product.manufacturer !== undefined ||
        filled(product.relationships) ||
        filled(product.sizeIds),
    ],
  ];
  return groups.flatMap(([kind, supplied]) => (supplied ? [kind] : []));
};

type PriceRow = SymmyProductRows[number]['variants'][number]['prices'][number];
type VariantRow = SymmyProductRows[number]['variants'][number];
type ProductRow = SymmyProductRows[number];

const mapPrice = (price: Price, tenantId: string): PriceRow => {
  const mapped: Types.Mutable<PriceRow> = { amount: price.amount, currencyCode: price.currencyCode };
  const { commercialScope } = price;
  if (commercialScope !== undefined) {
    mapped.commercialScope = commercialScope;
  }
  if (price.effectiveFrom !== undefined) {
    mapped.effectiveFrom = DateTime.formatIso(price.effectiveFrom);
  }
  if (price.priceGroupCode !== undefined) {
    mapped.priceGroupCode = price.priceGroupCode;
  }
  if (price.unitBasis !== undefined) {
    mapped.unitBasis = symmyOwnerUnitBasis(price.unitBasis, tenantId);
  }
  return mapped;
};

const mapVariant = Effect.fn('SymmyProductsBatch.mapVariant')(function* mapVariant(variant: Variant, tenantId: string) {
  const mapped: Types.Mutable<VariantRow> = {
    localized: (variant.localized ?? []).filter(hasText),
    prices: (variant.prices ?? []).map((price) => mapPrice(price, tenantId)),
  };
  if (variant.identifier !== undefined) {
    mapped.identifier = variant.identifier;
  }
  if (variant.gtin !== undefined) {
    mapped.gtin = {
      candidateJson: yield* encodeSymmyGtinCandidate(variant.gtin.code),
      effectiveAt: DateTime.formatIso(variant.gtin.effectiveAt),
    };
  }
  return mapped;
});

const mapProduct = Effect.fn('SymmyProductsBatch.mapProduct')(function* mapProduct(product: Product, tenantId: string) {
  const [initial, ...further] = product.variants;
  const mapped: Types.Mutable<ProductRow> = {
    name: product.name,
    unsupported: unsupportedGroups(product),
    variants: [
      yield* mapVariant(initial, tenantId),
      ...(yield* Effect.forEach(further, (variant) => mapVariant(variant, tenantId), { concurrency: 1 })),
    ],
  };
  if (product.categoryIds !== undefined) {
    mapped.categories = product.categoryIds.map((categoryId) =>
      symmyOwnerRef(ProductCategoryRefSchema, tenantId, categoryId),
    );
  }
  if (product.description !== undefined) {
    mapped.description = product.description;
  }
  if (product.identifier !== undefined) {
    mapped.identifier = product.identifier;
  }
  if (product.lifecycle !== undefined) {
    mapped.lifecycle = product.lifecycle;
  }
  return mapped;
});

/**
 * The public products as the owner admission receives them. The route never sends a reason, an evidence
 * reference, an identity, a source fact or a version: the route enrollment and the admission derive those.
 * The first variant stays first, because it is the initial variant created with the product. Every reference
 * is built from the sent id and the tenant of the admitted route.
 */
export const mapSymmyProductsBatchRequest = Effect.fn('SymmyProductsBatch.mapRequest')(function* mapRequest(
  { products }: SymmyProductsBatchRequest,
  tenantId: string,
) {
  const [first, ...rest] = products;
  const rows: SymmyProductRows = [
    yield* mapProduct(first, tenantId),
    ...(yield* Effect.forEach(rest, (product) => mapProduct(product, tenantId), { concurrency: 1 })),
  ];
  return rows;
});
