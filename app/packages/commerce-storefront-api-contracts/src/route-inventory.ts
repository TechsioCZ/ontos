import type { StorefrontProblemCode } from './error-catalogue.ts';
import type { StorefrontChannel } from './request-headers.ts';

interface StorefrontRouteInventoryEntry {
  readonly actors: readonly ('b2b' | 'guest' | 'retail')[];
  readonly channels: readonly StorefrontChannel[];
  readonly errorCodes: readonly StorefrontProblemCode[];
  readonly method: 'DELETE' | 'GET' | 'POST' | 'PUT';
  readonly ownerOperations: readonly string[];
  readonly path: `/storefront/v${number}/${string}`;
  readonly permission: string;
  readonly purpose: string;
  readonly requestFields: readonly string[];
  readonly requestHeaders: readonly string[];
  readonly responseFields: readonly string[];
  readonly routeKey: string;
}

/**
 * The versioned record of every published route (#1414, AC-01): what it is for, who may call it, what it accepts
 * and answers, which owner operations decide it and with which permission, and its public refusals. A route is
 * published only together with its entry; any change to a published route changes it and, if incompatible, the path
 * version.
 */
export const storefrontRouteInventory = {
  routes: [
    {
      actors: ['guest'],
      channels: ['B2C', 'B2B'],
      errorCodes: [
        'AUTHORIZATION_UNAVAILABLE',
        'CUSTOMER_SESSION_INVALID',
        'INTERNAL_ERROR',
        'MARKET_UNAVAILABLE_FOR_SELECTION',
        'OWNER_SERVICE_TIMEOUT',
        'REQUEST_INVALID',
        'REQUEST_LIMIT_EXCEEDED',
        'REQUEST_TOO_LARGE',
        'STOREFRONT_AUTHENTICATION_FAILED',
        'STOREFRONT_CHANNEL_FORBIDDEN',
        'STOREFRONT_NOT_CURRENT',
        'STOREFRONT_NOT_PERMITTED',
      ],
      method: 'GET',
      ownerOperations: [
        'commerce.storefront-registry.api.current-storefront-application',
        'commerce.customer-context.api.market-bootstrap-resolution',
      ],
      path: '/storefront/v1/context',
      /** The storefront workload, delegated through the edge; no customer permission is involved. */
      permission: 'commerce.storefront-client workload admitted by each owner accessActor',
      purpose: 'The Current Commerce Market context of the storefront for its Channel and Selling Legal Entity.',
      requestFields: ['marketId', 'sellingLegalEntityId'],
      requestHeaders: ['authorization', 'ontos-channel', 'x-correlation-id', 'traceparent'],
      responseFields: ['channel', 'choices', 'market', 'status'],
      routeKey: 'context.read',
    },
  ],
  version: '1',
} as const satisfies { readonly routes: readonly StorefrontRouteInventoryEntry[]; readonly version: string };
