import "server-only";
import { Effect, Option, Predicate, Record, Redacted, Schema } from "effect";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { boundedBody } from "./owner-operation";
import type { StorefrontConfiguration } from "./config";
import { StorefrontRouteRefusal } from "./storefront-route-refusal";

export { StorefrontRouteRefusal } from "./storefront-route-refusal";

/*
 * N1 on registered access (ADR-0039): the server takes an access token for its Storefront Client at the Shell
 * (client_credentials) and sends every owner request through the Storefront API edge's demo relay. The token never
 * reaches a browser; a signed-in shopper's portal cookies travel in `Ontos-Customer-Session`.
 */

export const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
export const RELAY_PATH = "/commerce-storefront-api-api/storefront-demo/v1/owner-requests";
/** The base generated owner clients are pointed at; the relay client reads the owner and its path from it. */
const RELAY_BASE = "https://owner-relay.invalid";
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

/**
 * The edge answers a relayed owner request `200` with the owner's own body and states the owner's answer ahead of it
 * (`ontos-owner-*`): its status, its portal cookies, its `Location` and `Retry-After`. An answer without
 * `ontos-owner-status` is the edge's own refusal.
 */
const OwnerHeadSchema = Schema.Struct({
  "ontos-owner-location": Schema.optionalKey(Schema.String),
  "ontos-owner-retry-after": Schema.optionalKey(Schema.String),
  "ontos-owner-set-cookies": Schema.fromJsonString(Schema.Array(Schema.String)),
  "ontos-owner-status": Schema.NumberFromString.pipe(
    Schema.decodeTo(Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 200 }))),
  ),
  "server-timing": Schema.optionalKey(Schema.String),
});
type OwnerHead = typeof OwnerHeadSchema.Type;
const decodeOwnerHead = Schema.decodeUnknownEffect(OwnerHeadSchema);
const decodeRequestBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

/** The relay request for one owner request, as the storefront would have sent it to the owner. */
interface RelayPayload {
  body?: Schema.Json;
  idempotencyKey?: string;
  readonly method: string;
  readonly owner: string;
  readonly path: string;
}

const relayPayload = (owner: string, request: HttpClientRequest.HttpClientRequest, url: URL) => {
  const ownerPath = url.pathname.slice(owner.length + 1);
  const relayed: RelayPayload = {
    method: request.method,
    owner,
    path: `${ownerPath}${url.search}`,
  };
  if (Predicate.isTagged(request.body, "Uint8Array")) {
    const body = decodeRequestBody(new TextDecoder().decode(request.body.body));
    if (Option.isSome(body)) {
      relayed.body = body.value;
    }
  }
  const idempotencyKey = request.headers["idempotency-key"];
  if (idempotencyKey !== undefined) {
    relayed.idempotencyKey = idempotencyKey;
  }
  return relayed;
};

/** The owner's status, cookies, location, delay and timing, as the head of the Response the owner sent. */
const ownerHeaders = (head: OwnerHead) => {
  const headers = new Headers({ "content-type": "application/json" });
  for (const cookie of head["ontos-owner-set-cookies"]) {
    headers.append("set-cookie", cookie);
  }
  for (const [name, value] of [
    ["location", head["ontos-owner-location"]],
    ["retry-after", head["ontos-owner-retry-after"]],
    ["server-timing", head["server-timing"]],
  ] as const) {
    if (value !== undefined) {
      headers.set(name, value);
    }
  }
  return headers;
};

const decodeFailure = (
  request: HttpClientRequest.HttpClientRequest,
  response: HttpClientResponse.HttpClientResponse,
  cause: unknown,
) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.DecodeError({ cause, request, response }),
  });

/** The owner URL of a request, its query included. */
const ownerUrlOf = (request: HttpClientRequest.HttpClientRequest) => {
  const url = new URL(request.url);
  for (const [name, value] of request.urlParams) {
    url.searchParams.append(name, Redacted.isRedacted(value) ? Redacted.value(value) : value);
  }
  return url;
};

/** The relay request for one owner request: the storefront's token, Channel, the shopper's session and origin. */
const relayRequestOf = (
  config: StorefrontConfiguration,
  owner: string,
  shopper: Shopper,
  request: HttpClientRequest.HttpClientRequest,
  url: URL,
) => {
  const cookie = Option.fromNullishOr(shopper.cookie ?? request.headers.cookie);
  return HttpClientRequest.post(`${config.shellUrl}${RELAY_PATH}`).pipe(
    HttpClientRequest.setHeaders(
      Record.getSomes({
        authorization: Option.some(request.headers.authorization ?? ""),
        "ontos-channel": Option.some("B2C"),
        "ontos-customer-session": cookie.pipe(Option.filter((value) => value !== "")),
        origin: Option.fromNullishOr(shopper.origin ?? request.headers.origin),
        "x-correlation-id": Option.fromNullishOr(request.headers["x-correlation-id"]),
      }),
    ),
    HttpClientRequest.bodyJsonUnsafe(relayPayload(owner, request, url)),
  );
};

/** The edge's answer as the owner's: its own refusal as it came, a relayed answer as the owner gave it. */
const answerOf = Effect.fn("n1.edge.answer")(function* answerOf(
  config: StorefrontConfiguration,
  request: HttpClientRequest.HttpClientRequest,
  response: HttpClientResponse.HttpClientResponse,
) {
  const head =
    response.status === 200 && response.headers["ontos-owner-status"] !== undefined
      ? yield* decodeOwnerHead(response.headers).pipe(
          Effect.mapError((cause) => decodeFailure(request, response, cause)),
        )
      : undefined;
  if (head === undefined) {
    if (response.status === 401) {
      forgetToken(config, (request.headers.authorization ?? "").replace(/^Bearer /u, ""));
    }
    const refusal = yield* boundedBody(response).pipe(
      Effect.mapError((cause) => decodeFailure(request, response, cause)),
    );
    return HttpClientResponse.fromWeb(
      request,
      new Response(refusal, {
        headers: { "content-type": "application/json" },
        status: response.status,
      }),
    );
  }
  // The owner's answer at header receipt: its cookies are observed before its body, which streams on as it came.
  const status = head["ontos-owner-status"];
  const body = [204, 205, 304].includes(status)
    ? null
    : Option.match(HttpClientResponse.toWeb(response), {
        onNone: () => null,
        onSome: (web) => web.body,
      });
  return HttpClientResponse.fromWeb(
    request,
    new Response(body, { headers: ownerHeaders(head), status }),
  );
});

/**
 * An HttpClient for generated owner clients pointed at `ownerBaseUrl(owner)`: each request goes to the edge's relay as
 * one owner request, with the access token the client states in `Authorization`, and comes back as the owner's own
 * answer (status, JSON body, portal cookies). The edge's refusal of the relay itself is answered as it came.
 */
export const relayOwnerClient =
  (config: StorefrontConfiguration, owner: string, shopper: Shopper = {}) =>
  (client: HttpClient.HttpClient): HttpClient.HttpClient =>
    // The client's own request mapping (credential, idempotency key, correlation) runs on the owner request first;
    // the relay request then goes straight to the transport.
    HttpClient.makeWith(
      Effect.flatMap((request) =>
        client
          .postprocess(
            Effect.succeed(relayRequestOf(config, owner, shopper, request, ownerUrlOf(request))),
          )
          .pipe(Effect.flatMap((response) => answerOf(config, request, response))),
      ),
      client.preprocess,
    );

/** The base URL of a generated owner client whose requests the relay client sends through the edge. */
export const ownerBaseUrl = (owner: string) => `${RELAY_BASE}/${owner}`;

/**
 * The options a generated owner client needs to reach `owner` through the edge: its credential (the storefront's
 * access token), its base URL and the relay client, under whatever transform the caller adds on top.
 */
export const edgeOwnerAccess = (
  config: StorefrontConfiguration,
  owner: string,
  shopper: Shopper = {},
) =>
  storefrontAccessToken(config).pipe(
    Effect.map((token) => ({
      authorization: `Bearer ${token}`,
      baseUrl: ownerBaseUrl(owner),
      relay: relayOwnerClient(config, owner, shopper),
    })),
  );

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
    `${config.shellUrl}${STOREFRONT_API_PATH}${request.path}`,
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
