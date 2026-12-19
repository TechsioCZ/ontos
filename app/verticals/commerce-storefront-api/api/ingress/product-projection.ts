/**
 * The public answers of the anonymous Product routes, mapped field by field from the owner views. Catalog states no
 * visibility: only what Assortment named as disclosable is ever projected. Each answer names the owners of its own
 * components and states its own notices.
 */
import type { CustomerProductDetailResponse } from '@app/catalog-customer-product-contracts/customer-product-detail';
import type { CustomerProductSummary } from '@app/catalog-customer-product-contracts/customer-product-page';
import type { AvailabilityConsumerResponse } from '@app/availability-contracts/current-availability-values';
import { Effect, Match, Option } from 'effect';
import type { Mac } from 'effect/crypto';
import { storefrontNotice } from '@app/commerce-storefront-api-contracts';
import { STOREFRONT_OWNER_CAPABILITIES } from '@app/commerce-storefront-api-contracts/provenance';
import { isInformationalShortage, mapAvailabilityDecision } from './owner-outcome-mapping.ts';
import type { PricedPurchase, PurchasedPack } from './product-price.ts';
import { publicVariantAxisValueKey } from './variant-axis-key.ts';
import type {
  StorefrontProduct,
  StorefrontProductAvailability,
  StorefrontProductVariantAvailabilityResponse,
  StorefrontProductVariantPriceResponse,
  StorefrontProductsDetailResponse,
  StorefrontProductsListResponse,
  StorefrontVariantAxis,
  StorefrontVariantAxisValueItem,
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
  readonly packageOption?: PurchasedPack | undefined;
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
  const { packageOption, productId, quantity, unitId, variantId } = question;
  const exact = {
    authority: 'INFORMATIONAL_ONLY' as const,
    quantity,
    reservationProof: 'NOT_PROVIDED' as const,
    unitId,
    variantId,
  };
  const asked = packageOption === undefined ? exact : { ...exact, packageOptionId: packageOption.packageDefinitionId };
  const decision = answer.pipe(
    Option.map(({ currentDecision }) => currentDecision),
    Option.filter(
      (current) =>
        current.selection.productRef.resourceId === productId &&
        current.selection.variantRef.resourceId === variantId &&
        current.selection.packageOption?.optionRef.resourceId === packageOption?.packageDefinitionId &&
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
  const stated = { ...asked, evaluatedAt: decision.evaluatedAt, outcome };
  return isInformationalShortage(decision) ? { ...stated, informationalOutcome: 'UNAVAILABLE' } : stated;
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

type CatalogAxis = NonNullable<CustomerProductDetailResponse['variantAxes']>[number];
type CatalogAxisItem = CatalogAxis['values'][number]['items'][number];

/** One axis value item, field by field; a label is passed on only where Catalog gave one. */
const projectAxisItem = (item: CatalogAxisItem): StorefrontVariantAxisValueItem =>
  Match.value(item).pipe(
    Match.discriminatorsExhaustive('kind')({
      CONTROLLED: ({ label, valueId }) =>
        label === undefined
          ? { kind: 'controlled' as const, valueId }
          : { kind: 'controlled' as const, label, valueId },
      MEASUREMENT: ({ amount, unitId, unitLabel }) =>
        unitLabel === undefined
          ? { amount, kind: 'measurement' as const, unitId }
          : { amount, kind: 'measurement' as const, unitId, unitLabel },
      SPECIAL: ({ state }) => ({ kind: 'special' as const, state }),
    }),
  );

/** A listed pack as the storefront names it; the content revision the owners are asked with stays at the edge. */
const listedPack = ({
  name,
  packageDefinitionId,
  unitId,
  unitLabel,
}: NonNullable<CustomerProductDetailResponse['variants'][number]['packageOptions']>[number]) => {
  const identified = { packageOptionId: packageDefinitionId };
  const listed = name === undefined ? identified : { ...identified, name };
  const unit = unitId === undefined ? listed : { ...listed, unitId };
  return unitLabel === undefined ? unit : { ...unit, unitLabel };
};

const projectVariant = (
  { name, packageOptions, unitId, unitLabel, variantId }: CustomerProductDetailResponse['variants'][number],
  axisValues?: readonly { readonly axisId: string; readonly key: string }[],
) => {
  const listed = { variantId };
  const named = name === undefined ? listed : { ...listed, name };
  const unit = unitId === undefined ? named : { ...named, unitId };
  const labelled = unitLabel === undefined ? unit : { ...unit, unitLabel };
  const packed =
    packageOptions === undefined ? labelled : { ...labelled, packageOptions: packageOptions.map(listedPack) };
  return axisValues === undefined ? packed : { ...packed, axisValues };
};

/**
 * The public answer of a Product detail. Where Catalog states Variant Axes, each value's Catalog key is replaced by its
 * public key under `keyring`, which is read only then; Catalog's own key never leaves the edge.
 */
export const projectProductDetail = Effect.fn('ProductProjection.detail')(function* projectProductDetail<E, R>(
  view: CustomerProductDetailResponse,
  keyring: Effect.Effect<Mac.Key, E, R>,
  tenantId: string,
): Effect.fn.Return<StorefrontProductsDetailResponse, E, R | Mac.Mac> {
  const detail = {
    ...projectProduct(view),
    channel: 'B2C' as const,
    provenance: {
      product: STOREFRONT_OWNER_CAPABILITIES.product,
      visibility: STOREFRONT_OWNER_CAPABILITIES.visibility,
    },
    visibilityContext: 'PUBLIC' as const,
  };
  const { variantAxes } = view;
  if (variantAxes === undefined) {
    return { ...detail, variants: view.variants.map((variant) => projectVariant(variant)) };
  }
  const key = yield* keyring;
  const { productId } = view;
  // Each value's public key is derived once; a Variant's value is always one its axis names (the owner contract).
  const derived = new Map<string, string>();
  const publicKey = Effect.fnUntraced(function* publicKey(axisId: string, catalogKey: string) {
    const entry = `${axisId} ${catalogKey}`;
    const known = derived.get(entry);
    if (known !== undefined) {
      return known;
    }
    const made = yield* publicVariantAxisValueKey(key, { axisId, catalogKey, productId, tenantId });
    derived.set(entry, made);
    return made;
  });
  const projectValue = Effect.fnUntraced(function* projectValue(
    axisId: string,
    { items, key: catalogKey }: CatalogAxis['values'][number],
  ) {
    return { items: items.map(projectAxisItem), key: yield* publicKey(axisId, catalogKey) };
  });
  const projectAxis = Effect.fnUntraced(function* projectAxis({ axisId, label, values }: CatalogAxis) {
    const projected = yield* Effect.forEach(values, (value) => projectValue(axisId, value), { concurrency: 1 });
    const axis: StorefrontVariantAxis = { axisId, values: projected };
    return label === undefined ? axis : { ...axis, label };
  });
  const keyedVariant = Effect.fnUntraced(function* keyedVariant(
    variant: CustomerProductDetailResponse['variants'][number],
  ) {
    const { axisValues } = variant;
    if (axisValues === undefined) {
      return projectVariant(variant);
    }
    const keyed = yield* Effect.forEach(
      axisValues,
      ({ axisId, key: catalogKey }) =>
        publicKey(axisId, catalogKey).pipe(Effect.map((valueKey) => ({ axisId, key: valueKey }))),
      { concurrency: 1 },
    );
    return projectVariant(variant, keyed);
  });
  const axes = yield* Effect.forEach(variantAxes, projectAxis, { concurrency: 1 });
  const variants = yield* Effect.forEach(view.variants, keyedVariant, { concurrency: 1 });
  return { ...detail, variantAxes: axes, variants } satisfies StorefrontProductsDetailResponse;
});
