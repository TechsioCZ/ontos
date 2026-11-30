/**
 * The public answers of the anonymous Product routes, mapped field by field from the Catalog consumer views. Catalog
 * states no visibility: only what Assortment named as disclosable is ever projected.
 */
import type { CustomerProductDetailResponse } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import type {
  StorefrontProduct,
  StorefrontProductsDetailResponse,
  StorefrontProductsListResponse,
} from '@app/commerce-storefront-api-contracts/products';

/** A missing translation is a notice; no other language is substituted. */
const projectProduct = (view: CustomerProductSummary): StorefrontProduct => {
  const { locale, productId } = view;
  if (view.translationStatus === 'MISSING_TRANSLATION') {
    return { locale, notices: [storefrontNotice('PRODUCT_TRANSLATION_MISSING')], productId };
  }
  const { description, name } = view;
  const named = { locale, name, notices: [], productId };
  return description === undefined ? named : { ...named, description };
};

/** One page of Products Assortment named as disclosable, in Catalog's order. `listing` is the same on every page. */
export const projectProductList = (
  disclosable: readonly CustomerProductSummary[],
  nextCursor?: string,
): StorefrontProductsListResponse => {
  const answer: StorefrontProductsListResponse = {
    channel: 'B2C',
    items: disclosable.map(projectProduct),
    listing: 'NOT_EXHAUSTIVE',
    visibilityContext: 'PUBLIC',
  };
  return nextCursor === undefined ? answer : { ...answer, nextCursor };
};

export const projectProductDetail = (view: CustomerProductDetailResponse): StorefrontProductsDetailResponse => ({
  ...projectProduct(view),
  channel: 'B2C',
  variants: view.variants.map(({ variantId }) => ({ variantId })),
  visibilityContext: 'PUBLIC',
});
