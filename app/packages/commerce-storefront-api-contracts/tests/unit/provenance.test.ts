import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  STOREFRONT_OWNER_CAPABILITIES,
  StorefrontAvailabilityProvenanceSchema,
  StorefrontPriceProvenanceSchema,
  StorefrontProductProvenanceSchema,
} from '../../src/provenance.ts';
import { readStorefrontEndpoints } from '../../src/annotations.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

const operationsOf = (operationId: string) =>
  readStorefrontEndpoints(StorefrontApi).endpoints.find((endpoint) => endpoint.operationId === operationId)?.annotations
    .ownerOperations ?? [];

describe('Answer provenance', () => {
  it('names only owner operations the route itself calls', () => {
    const { availability, price, priceQuantity, product, visibility } = STOREFRONT_OWNER_CAPABILITIES;
    for (const routeKey of ['products.price', 'retail-product-price.read']) {
      expect(operationsOf(routeKey)).toEqual(expect.arrayContaining([price, priceQuantity, visibility]));
    }
    expect(operationsOf('products.availability')).toEqual(expect.arrayContaining([availability, visibility]));
    expect(operationsOf('products.detail')).toEqual(expect.arrayContaining([product, visibility]));
    expect(operationsOf('products.detail')).not.toEqual(expect.arrayContaining([availability]));
    expect(operationsOf('products.detail')).not.toEqual(expect.arrayContaining([price]));
  });

  it('requires the owners of the facts every Product answer states, and no other owner', () => {
    const base = {
      product: STOREFRONT_OWNER_CAPABILITIES.product,
      visibility: STOREFRONT_OWNER_CAPABILITIES.visibility,
    };
    const accepts = Schema.is(StorefrontProductProvenanceSchema);
    expect(accepts(base)).toBe(true);
    expect(accepts({ product: base.product })).toBe(false);
    expect(accepts({ ...base, product: 'commerce.pricing.api.current-pricing-decision' })).toBe(false);
  });

  it('names the visibility owner and, only when one concluded it, the owner of the availability', () => {
    const accepts = Schema.is(StorefrontAvailabilityProvenanceSchema);
    const { visibility } = STOREFRONT_OWNER_CAPABILITIES;
    expect(accepts({ visibility })).toBe(true);
    expect(accepts({ availability: STOREFRONT_OWNER_CAPABILITIES.availability, visibility })).toBe(true);
    expect(accepts({ availability: STOREFRONT_OWNER_CAPABILITIES.price, visibility })).toBe(false);
  });

  it('names the visibility owner and, only when one stated it, the owner of the price', () => {
    const accepts = Schema.is(StorefrontPriceProvenanceSchema);
    const { visibility } = STOREFRONT_OWNER_CAPABILITIES;
    expect(accepts({ visibility })).toBe(true);
    expect(accepts({ price: STOREFRONT_OWNER_CAPABILITIES.price, visibility })).toBe(true);
    expect(accepts({ price: STOREFRONT_OWNER_CAPABILITIES.availability, visibility })).toBe(false);
  });
});
