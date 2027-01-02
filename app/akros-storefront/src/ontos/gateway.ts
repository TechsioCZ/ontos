import { hasRenderLifetime, renderOperation } from "./render-operation";
import "server-only";
import { Effect, Option, Schedule, Schema, SchemaGetter } from "effect";
import {
  createAdmission,
  createOperation,
  createWorkPool,
  ERROR_BYTES,
  RESPONSE_BYTES,
  readBytes,
  recoverableReadAdmission,
  OperationFailureSchema,
} from "@ontos/storefront-runtime";
import type { Operation, OperationOptions, OperationError } from "@ontos/storefront-runtime";
import { getConfig } from "./config";
import { timingWindowMs } from "./shopper-requests";
import { recordQuestion, requestTraceId, upstreamTraceparent } from "./request-trace";
import { shellFetch } from "./shell-fetch";
import { holdsStaffSession, staffClientHeaders } from "./staff-client";
import { InvalidOwnerJsonError } from "./invalid-owner-json-error";
import { storefrontRuntime } from "./runtime";
import { catch as catchEffect } from "effect/Effect";

export { createOperation, OperationError } from "@ontos/storefront-runtime";
export type { Operation, OperationOptions } from "@ontos/storefront-runtime";
const TOKEN_PATH = "/shell-super-app-api/auth/oauth2/token";
const admission = createAdmission();
const workPool = createWorkPool();
type GatewayPhase = "access-token" | "owner-request";
const OWNER_REQUEST: GatewayPhase = "owner-request";
const NativeFetchCode = Schema.Literals([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "ABORT_ERR",
]);
const FetchFailure = Schema.Union([
  Schema.Struct({ cause: Schema.Struct({ code: NativeFetchCode }) }),
  Schema.Struct({ code: NativeFetchCode }),
]);
const OperationAbort = Schema.Struct({
  _tag: Schema.Literal("OperationError"),
  kind: OperationFailureSchema,
});
const nativeFetchCode = (cause: unknown) => {
  try {
    return Option.match(Schema.decodeUnknownOption(FetchFailure)(cause), {
      onNone: () => "unavailable",
      onSome: (failure) => ("cause" in failure ? failure.cause.code : failure.code),
    });
  } catch {
    // Even malformed external error properties must not replace the transport's API error.
    return "unavailable";
  }
};

export class OntosError extends Error {
  static is(cause: unknown): cause is OntosError {
    return Schema.is(Schema.instanceOf(OntosError))(cause);
  }
  readonly status: number;
  readonly code: string | undefined;
  readonly detail: string | undefined;
  readonly body: Schema.Json | undefined;
  constructor(message: string, status: number, code?: string, detail?: string, body?: Schema.Json) {
    super(message);
    this.name = "OntosError";
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.body = body;
  }
}
type GatewayRequest<Value> = Value extends (...args: never[]) => void
  ? never
  : Value extends readonly (infer Item)[]
    ? readonly GatewayRequest<Item>[]
    : Value extends object
      ? { readonly [Key in keyof Value]: GatewayRequest<Value[Key]> }
      : Value extends Schema.Json | undefined
        ? Value
        : never;
const failureCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));
const failureDetail = Schema.decodeUnknownOption(Schema.Struct({ detail: Schema.String }));
const ReadRefusal = Schema.Struct({ body: Schema.Json, status: Schema.Number });
const recoverableRefusal = (refusal: Pick<OntosError, "body" | "status">): boolean =>
  Schema.is(ReadRefusal)(refusal) && recoverableReadAdmission(refusal.status, refusal.body);

/** JSON syntax is the transport contract; owners validate each opaque payload separately. */
const parseJson = (bytes: Uint8Array) =>
  SchemaGetter.run(
    SchemaGetter.parseJson<string>(),
    Option.some(new TextDecoder().decode(bytes)),
    {},
  ).pipe(
    Effect.map(Option.getOrThrow),
    Effect.mapError(() => new InvalidOwnerJsonError("Invalid JSON response")),
  );

/** The native owner transport runs one scoped admission/permit chain, including body consumption. */
const ownerWork = async <A, E>(
  options: OperationOptions,
  work: (operation: Operation, traceId: string | undefined) => Effect.Effect<A, E>,
): Promise<A> => {
  const traceId = requestTraceId();
  return await storefrontRuntime.runPromise(
    Effect.scoped(
      Effect.gen(function* ownerLifetime() {
        const standalone = options.operation === undefined && !hasRenderLifetime();
        const base =
          options.operation ?? (standalone ? yield* createOperation() : renderOperation());
        if (standalone) {
          yield* Effect.addFinalizer(() => Effect.sync(base.dispose));
        }
        const operation = options.signal
          ? yield* createOperation({
              parent: base,
              signal: AbortSignal.any([base.signal, options.signal]),
            })
          : base;
        if (operation !== base) {
          yield* Effect.addFinalizer(() => Effect.sync(operation.dispose));
        }
        yield* admission.acquire(operation);
        yield* workPool.acquire(operation);
        return yield* operation.run(work(operation, traceId));
      }),
    ),
  );
};

/** The Web fetch Promise enters Effect only at this native transport boundary. */
const reach = (
  url: string,
  init: RequestInit,
  operation: Operation,
  phase: GatewayPhase,
  traceId: string | undefined,
  onResponse?: (response: Response) => Effect.Effect<void>,
) =>
  operation.run(
    Effect.tryPromise({
      catch: nativeFetchCode,
      try: async () => {
        const headers = new Headers(init.headers);
        if (traceId !== undefined) {
          headers.set("traceparent", upstreamTraceparent(traceId));
        }
        return await shellFetch(url, { ...init, headers, signal: operation.signal });
      },
    }).pipe(
      catchEffect((code) =>
        Effect.logWarning("AKROS gateway fetch failed").pipe(
          Effect.annotateLogs({
            abortKind: Option.match(
              Schema.decodeUnknownOption(OperationAbort)(operation.signal.reason),
              { onNone: () => "unavailable", onSome: (reason) => reason.kind },
            ),
            gatewayPhase: phase,
            nativeCauseCode: code,
            signalAborted: operation.signal.aborted,
          }),
          Effect.andThen(
            Effect.fail(new OntosError("OntOS is unreachable", 503, "backend_unreachable")),
          ),
        ),
      ),
      Effect.tap((response) => onResponse?.(response) ?? Effect.void),
    ),
  );

const failure = (response: Response, body: Schema.Json | undefined, path: string): OntosError => {
  const code = Option.map(failureCode(body), (problem) => problem.code);
  const detail = Option.map(failureDetail(body), (problem) => problem.detail);
  return new OntosError(
    `OntOS ${path} failed: HTTP ${response.status}`,
    response.status,
    Option.getOrUndefined(code),
    Option.getOrUndefined(detail),
    body,
  );
};
/** Bound every attempt and the intervening backoff to the same read operation. */
export const retryRead = <A, E>(
  operation: Operation,
  attempt: Effect.Effect<A, E>,
): Effect.Effect<A, E | OperationError> =>
  attempt.pipe(
    Effect.retry({
      schedule: Schedule.exponential("400 millis"),
      times: 2,
      while: (error) => OntosError.is(error) && recoverableRefusal(error),
    }),
    operation.run,
  );

const AccessTokenSchema = Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
});
interface HeldToken {
  readonly expiresAt: number;
  readonly token: string;
}
let held: HeldToken | null = null;
let pending: Promise<HeldToken> | null = null;
/** A held token is renewed this long before it expires. */
const TOKEN_MARGIN_MS = 30_000;

const issueToken = async (): Promise<HeldToken> => {
  const { clientId, clientSecret, shellUrl } = getConfig();
  if (clientId === undefined || clientSecret === undefined) {
    throw new OntosError(
      "ONTOS_STOREFRONT_CLIENT_ID and ONTOS_STOREFRONT_CLIENT_SECRET are not configured",
      503,
      "storefront_not_configured",
    );
  }
  const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const startedAt = Date.now();
  const response = await shellFetch(`${shellUrl}${TOKEN_PATH}`, {
    body: "grant_type=client_credentials",
    cache: "no-store",
    headers: {
      authorization: `Basic ${credentials}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new OntosError(
      `OntOS token endpoint failed: HTTP ${response.status}`,
      response.status === 401 ? 503 : response.status,
      "storefront_token_refused",
    );
  }
  const issued = Schema.decodeUnknownOption(AccessTokenSchema)(await response.json());
  if (Option.isNone(issued)) {
    throw new OntosError("OntOS token response is malformed", 502, "storefront_token_malformed");
  }
  return {
    expiresAt: startedAt + issued.value.expires_in * 1000 - TOKEN_MARGIN_MS,
    token: issued.value.access_token,
  };
};

/** One token request at a time: every request that finds no usable token waits for the same one. */
const renewToken = async (): Promise<HeldToken> => {
  try {
    const renewed = await issueToken();
    held = renewed;
    return renewed;
  } finally {
    pending = null;
  }
};

const currentToken = async (): Promise<string> => {
  if (held !== null && held.expiresAt > Date.now()) {
    return held.token;
  }
  pending ??= renewToken();
  const renewed = await pending;
  return renewed.token;
};

/** The storefront's access token: one per process, never handed to a browser. */
const accessToken = (operation: Operation) =>
  operation.run(
    Effect.tryPromise({
      catch: (cause) =>
        OntosError.is(cause)
          ? cause
          : new OntosError("OntOS is unreachable", 503, "backend_unreachable"),
      try: async () => await currentToken(),
    }),
  );

/** The storefront's access token for a request outside an owner operation (the live change stream). */
export const storefrontAccessToken = currentToken;

/** An edge refusal of the token itself: the next attempt takes a fresh one. */
export const forgetToken = (token: string) => {
  if (held?.token === token) {
    held = null;
  }
};

/** What travels with a shopper's request: their portal cookies and the storefront origin they are on. */
export interface Shopper {
  readonly cookie: string | null;
  readonly origin: string | null;
}
const noShopper: Shopper = { cookie: null, origin: null };

/**
 * A read or Action on behalf of a signed-in shopper: the edge admits the customer it names only for the portal session
 * these cookies prove.
 */
export interface ShopperOptions extends OperationOptions {
  readonly shopper?: Shopper;
}
/**
 * The shopper of a change any visitor may send: only a staff member acting as a customer is named, so the change is on
 * record under both people or refused. Everyone else's stays a visitor's, with no session and no origin.
 */
export const staffShopper = (cookie: string, origin: string): Shopper =>
  holdsStaffSession(cookie) ? { cookie, origin } : noShopper;
const noBodyStatus = (status: number) => [204, 205, 304].includes(status);

/** The one Channel this shop is registered on. Whether a buyer acts for a company is the session's fact, never its own. */
export const STOREFRONT_CHANNEL = "B2C";

const relayHeaders = (token: string, shopper: Shopper) => {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "ontos-channel": STOREFRONT_CHANNEL,
  });
  if (shopper.cookie !== null && shopper.cookie !== "") {
    headers.set("ontos-customer-session", shopper.cookie);
  }
  if (shopper.origin !== null) {
    headers.set("origin", shopper.origin);
  }
  if (holdsStaffSession(shopper.cookie)) {
    for (const [name, value] of Object.entries(staffClientHeaders())) {
      headers.set(name, value);
    }
  }
  return headers;
};

/** The Storefront API's own routes: this storefront's governed requests to OntOS (`/storefront/v1/...`). */
const STOREFRONT_API_PATH = "/commerce-storefront-api-api/storefront/v1";

/** One governed Storefront API request: its route, its JSON body and, for a change, its Idempotency-Key. */
interface StorefrontRouteRequest {
  readonly body: unknown;
  readonly idempotencyKey: string | null;
  readonly method: "GET" | "POST";
  readonly path: string;
}

const storefrontHeaders = (token: string, shopper: Shopper, idempotencyKey: string | null) => {
  const headers = relayHeaders(token, shopper);
  if (idempotencyKey !== null) {
    headers.set("idempotency-key", idempotencyKey);
  }
  return headers;
};

const decodeProblemCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);
/** Whether the edge refused this storefront's access token itself, so a fresh token may be tried once. */
const tokenRefused = (response: Response, bytes: Uint8Array) =>
  response.status === 401 &&
  Option.exists(
    decodeProblemCode(new TextDecoder().decode(bytes)),
    ({ code }) => code === "STOREFRONT_AUTHENTICATION_FAILED",
  );

/** One Storefront API request: its JSON answer, or the edge's declared problem as an `OntosError`. */
const storefrontRoute = Effect.fn("akros.storefrontRoute")(function* storefrontRoute(
  request: StorefrontRouteRequest,
  shopper: Shopper,
  operation: Operation,
  traceId: string | undefined,
) {
  const path = `${STOREFRONT_API_PATH}${request.path}`;
  const init = (token: string): RequestInit => {
    const sent: RequestInit = {
      cache: "no-store",
      headers: storefrontHeaders(token, shopper, request.idempotencyKey),
      method: request.method,
      redirect: "manual",
    };
    if (request.body !== undefined) {
      sent.body = JSON.stringify(request.body);
    }
    return sent;
  };
  const join =
    traceId !== undefined &&
    request.method === "POST" &&
    request.idempotencyKey === null &&
    timingWindowMs() > 0
      ? (response: Response) => Effect.sync(() => recordQuestion(traceId, response))
      : undefined;
  const send = (token: string) =>
    reach(`${getConfig().shellUrl}${path}`, init(token), operation, OWNER_REQUEST, traceId, join);
  const token = yield* accessToken(operation);
  const bodyOf = (answer: Response) =>
    readBytes(answer, { maxBytes: answer.ok ? RESPONSE_BYTES : ERROR_BYTES, operation });
  let response = yield* send(token);
  let bytes = yield* bodyOf(response);
  // Only a refusal of the shop's own token is worth a fresh one; an ended customer session is the final answer.
  if (tokenRefused(response, bytes)) {
    forgetToken(token);
    response = yield* send(yield* accessToken(operation));
    bytes = yield* bodyOf(response);
  }
  if (!response.ok) {
    const problem = bytes.byteLength === 0 ? Option.none() : yield* Effect.option(parseJson(bytes));
    return yield* Effect.fail(failure(response, Option.getOrUndefined(problem), request.path));
  }
  return bytes.byteLength === 0 ? null : yield* parseJson(bytes);
});

/** A governed change, sent once with its Idempotency-Key. */
export const storefrontAction = async <Payload>(
  path: string,
  body: Payload & GatewayRequest<Payload>,
  idempotencyKey: string,
  { shopper = noShopper, ...options }: ShopperOptions = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation, traceId) =>
    storefrontRoute({ body, idempotencyKey, method: "POST", path }, shopper, operation, traceId),
  );

export interface StorefrontReadOptions extends ShopperOptions {
  /** The caller asks again itself, later: a refused read is not repeated here. */
  readonly once?: boolean;
}

/** A governed read (a question sent as `POST`, or a `GET`), retried while the refusal is recoverable. */
export const storefrontRead = async <Query>(
  path: string,
  body: (Query & GatewayRequest<Query>) | undefined,
  { once = false, shopper = noShopper, ...options }: StorefrontReadOptions = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation, traceId) => {
    const attempt = storefrontRoute(
      { body, idempotencyKey: null, method: body === undefined ? "GET" : "POST", path },
      shopper,
      operation,
      traceId,
    );
    return once ? attempt : retryRead(operation, attempt);
  });

export interface OwnerRequestOptions extends OperationOptions {
  /** Native response observation precedes body bounds, parsing and the operation's final deadline check. */
  readonly onResponse?: (response: Response) => Effect.Effect<void>;
}

const CONTENT_TYPE = "content-type";
const JSON_CONTENT_TYPE = "application/json";
/** The response header in which the edge hands back the Commerce Portal realm's cookies, as a JSON array. */
const PORTAL_SET_COOKIES_HEADER = "ontos-portal-set-cookies";
const decodePortalCookies = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

/** One request of a shopper to a demo portal route, with their portal cookies and the storefront origin. */
export interface PortalRouteRequest {
  readonly body: Schema.Json | null;
  readonly cookie: string | null;
  /** Extra request headers the route declares, such as `If-Match` for a versioned resource. */
  readonly headers?: Readonly<Record<string, string>>;
  /** A change's Idempotency-Key; a read sends none. */
  readonly idempotencyKey: string | null;
  readonly method: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
  readonly origin: string;
  /** The route below `/storefront/v1`. */
  readonly path: `/${string}`;
}

const isStaffEntry = Schema.is(Schema.Struct({ staffCode: Schema.String }));

const routeHeaders = (token: string, request: PortalRouteRequest) => {
  const headers = relayHeaders(token, { cookie: request.cookie, origin: request.origin });
  if (request.idempotencyKey !== null) {
    headers.set("idempotency-key", request.idempotencyKey);
  }
  // The sign-in of a staff member has no session yet, and is on record with their browser as well.
  const entering = isStaffEntry(request.body) ? staffClientHeaders() : {};
  for (const [name, value] of Object.entries({ ...entering, ...request.headers })) {
    headers.set(name, value);
  }
  return headers;
};

/** The edge's answer as the storefront reads it: the realm's cookies become this answer's own `Set-Cookie`. */
const routeHead = (response: Response) => {
  const headers = new Headers();
  const cookies = decodePortalCookies(response.headers.get(PORTAL_SET_COOKIES_HEADER));
  for (const cookie of Option.getOrElse(cookies, () => [])) {
    headers.append("set-cookie", cookie);
  }
  for (const name of ["location", "retry-after"]) {
    const value = response.headers.get(name);
    if (value !== null) {
      headers.set(name, value);
    }
  }
  return headers;
};

const routeResponse = (response: Response, bytes: Uint8Array<ArrayBuffer>): Response => {
  const headers = routeHead(response);
  const body = bytes.byteLength === 0 || noBodyStatus(response.status) ? null : bytes;
  if (body !== null) {
    headers.set(CONTENT_TYPE, response.headers.get(CONTENT_TYPE) ?? JSON_CONTENT_TYPE);
  }
  return new Response(body, { headers, status: response.status });
};

/**
 * The edge's refusals of the storefront itself (its token, registration, Channel or the edge's own outage): no
 * shopper outcome, so the request fails as the relay's own refusal did. Every other answer is the route's.
 */
const isStorefrontRefusal = (status: number, bytes: Uint8Array) =>
  status >= 400 &&
  Option.exists(
    decodeProblemCode(new TextDecoder().decode(bytes)),
    ({ code }) =>
      code.startsWith("STOREFRONT_") ||
      code === "AUTHORIZATION_UNAVAILABLE" ||
      code === "INTERNAL_ERROR",
  );

/**
 * One request to a Storefront API route, answered as the Response the storefront reads; the body is buffered before
 * it returns, so the deadline and permit cover it. A read is repeated on a refusal the edge states as recoverable; a
 * change is sent once.
 */
export const portalRoute = async (
  request: PortalRouteRequest,
  options: OwnerRequestOptions = {},
): Promise<Response> => {
  const read = request.method === "GET";
  return await ownerWork(options, (operation, traceId) => {
    const send = (token: string) =>
      reach(
        `${getConfig().shellUrl}${STOREFRONT_API_PATH}${request.path}`,
        {
          body: request.body === null ? null : JSON.stringify(request.body),
          cache: "no-store",
          headers: routeHeaders(token, request),
          method: request.method,
          redirect: "manual",
        },
        operation,
        OWNER_REQUEST,
        traceId,
      );
    const bodyOf = (response: Response) =>
      readBytes(response, { maxBytes: response.ok ? RESPONSE_BYTES : ERROR_BYTES, operation });
    const attempt = Effect.gen(function* routeAttempt() {
      const token = yield* accessToken(operation);
      let response = yield* send(token);
      let read401: Uint8Array<ArrayBuffer> | null = null;
      if (response.status === 401) {
        read401 = yield* bodyOf(response);
        if (tokenRefused(response, read401)) {
          forgetToken(token);
          response = yield* send(yield* accessToken(operation));
          read401 = null;
        }
      }
      // Cookies the realm set survive a body this storefront cannot read: they are observed before it is.
      if (options.onResponse !== undefined) {
        yield* options.onResponse(new Response(null, { headers: routeHead(response) }));
      }
      const bytes = read401 ?? (yield* bodyOf(response));
      const answer = routeResponse(response, bytes);
      if (isStorefrontRefusal(answer.status, bytes)) {
        const body = Option.getOrUndefined(yield* Effect.option(parseJson(bytes)));
        return yield* Effect.fail(failure(answer, body, request.path));
      }
      if (read && !answer.ok) {
        const body = Option.getOrUndefined(yield* Effect.option(parseJson(bytes)));
        if (recoverableRefusal({ body: body ?? null, status: answer.status })) {
          return yield* Effect.fail(failure(answer, body, request.path));
        }
      }
      return answer;
    });
    return read ? retryRead(operation, attempt) : attempt;
  });
};
