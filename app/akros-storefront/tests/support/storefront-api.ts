import { Option, Schema } from "effect";

import {
  OWNER_DOUBLE_PATH,
  TOKEN_PATH,
  governedAnswer,
  isGovernedRoute,
  tokenAnswer,
} from "./owner-relay";

/**
 * The Storefront API edge's own routes as tests see them (`src/ontos/gateway.ts` `storefrontRoute`): the demo portal
 * routes and the enrollment start. A test answers as the edge does; the realm's cookies travel in
 * `Ontos-Portal-Set-Cookies`, never as `Set-Cookie`.
 */
export const STOREFRONT_API_PREFIX = "/commerce-storefront-api-api/storefront/v1";

/** One request the storefront sent to a Storefront API route, with what travelled beside it. */
export interface RouteCall {
  readonly authorization: string | null;
  readonly body: Schema.Json | undefined;
  readonly cookie: string | null;
  readonly idempotencyKey: string | null;
  readonly method: string;
  readonly origin: string | null;
  /** The route's path below `/storefront/v1`. */
  readonly path: string;
  /** The route below `/storefront/v1`, as `METHOD /path`. */
  readonly route: string;
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

export const isRouteRequest = (request: Request) =>
  new URL(request.url).pathname.startsWith(STOREFRONT_API_PREFIX);

export const routeCallOf = async (request: Request): Promise<RouteCall> => {
  const { pathname } = new URL(request.url);
  const text = await request.clone().text();
  return {
    authorization: request.headers.get("authorization"),
    body: text === "" ? undefined : Option.getOrUndefined(decodeJson(text)),
    cookie: request.headers.get("ontos-customer-session"),
    idempotencyKey: request.headers.get("idempotency-key"),
    method: request.method,
    origin: request.headers.get("origin"),
    path: pathname.slice(STOREFRONT_API_PREFIX.length),
    route: `${request.method} ${pathname.slice(STOREFRONT_API_PREFIX.length)}`,
  };
};

/** A test's answer as the edge sends it: its `Set-Cookie` values move into `Ontos-Portal-Set-Cookies`. */
export const edgeAnswer = async (response: Response): Promise<Response> => {
  const headers = new Headers();
  for (const name of ["content-type", "location", "retry-after"]) {
    const value = response.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) {
    headers.set("ontos-portal-set-cookies", JSON.stringify(cookies));
  }
  const body = [204, 205, 304].includes(response.status) ? null : await response.arrayBuffer();
  return new Response(body, { headers, status: response.status });
};

/** An edge problem answer. */
export const edgeProblem = (status: number, code: string) =>
  Response.json(
    { code, correlationId: "test", messageKey: "storefront.test", severity: "error", status },
    { headers: { "content-type": "application/problem+json" }, status },
  );

/**
 * A Shell double: the token endpoint answers a token, every Storefront API route reaches `answer`, the demo relay
 * reaches `relay` and anything else is a 404.
 */
export const storefrontApiDouble =
  (
    answer: (call: RouteCall, request: Request) => Response | Promise<Response>,
    relay?: (request: Request) => Response | Promise<Response>,
  ) =>
  async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    // The Merchandise, order and catalog routes are answered from their owners, by `relay`; the account the edge
    // proves for them is the portal account route's answer.
    if (relay !== undefined && isGovernedRoute(request)) {
      return await governedAnswer(
        request,
        async (route) => {
          const accountRoute = new Request(
            `${new URL(route.url).origin}${STOREFRONT_API_PREFIX}/portal-account`,
            {
              headers: route.headers,
              method: "GET",
            },
          );
          return await answer(await routeCallOf(accountRoute), accountRoute);
        },
        relay,
      );
    }
    if (isRouteRequest(request)) {
      return await edgeAnswer(await answer(await routeCallOf(request), request));
    }
    if (pathname === OWNER_DOUBLE_PATH && relay !== undefined) {
      return await relay(request);
    }
    return new Response(null, { status: 404 });
  };

/** The route calls among recorded Shell requests, in order; `which` selects some. */
export const routeCalls = async (
  requests: readonly Request[],
  which: (call: RouteCall) => boolean = () => true,
): Promise<RouteCall[]> => {
  const calls = await Promise.all(
    requests.filter(isRouteRequest).map(async (request) => await routeCallOf(request)),
  );
  return calls.filter(which);
};
