import "server-only";
import { Effect, Option, Record, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { boundedBody } from "./owner-operation";
import type { StorefrontConfiguration } from "./config";
import { StorefrontRouteRefusal } from "./storefront-route-refusal";

export { StorefrontRouteRefusal } from "./storefront-route-refusal";

/*
 * N1 on registered access (ADR-0039): the server takes an access token for its Storefront Client at the Shell
 * (client_credentials) and sends every request to OntOS as a governed Storefront API route (`/storefront/v1/...`). The
 * token never reaches a browser; a signed-in shopper's portal cookies travel in `Ontos-Customer-Session`.
 */

export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
/** A held token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 30_000;

export class StorefrontAccessUnavailable extends Schema.TaggedError<StorefrontAccessUnavailable>()(
  "StorefrontAccessUnavailable",
  { status: Schema.optionalKey(Schema.Number) },
) {}

const AccessTokenSchema = Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
});
interface HeldToken {
  readonly expiresAt: number;
  readonly token: string;
}
const heldTokens = new Map<string, HeldToken>();
const tokenKey = (config: StorefrontConfiguration) => `${config.shellUrl} ${config.clientId}`;

/** client_credentials at the Shell, through the storefront's HttpClient. */
const issueToken = Effect.fn("n1.edge.issueToken")(function* issueToken(
  config: StorefrontConfiguration,
) {
  const credentials = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64");
  const startedAt = Date.now();
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${config.shellUrl}${TOKEN_PATH}`).pipe(
      HttpClientRequest.setHeader("authorization", `Basic ${credentials}`),
      HttpClientRequest.bodyText(
        "grant_type=client_credentials",
        "application/x-www-form-urlencoded",
      ),
    ),
  ).pipe(Effect.mapError(() => new StorefrontAccessUnavailable({})));
  if (response.status !== 200) {
    return yield* new StorefrontAccessUnavailable({ status: response.status });
  }
  const issued = yield* response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AccessTokenSchema)),
    Effect.mapError(() => new StorefrontAccessUnavailable({})),
  );
  const held: HeldToken = {
    expiresAt: startedAt + issued.expires_in * 1000 - TOKEN_MARGIN_MS,
    token: issued.access_token,
  };
  heldTokens.set(tokenKey(config), held);
  return held.token;
});

/** The storefront's access token: held per process and client, renewed before it expires. */
export const storefrontAccessToken = (config: StorefrontConfiguration) =>
  Effect.suspend(() => {
    const held = heldTokens.get(tokenKey(config));
    return held !== undefined && held.expiresAt > Date.now()
      ? Effect.succeed(held.token)
      : issueToken(config);
  });

/** An edge refusal of the token itself: the next request takes a fresh one. */
const forgetToken = (config: StorefrontConfiguration, token: string) => {
  const key = tokenKey(config);
  if (heldTokens.get(key)?.token === token) {
    heldTokens.delete(key);
  }
};

/** What travels with a shopper's request: their portal cookies and the storefront origin they are on. */
export interface Shopper {
  readonly cookie?: string | undefined;
  readonly origin?: string | undefined;
}

/** The Storefront API's own routes (`/storefront/v1/...`): this storefront's governed requests to OntOS. */
export const STOREFRONT_API_PATH = "/commerce-storefront-api-api/storefront/v1";

const decodeProblemCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);

/** One governed route: its path below `/storefront/v1`, its JSON body and, for a change, its Idempotency-Key. */
export interface StorefrontRouteRequest {
  readonly body?: Schema.Json;
  /** The request's correlation id, when the caller logs it; a fresh one otherwise. */
  readonly correlationId?: string;
  readonly idempotencyKey?: string;
  readonly method: "DELETE" | "GET" | "POST" | "PUT";
  readonly path: string;
  readonly shopper?: Shopper;
}

/**
 * A Storefront API request with the storefront's access token and what travels beside it: the Channel, a signed-in
 * shopper's portal session and origin, a fresh correlation id and, for a change, its Idempotency-Key.
 */
export const storefrontRequest = (
  config: StorefrontConfiguration,
  token: string,
  request: StorefrontRouteRequest,
  correlationId: string = request.correlationId ?? crypto.randomUUID(),
) => {
  const shopper = request.shopper ?? {};
  const base = HttpClientRequest.make(request.method)(
    `${config.storefrontApiUrl ?? config.shellUrl}${STOREFRONT_API_PATH}${request.path}`,
  ).pipe(
    HttpClientRequest.setHeaders(
      Record.getSomes({
        authorization: Option.some(`Bearer ${token}`),
        "idempotency-key": Option.fromNullishOr(request.idempotencyKey),
        "ontos-channel": Option.some("B2C"),
        "ontos-customer-session": Option.fromNullishOr(shopper.cookie).pipe(
          Option.filter((value) => value !== ""),
        ),
        origin: Option.fromNullishOr(shopper.origin),
        "x-correlation-id": Option.some(correlationId),
      }),
    ),
  );
  return request.body === undefined ? base : HttpClientRequest.bodyJsonUnsafe(base, request.body);
};

/** The held token the edge refused is renewed on the next request. */
export const refusedToken = (config: StorefrontConfiguration, token: string) => {
  forgetToken(config, token);
};

/**
 * One Storefront API request with the storefront's access token: the answer decoded with `answer`, or the edge's
 * declared problem as `StorefrontRouteRefusal`. `client` wraps the storefront's HttpClient (operation permits, Action
 * dispatch recording) as the caller needs.
 */
export const storefrontRoute = Effect.fn("n1.edge.storefrontRoute")(function* storefrontRoute<
  Answer,
  Encoded,
>(
  config: StorefrontConfiguration,
  request: StorefrontRouteRequest,
  answer: Schema.Codec<Answer, Encoded>,
  client: (client: HttpClient.HttpClient) => HttpClient.HttpClient = (same) => same,
) {
  const token = yield* storefrontAccessToken(config);
  const sent = storefrontRequest(config, token, request);
  const response = yield* client(yield* HttpClient.HttpClient).execute(sent);
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 401) {
      forgetToken(config, token);
    }
    const problem = yield* boundedBody(response);
    return yield* new StorefrontRouteRefusal({
      ...Option.match(decodeProblemCode(new TextDecoder().decode(problem)), {
        onNone: () => ({}),
        onSome: ({ code }) => ({ code }),
      }),
      status: response.status,
    });
  }
  return yield* HttpClientResponse.schemaBodyJson(answer)(response);
});
