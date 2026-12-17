import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { StorefrontApi } from '@app/commerce-storefront-api-contracts/storefront-api';
import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { customerAction, customerRead, publicRead } from '../../api/ingress/channel-gateway.ts';
import {
  requestOwnerAttempts,
  CONTENT_VISIBILITY_BATCH_BUDGET,
  PRODUCT_SCAN_PAGE_BUDGET,
  STOREFRONT_MARKETS_BUDGET,
  channelRouteKeys,
  channelRouteOwnerAttempts,
  channelRoutes,
} from '../../api/ingress/channel-routes.ts';

/*
 * The edge's route table is read from the HttpApi definition (ADR-0037, decision 1; audit T2-7): Channels, owner
 * operations and form are stated once, in the endpoint annotations, and the table holds no value of its own but the
 * owner attempt budgets. These tests pin what the table answered while it was written by hand, so deriving it changed
 * nothing, and what the handlers may be made for.
 */

const { endpoints, gaps } = readStorefrontEndpoints(StorefrontApi);

const load = () => Effect.void;

/** The route of an operation of the definition, as the table keys it. */
const routeOf = (operationId: string) => {
  const routeKey = channelRouteKeys.find((key) => key === operationId);
  expect(routeKey, operationId).toBeDefined();
  return channelRoutes[routeKey ?? 'context.read'];
};

const keysOfForm = (form: string) =>
  channelRouteKeys.filter((routeKey) => channelRoutes[routeKey].form === form).toSorted();

const addressCap = (query: string, configured = 100) =>
  requestOwnerAttempts('host-bindings.resolve', configured, `/addresses?language=cs${query}`);

describe('the route table the edge reads from the definition', () => {
  it('caps address work at two Registry reads and one full Content disclosure per requested language', () => {
    expect(addressCap('')).toBe(7);
    expect(addressCap('&alternates=true')).toBe(47);
    expect(addressCap('&alternates=true', 6)).toBe(6);
    expect(addressCap('&target=alternates=true')).toBe(7);
    expect(requestOwnerAttempts('contents.read', 6, '/contents?alternates=true')).toBe(6);
  });
  it('holds exactly the operations of the definition, each fully stated', () => {
    expect(gaps).toStrictEqual([]);
    expect(endpoints).toHaveLength(57);
    expect([...channelRouteKeys].toSorted()).toStrictEqual(endpoints.map(({ operationId }) => operationId).toSorted());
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
      'contents.changes',
      'contents.list',
      'contents.product-read',
      'contents.read',
      'contents.variant-read',
      'context.read',
      'customer-enrollment-detail.read',
      'host-bindings.read',
      'host-bindings.resolve',
      'markets.list',
      'products.availability',
      'products.detail',
      'products.list',
      'products.price',
      'search.full',
      'search.list',
      'search.suggestions',
    ]);
    for (const { method, operationId } of endpoints) {
      const { body, form } = routeOf(operationId);
      expect(method === 'GET' || body === 'question', operationId).toBe(
        form !== 'customerAction' && form !== 'publicAction',
      );
      expect(body === 'question', operationId).toBe(method === 'POST' && form === 'publicRead');
    }
    // The changes without a customer: a visitor's enrollment and a new Guest session of the storefront.
    expect(keysOfForm('publicAction')).toStrictEqual(['customer-enrollments.start', 'guest-sessions.issue']);
    expect(keysOfForm('customerAction')).toHaveLength(23);
    expect(keysOfForm('customerRead')).toHaveLength(15);
  });

  it('keeps the owner attempt budgets it states: one per owner call, except the routes that ask an owner again', () => {
    const listingCalls = channelRoutes['search.list'].ownerCalls;
    const pricedListingRepeats = [
      'commerce.customer-context.api.issue-storefront-discovery-proof',
      'commerce.search.api.storefront-product-search',
    ];
    expect(listingCalls.filter((call) => pricedListingRepeats.includes(call))).toStrictEqual(pricedListingRepeats);
    const budgeted = new Map<string, number>([
      ['contents.changes', 2 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['contents.list', 2 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['contents.product-read', 4 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['contents.read', 2 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['contents.variant-read', 4 + CONTENT_VISIBILITY_BATCH_BUDGET],
      ['markets.list', 2 + STOREFRONT_MARKETS_BUDGET],
      ['me.read', 2],
      ['products.list', 1 + PRODUCT_SCAN_PAGE_BUDGET * 12],
      ['search.list', listingCalls.length + pricedListingRepeats.length],
    ]);
    for (const routeKey of channelRouteKeys) {
      expect(channelRouteOwnerAttempts(routeKey), routeKey).toBe(
        budgeted.get(routeKey) ?? channelRoutes[routeKey].ownerCalls.length,
      );
    }
    expect(channelRouteOwnerAttempts('products.list')).toBe(49);
    expect(channelRouteOwnerAttempts('search.list')).toBe(8);
  });
});

describe('the handlers of a route', () => {
  it('are refused, as the handlers are built, for Channels other than the definition states for their route', () => {
    expect(() => publicRead({ channels: ['B2C', 'B2B'], routeKey: 'products.list' }, load)).toThrow();
    expect(() => customerRead({ channels: ['B2C'], routeKey: 'me.read' }, load)).toThrow();
    expect(() => customerAction({ channels: ['B2B'], routeKey: 'retail-address-book.add' }, load)).toThrow();
  });

  it('are made for the form the definition gives their route', () => {
    expect(() => publicRead({ channels: ['B2C'], routeKey: 'products.list' }, load)).not.toThrow();
    expect(() => customerRead({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, load)).not.toThrow();
    expect(() => customerAction({ channels: ['B2C'], routeKey: 'retail-address-book.add' }, load)).not.toThrow();
  });

  it('are refused, as the handlers are built, for a route of another form', () => {
    // `GET` routes are public or customer reads; the compiler tells them from changes, and this tells them from each other.
    expect(() => publicRead({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, load)).toThrow();
    expect(() => customerRead({ channels: ['B2C'], routeKey: 'products.list' }, load)).toThrow();
    // A `POST` may be a question, so the compiler admits it to a public read; only a question's own route is one.
    expect(() => publicRead({ channels: ['B2C'], routeKey: 'retail-address-book.add' }, load)).toThrow();
    expect(() => publicRead({ channels: ['B2C', 'B2B'], routeKey: 'search.list' }, load)).not.toThrow();
  });

  it('are not made for a change by a read wrapper, nor for a read by the change wrapper (compile time)', () => {
    // @ts-expect-error A change route is not a read.
    expect(() => publicRead({ channels: ['B2C'], routeKey: 'retail-address-book.update' }, load)).toThrow();
    // @ts-expect-error A read route is not a change.
    expect(() => customerAction({ channels: ['B2C', 'B2B'], routeKey: 'me.read' }, load)).toThrow();
  });
});
