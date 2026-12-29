import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { isDemoStorefrontRoute } from '@app/commerce-storefront-api-contracts/demo-storefront-groups';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  customerAction,
  customerRead,
  guestOrCustomerAction,
  guestOrCustomerRead,
  publicRead,
} from '../../api/ingress/channel-gateway.ts';
import {
  requestOwnerAttempts,
  CONTENT_VISIBILITY_BATCH_BUDGET,
  LISTING_STOCK_OWNER_ATTEMPTS,
  PRODUCT_SCAN_PAGE_BUDGET,
  STOREFRONT_MARKETS_BUDGET,
  channelRouteKeys,
  channelRouteOwnerAttempts,
  channelRoutes,
  formOf,
} from '../../api/ingress/channel-routes.ts';

/*
 * The edge's route table is read from the HttpApi definition (ADR-0037, decision 1; audit T2-7): Channels, owner
 * operations and form are stated once, in the endpoint annotations, and the table holds no value of its own but the
 * owner attempt budgets. These tests pin what the table answered while it was written by hand, so deriving it changed
 * nothing, and what the handlers may be made for.
 */

const { endpoints: definedEndpoints, gaps } = readStorefrontEndpoints(StorefrontApi);
// Demo divergence: the demo groups are held by their own tests.
const endpoints = definedEndpoints.filter(({ operationId }) => !isDemoStorefrontRoute(operationId));
const routeKeys = channelRouteKeys.filter((routeKey) => !isDemoStorefrontRoute(routeKey));

const load = () => Effect.void;

/** The route of an operation of the definition, as the table keys it. */
const routeOf = (operationId: string) => {
  const routeKey = channelRouteKeys.find((key) => key === operationId);
  expect(routeKey, operationId).toBeDefined();
  return channelRoutes[routeKey ?? 'context.read'];
};

const keysOfForm = (form: string) => routeKeys.filter((routeKey) => channelRoutes[routeKey].form === form).toSorted();

describe('the route table the edge reads from the definition', () => {
  it('bounds page disclosure separately from Market context', () => {
    expect(requestOwnerAttempts('context.read', 49)).toBe(2);
    for (const route of ['contents.list', 'contents.read', 'products.detail'] as const) {
      expect(requestOwnerAttempts(route, 100)).toBe(51);
      expect(requestOwnerAttempts(route, 48)).toBe(48);
    }
    expect(requestOwnerAttempts('contents.read', 6)).toBe(6);
  });
  it('holds exactly the operations of the definition, each fully stated', () => {
    expect(gaps).toStrictEqual([]);
    expect(endpoints).toHaveLength(92);
    expect([...routeKeys].toSorted()).toStrictEqual(endpoints.map(({ operationId }) => operationId).toSorted());
  });

  it.each(endpoints)('takes the Channels and owner operations of $operationId from its annotations', (endpoint) => {
    const route = routeOf(endpoint.operationId);
    expect(route.channels).toStrictEqual(endpoint.annotations.audience.channels);
    expect(route.ownerCalls).toStrictEqual(endpoint.annotations.ownerOperations);
    expect(route.channels.length).toBeGreaterThan(0);
    expect(route.ownerCalls.length).toBeGreaterThan(0);
  });

  it('handles a guest read as a public read, a customer read as a read and every other method as a change', () => {
    // A question (ADR-0037, decision 8, proposed) is a guest read sent as POST; the table marks it, and only it.
    expect(keysOfForm('publicRead')).toStrictEqual([
      'contents.article-image',
      'contents.changes',
      'contents.list',
      'contents.product-read',
      'contents.read',
      'contents.variant-read',
      'context.read',
      'customer-enrollment-detail.read',
      'markets.list',
      'portal-account.addresses',
      'portal-account.consent',
      'portal-account.enrollment',
      'portal-account.prices',
      'portal-account.profile',
      'portal-account.session',
      'products.availability',
      'products.b2b-availability',
      'products.b2b-detail',
      'products.b2b-price',
      'products.detail',
      'products.list',
      'products.price',
      'search.full',
      'search.list',
      'search.preview',
      'search.suggestions',
    ]);
    for (const { method, operationId } of endpoints) {
      const { body, form } = routeOf(operationId);
      expect(method === 'GET' || body === 'question', operationId).toBe(
        form !== 'customerAction' && form !== 'publicAction' && form !== 'guestOrCustomerAction',
      );
      expect(body === 'question', operationId).toBe(method === 'POST' && form === 'publicRead');
    }
    expect(keysOfForm('publicAction')).toStrictEqual([
      'customer-enrollments.start',
      'portal-account-changes.address-book',
      'portal-account-changes.consent',
      'portal-account-changes.email-verification',
      'portal-account-changes.email-verification-request',
      'portal-account-changes.enrollment-restart',
      'portal-account-changes.enrollment-resumption',
      'portal-account-changes.password',
      'portal-account-changes.password-reset',
      'portal-account-changes.password-reset-request',
      'portal-account-changes.profile',
      'portal-account-changes.sign-in',
      'portal-account-changes.sign-out',
    ]);
    expect(keysOfForm('customerAction')).toHaveLength(23);
    expect(keysOfForm('customerRead')).toContain('invoices.list');
    expect(keysOfForm('customerRead')).toHaveLength(16);
    // The Cart: a signed-in customer or a visitor, one request each (ADR-0037, amendment of 19 December 2026).
    expect(keysOfForm('guestOrCustomerRead')).toStrictEqual([
      'carts.checkout-entry',
      'carts.read',
      'checkout.read',
      'checkout.submission',
    ]);
    expect(keysOfForm('guestOrCustomerAction')).toStrictEqual([
      'cart-changes.add',
      'cart-changes.change',
      'cart-changes.confirm-price',
      'cart-changes.remove',
      'cart-changes.repeat-order',
      'cart-changes.set-choice',
      'cart-changes.transfer',
      'checkout-changes.consent-price',
      'checkout-changes.review',
      'checkout-changes.submit',
    ]);
  });

  it('keeps the owner attempt budgets it states: one per owner call, except the routes that ask an owner again', () => {
    const listingCalls = channelRoutes['search.list'].ownerCalls;
    const pricedListingRepeats = [
      'commerce.customer-context.api.issue-storefront-discovery-proof',
      'commerce.search.api.storefront-product-search',
    ];
    expect(listingCalls.filter((call) => pricedListingRepeats.includes(call))).toStrictEqual(pricedListingRepeats);
    // A priced and stocked listing asks every owner once, Availability included, and the proof and Search again; a
    // priced listing that asks no stock needs no Availability.
    const stockOnly = 'commerce.availability.api.current-availability-set';
    expect(listingCalls).toContain(stockOnly);
    const budgeted = new Map<string, number>([
      // A Cart route asks Catalog, Assortment and Availability once for each of at most 20 occurrences of its candidate, and a signed-in customer enters once at each of four owners, and at Promotion for a Voucher choice (with the workload's confirmation). A candidate that holds a Voucher choice is priced twice, TAX stating the GROSS basis between the two hops, which is one more owner and one more attempt of Pricing.
      ['cart-changes.add', 26 + 3 * 19 + 2],
      // A versioned change also asks the Cart whether it already recorded the very request (#1973).
      ['cart-changes.change', 27 + 3 * 19 + 2],
      ['cart-changes.confirm-price', 27 + 3 * 19 + 2],
      ['cart-changes.remove', 27 + 3 * 19 + 2],
      // A choice also asks Promotion which Voucher a typed code identifies, and the visitor's context is issued for it; a signed-in customer's typed code enters Promotion for the read candidate, then for the changed one.
      ['cart-changes.set-choice', 28 + 3 * 19 + 4],
      // A repeat reads the Order, resolves its lines with the Cart, collects the owner evidence and records the Cart's answer.
      ['cart-changes.repeat-order', 23 + 3 * 19 + 3],
      // A transfer reads both Carts as the first read does and issues a context for each side.
      ['cart-changes.transfer', 26 + 3 * 19 + 5],
      ['carts.checkout-entry', 24 + 3 * 19 + 2],
      ['carts.read', 24 + 3 * 19 + 2],
      // Checkout rests on the verified Cart read and then asks the Cart's one `checkout` Action; a submission first reads
      // the Cart on its scope alone, to tell the named open Cart from a closed one (E33 #2168–#2171).
      ['checkout-changes.consent-price', 25 + 3 * 19 + 2],
      ['checkout-changes.review', 25 + 3 * 19 + 2],
      ['checkout-changes.submit', 25 + 3 * 19 + 5],
      ['checkout.read', 25 + 3 * 19 + 2],
      ['contents.article-image', 3 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['contents.changes', 2 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['contents.list', 11],
      ['contents.product-read', 11],
      ['contents.read', 11],
      ['contents.variant-read', 6 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['markets.list', 2 + STOREFRONT_MARKETS_BUDGET],
      ['me.read', 2],
      ['products.detail', 12],
      ['products.list', 2 + PRODUCT_SCAN_PAGE_BUDGET * 12],
      ['search.list', listingCalls.length + pricedListingRepeats.length],
    ]);
    for (const routeKey of channelRouteKeys) {
      expect(channelRouteOwnerAttempts(routeKey), routeKey).toBe(
        budgeted.get(routeKey) ?? channelRoutes[routeKey].ownerCalls.length,
      );
    }
    expect(channelRouteOwnerAttempts('products.list')).toBe(50);
    expect(channelRouteOwnerAttempts('search.list')).toBe(9);
    expect(channelRouteOwnerAttempts('search.list') - LISTING_STOCK_OWNER_ATTEMPTS).toBe(
      listingCalls.filter((call) => call !== stockOnly).length + pricedListingRepeats.length,
    );
  });
});

describe('the handlers of a route', () => {
  it('are refused, as the handlers are built, for Channels other than the definition states for their route', () => {
    expect(() => publicRead({ channels: ['B2C', 'B2B'], routeKey: 'products.list' }, load)).toThrow();
    expect(() => customerRead({ channels: ['B2C'], routeKey: 'me.read' }, load)).toThrow();
    expect(() => customerAction({ channels: ['B2B'], routeKey: 'retail-address-book.add' }, load)).toThrow();
    expect(() => guestOrCustomerRead({ channels: ['B2C'], routeKey: 'carts.read' }, load)).toThrow();
  });

  it('are made for the form the definition gives their route', () => {
    expect(() => publicRead({ channels: ['B2C'], routeKey: 'products.list' }, load)).not.toThrow();
    expect(() => customerRead({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, load)).not.toThrow();
    expect(() => customerAction({ channels: ['B2C'], routeKey: 'retail-address-book.add' }, load)).not.toThrow();
    expect(() => guestOrCustomerRead({ channels: ['B2C', 'B2B'], routeKey: 'carts.read' }, load)).not.toThrow();
    expect(() => guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.add' }, load)).not.toThrow();
  });

  it('are refused, as the handlers are built, for a route of another form', () => {
    // `GET` routes are public or customer reads; the compiler tells them from changes, and this tells them from each other.
    expect(() => publicRead({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, load)).toThrow();
    expect(() => customerRead({ channels: ['B2C'], routeKey: 'products.list' }, load)).toThrow();
    // A `POST` may be a question, so the compiler admits it to a public read; only a question's own route is one.
    expect(() => publicRead({ channels: ['B2C'], routeKey: 'retail-address-book.add' }, load)).toThrow();
    expect(() => publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.list' }, load)).not.toThrow();
    // The Cart takes neither the customer's nor the visitor's form alone.
    expect(() => customerRead({ channels: ['B2C', 'B2B'], routeKey: 'carts.read' }, load)).toThrow();
    expect(() => customerAction({ channels: ['B2C', 'B2B'], routeKey: 'cart-changes.add' }, load)).toThrow();
    // @ts-expect-error A read route is not a change.
    expect(() => guestOrCustomerAction({ channels: ['B2C', 'B2B'], routeKey: 'carts.read' }, load)).toThrow();
  });

  it('are not made for a change by a read wrapper, nor for a read by the change wrapper (compile time)', () => {
    // @ts-expect-error A change route is not a read.
    expect(() => publicRead({ channels: ['B2C'], routeKey: 'retail-address-book.update' }, load)).toThrow();
    // @ts-expect-error A read route is not a change.
    expect(() => customerAction({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, load)).toThrow();
  });
});

describe('the form of a route by its actors', () => {
  const guestRead = Object.values(endpoints).find(
    ({ annotations, method }) => method === 'GET' && annotations.audience.actors.every((actor) => actor === 'guest'),
  );
  const asActors = (actors: readonly ('b2b' | 'guest' | 'retail')[]) => {
    if (guestRead === undefined) {
      throw new Error('The definition has no guest read');
    }
    return {
      ...guestRead,
      annotations: { ...guestRead.annotations, audience: { ...guestRead.annotations.audience, actors } },
    };
  };

  it('serves a route for guests alone with the storefront credential', () => {
    expect(formOf(asActors(['guest']))).toBe('publicRead');
  });

  it('serves a route for a customer alone with a proven session', () => {
    expect(formOf(asActors(['retail', 'b2b']))).toBe('customerRead');
  });

  it('serves a route that names a guest beside a customer in the Guest-or-customer form, never the customer form alone', () => {
    expect(formOf(asActors(['guest', 'retail']))).toBe('guestOrCustomerRead');
    expect(formOf(asActors(['guest', 'b2b', 'retail']))).toBe('guestOrCustomerRead');
    expect(formOf({ ...asActors(['guest', 'retail']), method: 'POST' })).toBe('guestOrCustomerAction');
    expect(formOf({ ...asActors(['guest', 'retail']), method: 'DELETE' })).toBe('guestOrCustomerAction');
  });
});
