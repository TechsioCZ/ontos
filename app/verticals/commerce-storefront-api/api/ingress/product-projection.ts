/**
 * The public answers of the anonymous Product routes, mapped field by field from the owner views. Catalog states no
 * visibility: only what Assortment named as disclosable is ever projected. Each answer names the owners of its own
 * components and states its own notices.
 */
import type { CustomerProductDetailResponse } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { AvailabilityConsumerResponse } from '@app/availability-contracts/current-availability-values';
import { Option } from 'effect';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { STOREFRONT_OWNER_CAPABILITIES } from '@app/commerce-storefront-api-contracts/provenance';
import { mapAvailabilityDecision } from './owner-outcome-mapping.ts';
import type { PricedPurchase } from './product-price.ts';
import type {
  StorefrontProduct,
  StorefrontProductAvailability,
  StorefrontProductVariantAvailabilityResponse,
  StorefrontProductVariantPriceResponse,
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

/** The exact purchase one availability question is about. */
export type ProductAvailabilityQuestion = Pick<StorefrontProductAvailability, 'quantity' | 'unitId' | 'variantId'> & {
  readonly productId: string;
};

const availabilityOutcomes = {
  AVAILABILITY_INDETERMINATE: 'INDETERMINATE',
  PRODUCT_NOT_AVAILABLE: 'UNAVAILABLE',
} as const;

/**
 * A conclusion is only Availability's own Current decision about exactly what was asked. No answer, another
 * question's answer, an unverified one or a negative without proof for the exact use is `INDETERMINATE`, never a
 * negative.
 */
export const projectProductAvailability = (
  question: ProductAvailabilityQuestion,
  answer: Option.Option<AvailabilityConsumerResponse>,
): StorefrontProductAvailability => {
  const { productId, quantity, unitId, variantId } = question;
  const asked = {
    authority: 'INFORMATIONAL_ONLY' as const,
    quantity,
    reservationProof: 'NOT_PROVIDED' as const,
    unitId,
    variantId,
  };
  const decision = answer.pipe(
    Option.map(({ currentDecision }) => currentDecision),
    Option.filter(
      (current) =>
        current.selection.productRef.resourceId === productId &&
        current.selection.variantRef.resourceId === variantId &&
        current.quantity.amount === quantity &&
        current.quantity.unitRef.resourceId === unitId &&
        current.useBoundary.kind === 'INFORMATIONAL',
    ),
    Option.getOrUndefined,
  );
  if (decision === undefined) {
    return { ...asked, outcome: 'INDETERMINATE' };
  }
  const component = mapAvailabilityDecision(decision);
  const outcome = component.status === 'RESOLVED' ? decision.outcome : availabilityOutcomes[component.noticeCode];
  return { ...asked, evaluatedAt: decision.evaluatedAt, outcome };
};

const availabilityNotices = {
  AVAILABLE: [],
  INDETERMINATE: [storefrontNotice('AVAILABILITY_INDETERMINATE')],
  UNAVAILABLE: [storefrontNotice('PRODUCT_NOT_AVAILABLE')],
} as const;

const visibleProductAnswer = (productId: string) => ({
  channel: 'B2C' as const,
  productId,
  visibilityContext: 'PUBLIC' as const,
});

/**
 * The availability of a visible Product's exact purchase. Only a conclusion Availability's own decision states is its
 * answer and names it; an unverified one supplies no value and names no owner.
 */
export const projectProductAvailabilityAnswer = (
  productId: string,
  availability: StorefrontProductAvailability,
): StorefrontProductVariantAvailabilityResponse => {
  const { visibility } = STOREFRONT_OWNER_CAPABILITIES;
  const concluded = availability.evaluatedAt !== undefined && availability.outcome !== 'INDETERMINATE';
  return {
    ...visibleProductAnswer(productId),
    availability,
    notices: [...availabilityNotices[availability.outcome]],
    provenance: concluded ? { availability: STOREFRONT_OWNER_CAPABILITIES.availability, visibility } : { visibility },
  };
};

/** The display price of a visible Product's exact purchase; without an amount its notice says why. */
export const projectProductPrice = (
  productId: string,
  { notices, price, suppliedBy }: PricedPurchase,
): StorefrontProductVariantPriceResponse => {
  const { visibility } = STOREFRONT_OWNER_CAPABILITIES;
  return {
    ...visibleProductAnswer(productId),
    notices,
    price,
    provenance: suppliedBy === undefined ? { visibility } : { price: suppliedBy, visibility },
  };
};

export const projectProductDetail = (view: CustomerProductDetailResponse): StorefrontProductsDetailResponse => ({
  ...projectProduct(view),
  channel: 'B2C',
  provenance: {
    product: STOREFRONT_OWNER_CAPABILITIES.product,
    visibility: STOREFRONT_OWNER_CAPABILITIES.visibility,
  },
  variants: view.variants.map(({ name, unitId, unitLabel, variantId }) => {
    const listed = { variantId };
    const named = name === undefined ? listed : { ...listed, name };
    const unit = unitId === undefined ? named : { ...named, unitId };
    return unitLabel === undefined ? unit : { ...unit, unitLabel };
  }),
  visibilityContext: 'PUBLIC',
});
