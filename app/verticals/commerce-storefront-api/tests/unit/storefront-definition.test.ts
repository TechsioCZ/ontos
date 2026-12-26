import { readStorefrontEndpoints } from '@app/commerce-storefront-api-contracts/annotations';
import { isDemoStorefrontRoute } from '@app/commerce-storefront-api-contracts/demo-storefront-groups';
import { describe, expect, it } from 'effect-rstest';

import { channelRouteKeys, channelRoutes } from '../../api/ingress/channel-routes.ts';
import { commerceStorefrontApiApi } from '../../shared/api.ts';

/*
 * The annotations of every mounted Storefront API endpoint (ADR-0037) are compared with what the edge declares for
 * the route, so an endpoint cannot be mounted with facts its handler does not keep.
 */

const discoveryQuestions = new Set<string>(['search.full', 'search.list', 'search.preview', 'search.suggestions']);
const { endpoints, gaps } = readStorefrontEndpoints(commerceStorefrontApiApi);

const declarationOf = (operationId: string) => {
  const declaredKey = channelRouteKeys.find((key) => key === operationId);
  expect(declaredKey, operationId).toBeDefined();
  return channelRoutes[declaredKey ?? 'context.read'];
};

/** Demo divergence: the demo storefronts' Commerce Portal realm routes (`portal-realm.ts` of the contracts). */
const isPortalRoute = (operationId: string) => operationId.startsWith('portal-account');

describe('Commerce Storefront API definition', () => {
  it('mounts every Storefront API endpoint fully stated and declared by the edge, once each', () => {
    expect(gaps).toStrictEqual([]);
    expect(endpoints.map(({ operationId }) => operationId).toSorted()).toStrictEqual([...channelRouteKeys].toSorted());
  });

  it.each(endpoints)('states what $operationId is handled with', ({ annotations, operationId }) => {
    const route = declarationOf(operationId);
    expect(annotations.audience.channels).toStrictEqual(route.channels);
    expect(annotations.ownerOperations).toStrictEqual(route.ownerCalls);
    // A Guest or a signed-in Retail shopper of B2C, or on B2B the signed-in buyer of one company, on every question.
    if (discoveryQuestions.has(operationId)) {
      expect(route.form).toBe('publicRead');
      expect(annotations.audience).toStrictEqual({ actors: ['guest', 'retail', 'b2b'], channels: ['B2C', 'B2B'] });
      return;
    }
    if (operationId === 'storefront-catalog-reads.prices') {
      expect(route.form).toBe('publicRead');
      expect(annotations.audience).toStrictEqual({ actors: ['guest', 'portal'], channels: ['B2C'] });
      return;
    }
    expect(annotations.audience.actors).toStrictEqual(
      route.form === 'publicRead' || route.form === 'publicAction'
        ? [isPortalRoute(operationId) ? 'portal' : 'guest']
        : route.channels.map((channel) => (channel === 'B2C' ? 'retail' : 'b2b')),
    );
  });

  // Demo divergence: the demo groups' Merchandise routes prove a named customer at the portal realm themselves
  // (`storefront-shopper.ts`); main's refusal-by-form rules describe main's routes.
  it.each(endpoints.filter(({ operationId }) => !isDemoStorefrontRoute(operationId)))(
    'lists only the refusals a $operationId of its form can answer',
    ({ annotations, operationId }) => {
      const { form } = declarationOf(operationId);
      const codes = annotations.errorCodes;
      // Only a signed-in search (a Retail shopper's or a business buyer's question) asks Customer Context for a
      // discovery proof on an otherwise public read.
      const readsCustomer = form === 'customerRead' || discoveryQuestions.has(operationId);
      const sessionFailures = ['CUSTOMER_SESSION_EXPIRED', 'CUSTOMER_SESSION_INVALID'];
      const expectedSessions = () => {
        if (readsCustomer) {
          return [...sessionFailures, 'CUSTOMER_SESSION_REQUIRED'];
        }
        if (form === 'customerAction') {
          return sessionFailures;
        }
        return operationId === 'customer-enrollments.start' ? ['CUSTOMER_SESSION_INVALID'] : [];
      };
      if (!isPortalRoute(operationId)) {
        expect(codes.filter((code) => code.startsWith('CUSTOMER_SESSION'))).toStrictEqual(expectedSessions());
      }
      expect(codes.includes('PROFILE_RECONCILIATION_REQUIRED')).toBe(readsCustomer);
      if (form === 'customerAction' || form === 'publicAction') {
        expect(codes.includes('ACTION_AUTHENTICATION_REQUIRED')).toBe(form === 'customerAction');
        expect(
          codes.filter((code) => code === 'OWNER_SERVICE_TIMEOUT' || code === 'CUSTOMER_DATA_UNAVAILABLE'),
        ).toStrictEqual([]);
      } else {
        expect(codes.filter((code) => code.startsWith('ACTION_'))).toStrictEqual([]);
      }
    },
  );
});
