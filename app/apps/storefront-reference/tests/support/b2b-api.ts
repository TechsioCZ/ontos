import { json } from '@app/storefront-foundation/testing';
import type { Schema } from 'effect';
import type { SeenRequest } from '@app/storefront-foundation/testing';

/** The one Product, Variant and Unit the scripted B2B Channel of the Storefront API knows. */
export const B2B_PRODUCT = '0198c000-0000-7000-8000-0000000000f1';
export const B2B_VARIANT = '0198c000-0000-7000-8000-0000000000f2';
export const B2B_UNIT = '0198c000-0000-7000-8000-0000000000f3';
/** A Product the scripted API does not disclose. */
export const B2B_HIDDEN_PRODUCT = '0198c000-0000-7000-8000-0000000000f9';

const VISIBILITY = 'commerce.assortment.api.storefront-product-visibility';
const MARKER = '/storefront/v1/b2b-products/';

export interface B2bApiOptions {
  /** The public price states no amount with Tax (the owners did not state one). */
  readonly noTaxInclusive?: boolean;
  /** Every read of the B2B Channel fails as an outage. */
  readonly outage?: boolean;
}

const notFound = json(404, {
  _tag: 'StorefrontNotFoundProblem',
  code: 'PRODUCT_NOT_FOUND_OR_VISIBLE',
  correlationId: 'owner-correlation-1',
  detail: 'Požadovaný produkt nebyl nalezen.',
  messageKey: 'storefront.product.notFound',
  severity: 'error',
  status: 404,
  title: 'product not found or visible',
  type: 'https://ontos.dev/problems/commerce-storefront/product-not-found-or-visible',
});

const outage = json(503, {
  _tag: 'StorefrontUnavailableProblem',
  code: 'PRODUCT_DATA_UNAVAILABLE',
  correlationId: 'owner-correlation-1',
  detail: 'Data produktu teď nelze načíst.',
  messageKey: 'storefront.product.dataUnavailable',
  retryable: true,
  severity: 'error',
  status: 503,
  title: 'product data unavailable',
  type: 'https://ontos.dev/problems/commerce-storefront/product-data-unavailable',
});

const priceBody = (noTaxInclusive: boolean): Schema.Json => {
  const price = {
    amount: '100',
    authority: 'DISPLAY_ONLY',
    currencyCode: 'CZK',
    evaluatedAt: '2026-01-15T10:00:00.000Z',
    outcome: 'PRICED',
    quantity: '1',
    taxBasis: 'PRE_TAX',
    unitId: B2B_UNIT,
    variantId: B2B_VARIANT,
  };
  return {
    channel: 'B2B',
    notices: [],
    price: noTaxInclusive
      ? price
      : { ...price, taxInclusive: { amount: '121', currencyCode: 'CZK', vatRatePercent: '21' } },
    productId: B2B_PRODUCT,
    provenance: { price: 'commerce.pricing.api.public-offer-price', visibility: VISIBILITY },
    visibilityContext: 'PUBLIC',
  };
};

const detailBody = (locale: string) => ({
  channel: 'B2B',
  description: 'Akumulátorová vrtačka.',
  locale,
  name: 'Vrtačka',
  notices: [],
  productId: B2B_PRODUCT,
  provenance: { product: 'commerce.catalog.api.customer-product-detail', visibility: VISIBILITY },
  variants: [{ name: 'Velká', unitId: B2B_UNIT, unitLabel: 'ks', variantId: B2B_VARIANT }],
  visibilityContext: 'PUBLIC',
});

const availabilityBody = {
  availability: {
    authority: 'INFORMATIONAL_ONLY',
    evaluatedAt: '2026-01-15T10:00:00.000Z',
    outcome: 'AVAILABLE',
    quantity: '1',
    reservationProof: 'NOT_PROVIDED',
    unitId: B2B_UNIT,
    variantId: B2B_VARIANT,
  },
  channel: 'B2B',
  notices: [],
  productId: B2B_PRODUCT,
  provenance: {
    availability: 'commerce.availability.api.publication-availability',
    visibility: VISIBILITY,
  },
  visibilityContext: 'PUBLIC',
} as const;

/** What the scripted B2B Channel answers a request of the three B2B product reads; none for any other request. */
export const b2bApiAnswer = (seen: SeenRequest, options: B2bApiOptions = {}): Response | undefined => {
  const at = seen.url.pathname.indexOf(MARKER);
  if (at === -1 || seen.method !== 'GET') {
    return undefined;
  }
  const [product, ...segments] = seen.url.pathname.slice(at + MARKER.length).split('/');
  const rest = segments.length === 0 ? '' : `/${segments.join('/')}`;
  if (options.outage === true) {
    return outage;
  }
  if (product !== B2B_PRODUCT) {
    return notFound;
  }
  if (rest === '') {
    return json(200, detailBody(seen.url.searchParams.get('locale') ?? 'cs-CZ'));
  }
  if (rest === `/variants/${B2B_VARIANT}/price`) {
    return json(200, priceBody(options.noTaxInclusive === true));
  }
  return rest === `/variants/${B2B_VARIANT}/availability` ? json(200, availabilityBody) : notFound;
};
