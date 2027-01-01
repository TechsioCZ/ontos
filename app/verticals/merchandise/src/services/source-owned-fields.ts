import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { Product } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Option, Predicate } from 'effect';

/** Both signs of zero are the same amount of money. */
const amount = (minor: number | undefined) => (minor === 0 ? 0 : minor);

/** The fields a Symmy import owns, in one flat list: as many of the product, then as many of each variant. */
const sourceOwnedFields = (product: Product): readonly unknown[] => [
  product.importedVia,
  product.active,
  product.demoArchive !== undefined,
  product.published,
  product.priceHold,
  product.offSaleBy,
  product.name,
  product.localized,
  product.sourceLocales,
  product.category,
  product.description,
  product.seoDescription,
  product.seoTitle,
  product.unit,
  product.sourceUnit,
  product.sourceUnitOwned,
  product.minimumQuantity,
  product.orderQuantityMode,
  product.discountsExcluded,
  product.sourceOrderMultiple,
  product.packageQuantity,
  product.sourcePackaging,
  Option.getOrUndefined(product.lengthMm ?? Option.none()),
  product.sourceLength,
  Option.getOrUndefined(product.weightGrams ?? Option.none()),
  product.sourceWeight,
  product.sku,
  product.erpCode,
  product.catalogProductId,
  product.catalogVariantId,
  amount(product.currentPriceMinor),
  product.priceTiers,
  product.sourcePriceTiers,
  product.stockTracked,
  product.symmyStock,
  product.images,
  product.imageSrc,
  ...(product.variants ?? []).flatMap((variant) => [
    variant.id,
    variant.sku,
    variant.name,
    variant.localized,
    variant.unit,
    variant.sourceUnit,
    variant.sourceUnitOwned,
    variant.priceTiers,
    variant.sourcePriceTiers,
    amount(variant.priceMinor),
    variant.catalogVariantId,
    variant.minimumQuantity,
    variant.orderQuantityMode,
    variant.discountsExcluded,
    variant.sourceOrderMultiple,
    variant.packageQuantity,
    variant.sourcePackaging,
    variant.lengthMm,
    variant.sourceLength,
    variant.weightGrams,
    variant.sourceWeight,
  ]),
];

/**
 * Whether an import left every field it owns as it was: a replay, which writes nothing. A differing plain value answers
 * at once; otherwise only the lists and records the import built anew are compared by their content.
 */
export const sameSourceOwnedFields = (left: Product, right: Product): boolean => {
  const [fields, others] = [sourceOwnedFields(left), sourceOwnedFields(right)];
  if (fields.length !== others.length) {
    return false;
  }
  const rebuilt: unknown[] = [];
  const replaced: unknown[] = [];
  for (const [index, field] of fields.entries()) {
    const other = others[index];
    if (!Object.is(field, other)) {
      if (!Predicate.isObjectKeyword(field) || !Predicate.isObjectKeyword(other)) {
        return false;
      }
      rebuilt.push(field);
      replaced.push(other);
    }
  }
  return rebuilt.length === 0 || computeCanonicalValueHash(rebuilt) === computeCanonicalValueHash(replaced);
};
