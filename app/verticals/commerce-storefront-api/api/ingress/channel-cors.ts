import { StorefrontOriginSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { StorefrontProblem } from '@app/commerce-storefront-api-contracts';
import type { StorefrontChannelRequestContext } from '@app/commerce-storefront-api-contracts/channel-request';
import { Effect, Schema } from 'effect';
import type { HttpServerRequest } from 'effect/http';

/*
 * The `Origin` rules of the Storefront API (ADR-0039). The supported path is a browser to its storefront's own backend
 * and that backend to this API: the client secret and the Bearer token stay on the backend and are never handed to a
 * browser. A request that carries `Origin` is therefore normally the backend relaying its shopper's. It is admitted only
 * from an origin the Storefront application's registration lists; its answer names that origin and nothing else. There is
 * no credentials mode. An `Origin`, a CORS header or an answered preflight grants nothing: the token, the client binding,
 * the customer's session and the owner's permissions decide.
 */

/** The request headers a browser may send on a published route. */
export const STOREFRONT_CORS_ALLOWED_HEADERS = [
  'authorization',
  'content-type',
  'idempotency-key',
  'if-match',
  'ontos-channel',
  'ontos-customer-session',
  'ontos-guest-session',
  'traceparent',
  'x-correlation-id',
] as const;

/** The response headers a browser may read beyond the safelisted ones. */
export const STOREFRONT_CORS_EXPOSED_HEADERS = ['ETag', 'Location', 'Idempotent-Replayed', 'x-correlation-id'] as const;

/** How long a browser may keep a preflight answer, in seconds. */
export const STOREFRONT_CORS_MAX_AGE_SECONDS = 600;

/**
 * The shopper's `Origin` a relay to the Commerce Portal realm forwards (ADR-0039, decision 5). The realm guards its own
 * changes made from a shopper's browser with its trusted origins, so a relay of one of them forwards the origin the edge
 * has already admitted against the registration and needs one; every other relay sends none. On this edge that is the
 * enrollment start; a stage that publishes the current enrollment's read, resume and restart, the customer's profile
 * edits or password change relays them the same way.
 */
export const relayShopperOrigin = (
  channel: Pick<StorefrontChannelRequestContext, 'refuse'>,
  { origin }: HttpServerRequest.HttpServerRequest['headers'],
): Effect.Effect<string, StorefrontProblem> =>
  origin === undefined ? channel.refuse({ code: 'ORIGIN_NOT_ALLOWED' }) : Effect.succeed(origin);

/** Whether a value is an origin as a browser sends it; anything else is never echoed. */
export const isStorefrontOrigin = Schema.is(StorefrontOriginSchema);

/** The headers of an admitted answer to a request from an allowed origin. */
export const storefrontCorsHeaders = (origin: string) => ({
  'access-control-allow-origin': origin,
  'access-control-expose-headers': STOREFRONT_CORS_EXPOSED_HEADERS.join(', '),
  vary: 'Origin',
});

interface PublishedRoute {
  readonly method: string;
  readonly pathname: RegExp;
}

/** The answer to a preflight, which the server writes as it is: no body, these headers and this status. */
export interface StorefrontPreflightAnswer {
  readonly headers: Readonly<Record<string, string>>;
  readonly status: 204 | 403;
}

/**
 * The answer to a CORS preflight of a published route. A preflight carries no token and therefore no Storefront
 * application, so it answers any well-formed origin; the real request is where the registration's origins are
 * enforced, and an origin it does not list gets a `403` without CORS headers. `undefined` leaves the request alone.
 */
export const storefrontPreflightAnswer = (
  request: Request,
  publishedRoutes: readonly PublishedRoute[],
): StorefrontPreflightAnswer | undefined => {
  if (request.method !== 'OPTIONS') {
    return undefined;
  }
  const { pathname } = new URL(request.url);
  const methods = [
    ...new Set(publishedRoutes.flatMap((route) => (route.pathname.test(pathname) ? [route.method] : []))),
  ];
  if (methods.length === 0) {
    return undefined;
  }
  const origin = request.headers.get('origin');
  const requested = request.headers.get('access-control-request-method');
  if (origin === null || !isStorefrontOrigin(origin) || requested === null || !methods.includes(requested)) {
    return { headers: { 'cache-control': 'no-store', vary: 'Origin' }, status: 403 };
  }
  return {
    headers: {
      'access-control-allow-headers': STOREFRONT_CORS_ALLOWED_HEADERS.join(', '),
      'access-control-allow-methods': methods.toSorted().join(', '),
      'access-control-allow-origin': origin,
      'access-control-max-age': String(STOREFRONT_CORS_MAX_AGE_SECONDS),
      'cache-control': 'no-store',
      vary: 'Origin',
    },
    status: 204,
  };
};
