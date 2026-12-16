import type { VariantRef } from '@app/catalog-selection-contracts/resources/variant';
import { STOREFRONT_PRODUCT_VARIANT_MAXIMUM } from '@app/commerce-storefront-api-contracts/products';
import type { NavigationHint } from '@app/storefront-url-contracts';
import { Effect } from 'effect';

import { DisclosureGate } from '../resolution/disclosure-gate.ts';
import type { OwnerReadRequest } from '../resolution/owner-read-request.ts';
import { ProductFacts } from '../resolution/product-facts.ts';
import { capabilityBlocked, diagnosticOf, disclosedFacts, disclosure, mismatch } from './owner-outcomes.ts';
import { sameIdentity } from './same-identity.ts';
import { canonicalVariantRef } from './target-key.ts';
import type { ProductNavigation, ProductTarget, SafeProduct, TruthfulProduct } from './target-resolution.ts';

/** The Tenant is compared exactly, as the application and the public outcome compare it; only identifiers are folded. */
const lists = (product: TruthfulProduct, tenantId: string, variantRef: VariantRef): boolean =>
  variantRef.tenantId === tenantId &&
  product.variants.some(({ variantId }) => sameIdentity(variantId, variantRef.resourceId));

/** A hint is applied when the Product lists the Variant it names; every other hint, a Package Option's included, is not. */
const hintApplies = (product: TruthfulProduct, tenantId: string, hint: NavigationHint): boolean =>
  hint.kind === 'VARIANT' && lists(product, tenantId, hint.variantRef);

/**
 * The Product page for one target. The gate answers first, so nothing of a Product that is not disclosed - not its
 * Variants, not the verdict on a link - is read or told. What D24 answers has to be the Product asked for, in a language
 * it names the Product in; an exact Variant has to be one it lists.
 */
export const resolveProduct = Effect.fn('StorefrontRouting.resolveProduct')(function* resolveProductPage(
  request: OwnerReadRequest,
  target: ProductTarget,
  navigation: ProductNavigation | undefined,
) {
  const gate = yield* DisclosureGate;
  const products = yield* ProductFacts;
  yield* disclosure('PRODUCT', gate.check({ ...request, target }));
  const product = yield* disclosedFacts('PRODUCT', products.read({ ...request, productRef: target.productRef }));
  // What D24 answers for is the channel the request is in: a Product read for another channel is no answer to this one.
  if (!sameIdentity(product.productId, target.productRef.resourceId) || product.channel !== request.context.channel) {
    return yield* Effect.fail(mismatch());
  }
  const { name } = product;
  if (name === undefined) {
    return yield* Effect.fail({ diagnostic: diagnosticOf('LANGUAGE_MISSING'), outcome: 'LANGUAGE_MISSING' } as const);
  }
  const truthful: TruthfulProduct = { ...product, name };
  const { tenantId } = request.context.application;
  const safe: SafeProduct = { family: 'PRODUCT', name, outcome: 'SAFE', product: truthful, target };
  if (navigation === undefined) {
    return safe;
  }
  if (navigation.kind === 'HINT') {
    const navigationHint = hintApplies(truthful, tenantId, navigation.hint) ? 'APPLIED' : 'NOT_APPLIED';
    return { ...safe, navigationHint } satisfies SafeProduct;
  }
  if (!lists(truthful, tenantId, navigation.selection.variantRef)) {
    if (truthful.variants.length >= STOREFRONT_PRODUCT_VARIANT_MAXIMUM) {
      return yield* Effect.fail(capabilityBlocked('VARIANT_LISTING_LIMIT'));
    }
    return yield* Effect.fail({
      diagnostic: diagnosticOf('INVALID_SELECTION'),
      outcome: 'INVALID_SELECTION',
      target,
    } as const);
  }
  return {
    ...safe,
    selection: { ...navigation.selection, variantRef: canonicalVariantRef(navigation.selection.variantRef) },
  } satisfies SafeProduct;
});
