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
import { shellFetch } from "./shell-fetch";
import { storefrontRuntime } from "./runtime";
import { catch as catchEffect } from "effect/Effect";

export { createOperation, OperationError } from "@ontos/storefront-runtime";
export type { Operation, OperationOptions } from "@ontos/storefront-runtime";
/** The Storefront API edge's relay of this storefront's demo owner requests (`storefront-demo/v1/owner-requests`). */
const OWNER_REQUESTS_PATH = "/commerce-storefront-api-api/storefront-demo/v1/owner-requests";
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
    Effect.mapError(() => new SyntaxError("Invalid JSON response")),
  );

/** The native owner transport runs one scoped admission/permit chain, including body consumption. */
const ownerWork = async <A, E>(
  options: OperationOptions,
  work: (operation: Operation) => Effect.Effect<A, E>,
): Promise<A> =>
  await storefrontRuntime.runPromise(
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
        return yield* operation.run(work(operation));
      }),
    ),
  );

/** The Web fetch Promise enters Effect only at this native transport boundary. */
const reach = (
  url: string,
  init: RequestInit,
  operation: Operation,
  phase: GatewayPhase,
  onResponse?: (response: Response) => Effect.Effect<void>,
) =>
  operation.run(
    Effect.tryPromise({
      catch: (error) => error,
      try: async () => await shellFetch(url, { ...init, signal: operation.signal }),
    }).pipe(
      catchEffect((cause) =>
        Effect.logWarning("AKROS gateway fetch failed").pipe(
          Effect.annotateLogs({
            abortKind: Option.match(
              Schema.decodeUnknownOption(OperationAbort)(operation.signal.reason),
              { onNone: () => "unavailable", onSome: (reason) => reason.kind },
            ),
            gatewayPhase: phase,
            nativeCauseCode: nativeFetchCode(cause),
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
const segment = (value: string): string => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)) {
    throw new Error(`Invalid path segment ${value}`);
  }
  return encodeURIComponent(value);
};
const retryRead = <A, E>(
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
let heldToken: HeldToken | null = null;
let pendingToken: Promise<HeldToken> | null = null;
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
    heldToken = renewed;
    return renewed;
  } finally {
    pendingToken = null;
  }
};

const currentToken = async (): Promise<string> => {
  if (heldToken !== null && heldToken.expiresAt > Date.now()) {
    return heldToken.token;
  }
  pendingToken ??= renewToken();
  const renewed = await pendingToken;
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
      try: currentToken,
    }),
  );

/** The storefront's access token for a request outside an owner operation (the live change stream). */
export const storefrontAccessToken = currentToken;

/** An edge refusal of the token itself: the next attempt takes a fresh one. */
export const forgetToken = (token: string) => {
  if (heldToken?.token === token) {
    heldToken = null;
  }
};

/** One owner request as the storefront would send it to the owner; the edge relays it. */
interface OwnerRelayRequest {
  /** JSON by its callers' types (`GatewayRequest`, `Schema.JsonObject`); the owner decodes it. */
  readonly body: unknown;
  readonly idempotencyKey: string | null;
  readonly method: "GET" | "POST";
  readonly owner: string;
  readonly path: string;
}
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
const OwnerStatusSchema = Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 200 }));
/**
 * The edge answers a relayed owner request `200` with the owner's own body and states the owner's answer ahead of it
 * (`ontos-owner-*`): its status, its portal cookies, its `Location` and `Retry-After`.
 */
const OwnerHeadSchema = Schema.Struct({
  "ontos-owner-location": Schema.optionalKey(Schema.String),
  "ontos-owner-retry-after": Schema.optionalKey(Schema.String),
  "ontos-owner-set-cookies": Schema.fromJsonString(Schema.Array(Schema.String)),
  "ontos-owner-status": Schema.NumberFromString.pipe(Schema.decodeTo(OwnerStatusSchema)),
});
type OwnerHead = typeof OwnerHeadSchema.Type;
/** The owner's answer: its status and its JSON body, absent when it sent none. */
interface OwnerAnswer {
  readonly body: Schema.Json | undefined;
  readonly status: number;
}

/** The owner's status, cookies, location and delay as the head of the Response the owner sent. */
const ownerHeaders = (head: OwnerHead) => {
  const headers = new Headers();
  for (const cookie of head["ontos-owner-set-cookies"]) {
    headers.append("set-cookie", cookie);
  }
  if (head["ontos-owner-location"] !== undefined) {
    headers.set("location", head["ontos-owner-location"]);
  }
  if (head["ontos-owner-retry-after"] !== undefined) {
    headers.set("retry-after", head["ontos-owner-retry-after"]);
  }
  return headers;
};

const noBodyStatus = (status: number) => [204, 205, 304].includes(status);

/** The owner's answer as the Response the owner would have sent. */
const toResponse = (head: OwnerHead, bytes: Uint8Array<ArrayBuffer> | null): Response => {
  const headers = ownerHeaders(head);
  const status = head["ontos-owner-status"];
  const body = bytes === null || bytes.byteLength === 0 || noBodyStatus(status) ? null : bytes;
  if (body !== null) {
    headers.set("content-type", "application/json");
  }
  return new Response(body, { headers, status });
};

const relayHeaders = (token: string, shopper: Shopper) => {
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    "ontos-channel": "B2C",
  });
  if (shopper.cookie !== null && shopper.cookie !== "") {
    headers.set("ontos-customer-session", shopper.cookie);
  }
  if (shopper.origin !== null) {
    headers.set("origin", shopper.origin);
  }
  return headers;
};

const malformed = () =>
  new OntosError("OntOS relay answer is malformed", 502, "gateway_context_malformed");

/** One relayed owner request: the edge's own refusal fails, the owner's answer (any status) succeeds. */
const relayOwner = Effect.fn("akros.relayOwner")(function* relayOwner(
  request: OwnerRelayRequest,
  shopper: Shopper,
  operation: Operation,
  onResponse?: (response: Response) => Effect.Effect<void>,
) {
  const send = (token: string) =>
    reach(
      `${getConfig().shellUrl}${OWNER_REQUESTS_PATH}`,
      {
        // An absent body or key is left out: the edge reads only what is stated.
        body: JSON.stringify(
          Object.fromEntries(Object.entries(request).filter(([, value]) => value !== null)),
        ),
        cache: "no-store",
        headers: relayHeaders(token, shopper),
        method: "POST",
        redirect: "manual",
      },
      operation,
      OWNER_REQUEST,
    );
  const token = yield* accessToken(operation);
  let response = yield* send(token);
  if (response.status === 401) {
    yield* readBytes(response, { maxBytes: ERROR_BYTES, operation }).pipe(Effect.ignore);
    forgetToken(token);
    response = yield* send(yield* accessToken(operation));
  }
  const head = response.ok
    ? yield* Schema.decodeUnknownEffect(OwnerHeadSchema)(Object.fromEntries(response.headers)).pipe(
        Effect.mapError(malformed),
      )
    : undefined;
  // Cookies the owner set survive a body this storefront cannot read: they are observed before it is.
  if (head !== undefined && onResponse !== undefined) {
    yield* onResponse(toResponse(head, null));
  }
  const ownerStatus = head?.["ontos-owner-status"];
  // An owner's refusal is held to the refusal bound, as when the storefront read the owner itself.
  const bytes = yield* readBytes(response, {
    maxBytes: ownerStatus !== undefined && ownerStatus < 400 ? RESPONSE_BYTES : ERROR_BYTES,
    operation,
  });
  if (head === undefined || ownerStatus === undefined) {
    const body = yield* parseJson(bytes).pipe(Effect.option);
    return yield* Effect.fail(failure(response, Option.getOrUndefined(body), request.path));
  }
  // A successful owner answer must be JSON; a refusal's body is read where it is.
  const parsed = parseJson(bytes);
  let body: Schema.Json | undefined;
  if (bytes.byteLength > 0) {
    body = ownerStatus < 300 ? yield* parsed : Option.getOrUndefined(yield* Effect.option(parsed));
  }
  const answer: OwnerAnswer = { body, status: ownerStatus };
  return { answer, response: toResponse(head, bytes) };
});

/** The owner's answer of a read or Action: its JSON body, or its refusal. */
const ownerBody = (
  { answer, response }: { answer: OwnerAnswer; response: Response },
  path: string,
) =>
  answer.status >= 200 && answer.status < 300
    ? Effect.succeed(answer.body ?? null)
    : Effect.fail(failure(response, answer.body, path));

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

/** One Storefront API request: its JSON answer, or the edge's declared problem as an `OntosError`. */
const storefrontRoute = Effect.fn("akros.storefrontRoute")(function* storefrontRoute(
  request: StorefrontRouteRequest,
  shopper: Shopper,
  operation: Operation,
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
  const send = (token: string) =>
    reach(`${getConfig().shellUrl}${path}`, init(token), operation, OWNER_REQUEST);
  const token = yield* accessToken(operation);
  let response = yield* send(token);
  if (response.status === 401) {
    yield* readBytes(response, { maxBytes: ERROR_BYTES, operation }).pipe(Effect.ignore);
    forgetToken(token);
    response = yield* send(yield* accessToken(operation));
  }
  const bytes = yield* readBytes(response, {
    maxBytes: response.ok ? RESPONSE_BYTES : ERROR_BYTES,
    operation,
  });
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
  await ownerWork(options, (operation) =>
    storefrontRoute({ body, idempotencyKey, method: "POST", path }, shopper, operation),
  );

/** A governed read (a question sent as `POST`, or a `GET`), retried while the refusal is recoverable. */
export const storefrontRead = async <Query>(
  path: string,
  body: (Query & GatewayRequest<Query>) | undefined,
  { shopper = noShopper, ...options }: ShopperOptions = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation) =>
    retryRead(
      operation,
      storefrontRoute(
        { body, idempotencyKey: null, method: body === undefined ? "GET" : "POST", path },
        shopper,
        operation,
      ),
    ),
  );

/** Every attempt is a fresh relay; arbitrary denials/contracts never authorize replay. */
export const readRecords = async <Query>(
  vertical: string,
  readName: string,
  query: Query & GatewayRequest<Query>,
  { shopper = noShopper, ...options }: ShopperOptions = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation) =>
    retryRead(
      operation,
      Effect.gen(function* readAttempt() {
        const name = yield* Effect.try({ catch: (cause) => cause, try: () => segment(readName) });
        const path = `/reads/${name}`;
        const relayed = yield* relayOwner(
          { body: query, idempotencyKey: null, method: "POST", owner: vertical, path },
          shopper,
          operation,
        );
        return yield* ownerBody(relayed, path);
      }),
    ),
  );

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
  /** A change's Idempotency-Key; a read sends none. */
  readonly idempotencyKey: string | null;
  readonly method: "DELETE" | "GET" | "POST" | "PUT";
  readonly origin: string;
  /** The route below `/storefront/v1`. */
  readonly path: `/${string}`;
}

const routeHeaders = (token: string, request: PortalRouteRequest) => {
  const headers = relayHeaders(token, { cookie: request.cookie, origin: request.origin });
  if (request.idempotencyKey !== null) {
    headers.set("idempotency-key", request.idempotencyKey);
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

const decodeProblemCode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String })),
);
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

/** Whether the edge refused this storefront's access token itself, so a fresh token may be tried once. */
const tokenRefused = (response: Response, bytes: Uint8Array) =>
  response.status === 401 &&
  Option.exists(
    decodeProblemCode(new TextDecoder().decode(bytes)),
    ({ code }) => code === "STOREFRONT_AUTHENTICATION_FAILED",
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
  return await ownerWork(options, (operation) => {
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

/** Mutations, including consuming GETs, are sent once. The caller owns its idempotency key. */
export const callAction = async <Payload>(
  vertical: string,
  actionSlug: string,
  payload: Payload & GatewayRequest<Payload>,
  idempotencyKey: string,
  { shopper = noShopper, ...options }: ShopperOptions = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation) =>
    Effect.gen(function* actionAttempt() {
      const path = yield* Effect.try({
        catch: (cause) => cause,
        try: () => `/${segment(vertical)}/actions/${segment(actionSlug)}`,
      });
      const relayed = yield* relayOwner(
        { body: payload, idempotencyKey, method: "POST", owner: vertical, path },
        shopper,
        operation,
      );
      return yield* ownerBody(relayed, path);
    }),
  );
