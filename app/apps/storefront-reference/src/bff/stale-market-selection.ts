import { cookieAttributes, MARKET_SELECTION_COOKIE, readCookie } from '@app/storefront-foundation/bff';
import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/http';

const MARKET_SELECTION_REQUIRED = 409;

/**
 * The answer that asks a visitor to choose a Market, with the cookie of an earlier choice cleared. The Market owner treats a
 * selection it does not offer as no selection, so a request that is asked to choose and still carries the cookie carries a
 * choice that is stale or invalid; left in place it would cost the owner one more Market read on every request. Any other
 * answer, and a request with no such cookie, leaves as it is. The removal is written with the attributes the backend sets
 * every cookie with (`cookieAttributes`, the foundation's one definition), so they can never differ from those of the cookie
 * it removes: a browser removes only a cookie whose name, host and path match.
 */
export const clearingStaleSelection = (cookieHeader: string | null, response: Response) =>
  response.status !== MARKET_SELECTION_REQUIRED ||
  readCookie(cookieHeader, MARKET_SELECTION_COOKIE).outcome === 'ABSENT'
    ? Effect.succeed(response)
    : HttpServerResponse.expireCookie(
        HttpServerResponse.fromWeb(response),
        MARKET_SELECTION_COOKIE,
        cookieAttributes,
      ).pipe(
        Effect.map((cleared) => HttpServerResponse.toWeb(cleared)),
        Effect.orElseSucceed(() => response),
      );
