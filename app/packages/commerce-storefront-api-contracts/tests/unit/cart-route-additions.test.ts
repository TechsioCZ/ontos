import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { readStorefrontEndpoints } from '../../src/annotations.ts';
import {
  StorefrontCartAddRequestSchema,
  StorefrontCartChoiceRequestSchema,
  StorefrontCartLineChangeRequestSchema,
  StorefrontCartPriceConfirmationRequestSchema,
  StorefrontCartQuerySchema,
} from '../../src/carts.ts';
import { StorefrontHeldCounterpartyPermissionSchema } from '../../src/counterparty-access-grant.ts';
import { StorefrontApi } from '../../src/storefront-api.ts';

/*
 * The Cart routes of E29 (#1974): the five that shipped first are pinned exactly (method, path, form of the request),
 * and everything later is an addition of the interface owner (ADR-0037), never a change of one of them.
 */

const published = readStorefrontEndpoints(StorefrontApi).endpoints;
const routeOf = (operationId: string) => published.find((endpoint) => endpoint.operationId === operationId);
const marketId = '10000000-0000-4000-8000-000000000001';
const id = '3f2c1b4a-0d5e-4f6a-8b7c-9d0e1f2a3b4c';

describe('the Cart routes', () => {
  it('keeps the five first routes exactly as they were released', () => {
    expect(
      [
        'carts.read',
        'cart-changes.add',
        'cart-changes.change',
        'cart-changes.remove',
        'cart-changes.confirm-price',
      ].map((operationId) => [operationId, routeOf(operationId)?.method, routeOf(operationId)?.path]),
    ).toStrictEqual([
      ['carts.read', 'GET', '/storefront/v1/carts/current'],
      ['cart-changes.add', 'POST', '/storefront/v1/carts/current/lines'],
      ['cart-changes.change', 'PATCH', '/storefront/v1/carts/current/lines/:lineId'],
      ['cart-changes.remove', 'DELETE', '/storefront/v1/carts/current/lines/:lineId'],
      ['cart-changes.confirm-price', 'POST', '/storefront/v1/carts/current/price-confirmation'],
    ]);
    // The requests of those routes still decode what a storefront sent before, and still refuse the same.
    expect(Schema.is(StorefrontCartQuerySchema)({ marketId })).toBe(true);
    expect(Schema.is(StorefrontCartQuerySchema)({ marketId, subject: id })).toBe(true);
    expect(
      Schema.is(StorefrontCartAddRequestSchema)({
        additions: [{ productId: id, quantity: { amount: '2', unitId: id }, variantId: id }],
      }),
    ).toBe(true);
    expect(Schema.is(StorefrontCartLineChangeRequestSchema)({})).toBe(false);
    expect(Schema.is(StorefrontCartLineChangeRequestSchema)({ quantity: { amount: '3', unitId: id } })).toBe(true);
    expect(Schema.is(StorefrontCartPriceConfirmationRequestSchema)({ termsRef: 'pricing:terms:x' })).toBe(true);
  });

  it('adds the choice and Checkout entry routes beside them, each with its own owner operations', () => {
    expect(routeOf('cart-changes.set-choice')).toMatchObject({
      method: 'POST',
      path: '/storefront/v1/carts/current/choices',
    });
    expect(routeOf('carts.checkout-entry')).toMatchObject({
      method: 'GET',
      path: '/storefront/v1/carts/current/checkout-entry',
    });
    const entry = routeOf('cart-changes.set-choice');
    expect(entry?.annotations.ownerOperations).toContain('commerce.cart.change-cart-choice');
    expect(entry?.annotations.ownerOperations).toContain('commerce.cart.api.verify-purchase-candidate');
  });

  it('names a Voucher by its owner identity and a clearing by its slot only', () => {
    const accepts = Schema.is(StorefrontCartChoiceRequestSchema);
    expect(accepts({ kind: 'SET_CART_VOUCHER', voucherId: id })).toBe(true);
    expect(accepts({ kind: 'SET_PRODUCT_VOUCHER', lineId: id, voucherId: id })).toBe(true);
    expect(accepts({ kind: 'CLEAR_SHIPPING_VOUCHER' })).toBe(true);
    expect(accepts({ kind: 'SET_PAYMENT_TERM', paymentTermId: id })).toBe(true);
    // a typed code is no identity
    expect(accepts({ kind: 'SET_CART_VOUCHER', voucherId: 'SPRING-2027' })).toBe(false);
  });

  it('states counterparty.cart.read to its holder without making it grantable or invitable', () => {
    expect(Schema.is(StorefrontHeldCounterpartyPermissionSchema)('counterparty.cart.read')).toBe(true);
    expect(Schema.is(StorefrontHeldCounterpartyPermissionSchema)('counterparty.profile.read')).toBe(true);
    expect(Schema.is(StorefrontHeldCounterpartyPermissionSchema)('counterparty.unknown')).toBe(false);
  });
});
