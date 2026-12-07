import { hasRenderLifetime, renderOperation } from "./render-operation";
import "server-only";
import { Effect, Option, Schedule, Schema, SchemaGetter } from "effect";
import { randomUUID } from "node:crypto";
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
const GATEWAY_CONTEXT_PATH = "/shell-super-app-api/auth/api-key/gateway-context";
const GATEWAY_READ_PATH = "/shell-super-app-api/auth/api-key/gateway-read";
const admission = createAdmission();
const workPool = createWorkPool();
type GatewayPhase = "gateway-context" | "gateway-read" | "owner-request";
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
const GatewayContextSchema = Schema.Struct({
  apiBaseUrl: Schema.String.check(Schema.isStartingWith("/shell-super-app-api/")),
  compositionRevision: Schema.String.check(Schema.isPattern(/^[\da-f]{64}$/u)),
  expiresAt: Schema.Int,
  token: Schema.String.check(Schema.isMinLength(1)),
});
type GatewayContext = Pick<
  typeof GatewayContextSchema.Type,
  "apiBaseUrl" | "compositionRevision" | "token"
>;
type GatewayRequest<Value> = Value extends (...args: never[]) => void
  ? never
  : Value extends readonly (infer Item)[]
    ? readonly GatewayRequest<Item>[]
    : Value extends object
      ? { readonly [Key in keyof Value]: GatewayRequest<Value[Key]> }
      : Value extends Schema.Json | undefined
        ? Value
        : never;
interface GatewayReadRequest<Query> {
  readonly audience: string;
  readonly legalEntityId?: string;
  readonly query: Query;
  readonly readName: string;
}
type CredentialRequest<Query> =
  | Pick<GatewayReadRequest<Query>, "audience" | "legalEntityId">
  | GatewayReadRequest<Query>;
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

const credentialRequest = Effect.fn("akros.credentialRequest")(function* credentialRequest<Query>(
  path: typeof GATEWAY_CONTEXT_PATH | typeof GATEWAY_READ_PATH,
  body: CredentialRequest<Query>,
  operation: Operation,
) {
  const config = getConfig();
  if (config.apiKey === undefined) {
    return yield* Effect.fail(
      new OntosError(
        "ONTOS_AKROS_STOREFRONT_API_KEY is not configured",
        503,
        "storefront_not_configured",
      ),
    );
  }
  return yield* reach(
    `${config.shellUrl}${path}`,
    {
      body: JSON.stringify(body),
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey,
        "x-correlation-id": randomUUID(),
      },
      method: "POST",
      redirect: "manual",
    },
    operation,
    path === GATEWAY_CONTEXT_PATH ? "gateway-context" : "gateway-read",
  );
});
const parseContext = (body: Schema.Json): GatewayContext => {
  const context = Schema.decodeUnknownOption(GatewayContextSchema)(body);
  if (Option.isNone(context)) {
    throw new OntosError("Gateway context response is malformed", 502, "gateway_context_malformed");
  }
  return {
    apiBaseUrl: context.value.apiBaseUrl,
    compositionRevision: context.value.compositionRevision,
    token: context.value.token,
  };
};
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
const parseResponse = Effect.fn("akros.parseResponse")(function* parseResponse(
  response: Response,
  path: string,
  operation: Operation,
) {
  const bytes = yield* readBytes(response, {
    maxBytes: response.ok ? RESPONSE_BYTES : ERROR_BYTES,
    operation,
  });
  if (!response.ok) {
    const body = yield* parseJson(bytes).pipe(Effect.option);
    return yield* Effect.fail(failure(response, Option.getOrUndefined(body), path));
  }
  return yield* parseJson(bytes);
});
const mintContext = Effect.fn("akros.mintContext")(function* mintContext(
  audience: string,
  operation: Operation,
) {
  const response = yield* credentialRequest(
    GATEWAY_CONTEXT_PATH,
    { audience, legalEntityId: getConfig().legalEntityId },
    operation,
  );
  const body = yield* parseResponse(response, GATEWAY_CONTEXT_PATH, operation);
  return yield* Effect.try({ catch: (cause) => cause, try: () => parseContext(body) });
});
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

/** Every attempt issues/redeems a new assertion; arbitrary denials/contracts never authorize replay. */
export const readRecords = async <Query>(
  vertical: string,
  readName: string,
  query: Query & GatewayRequest<Query>,
  { company = true, ...options }: OperationOptions & { company?: boolean } = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation) =>
    retryRead(
      operation,
      Effect.gen(function* readAttempt() {
        const name = yield* Effect.try({ catch: (cause) => cause, try: () => segment(readName) });
        const path = `/reads/${name}`;
        const audience = { audience: vertical };
        const scope = company
          ? { ...audience, legalEntityId: getConfig().legalEntityId }
          : audience;
        const target = { ...scope, readName: name };
        const response = yield* credentialRequest(
          GATEWAY_READ_PATH,
          { ...target, query },
          operation,
        );
        // Drain/validate the bounded body even if the assertion header is absent or malformed.
        const body = yield* parseResponse(response, path, operation);
        const encoded = response.headers.get("x-ontos-gateway-context");
        if (encoded === null) {
          return yield* Effect.fail(
            new OntosError(
              "Gateway read response has no assertion",
              502,
              "gateway_context_malformed",
            ),
          );
        }
        yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayContextSchema))(
          encoded,
        ).pipe(
          Effect.mapError(
            () =>
              new OntosError(
                "Gateway context response is malformed",
                502,
                "gateway_context_malformed",
              ),
          ),
        );
        return body;
      }),
    ),
  );

const safeAccountRead = (path: string, init: RequestInit) =>
  (init.method ?? "GET") === "GET" &&
  init.body === undefined &&
  [
    "/api/portal-auth/customer-account",
    "/api/portal-auth/enrollment/current",
    "/api/portal-auth/customer-consent",
  ].includes(path);

export interface OwnerRequestOptions extends OperationOptions {
  /** Native response observation precedes body bounds, parsing and the operation's final deadline check. */
  readonly onResponse?: (response: Response) => Effect.Effect<void>;
}

/** Buffer before returning: the deadline/permit cover the body, not just response headers. */
export const ownerRequest = async (
  vertical: string,
  path: string,
  init: RequestInit,
  options: OwnerRequestOptions = {},
): Promise<Response> => {
  if (!path.startsWith("/api/") || path.includes("..")) {
    throw new Error("Invalid owner path");
  }
  const signal =
    init.signal && options.signal
      ? AbortSignal.any([init.signal, options.signal])
      : (init.signal ?? options.signal);
  const ownerOptions = { ...options };
  if (signal !== undefined && signal !== null) {
    ownerOptions.signal = signal;
  }
  return await ownerWork(ownerOptions, (operation) => {
    const attempt = Effect.gen(function* ownerAttempt() {
      const context = yield* mintContext(vertical, operation);
      const response = yield* reach(
        `${getConfig().shellUrl}${context.apiBaseUrl}${path}`,
        {
          ...init,
          cache: "no-store",
          headers: {
            ...Object.fromEntries(new Headers(init.headers)),
            authorization: `Bearer ${context.token}`,
            "x-correlation-id": randomUUID(),
            "x-ontos-composition-revision": context.compositionRevision,
          },
          redirect: "manual",
        },
        operation,
        "owner-request",
        options.onResponse,
      );
      const bytes = yield* readBytes(response, {
        maxBytes: response.ok ? RESPONSE_BYTES : ERROR_BYTES,
        operation,
      });
      let body: Schema.Json | undefined;
      if (bytes.byteLength > 0 && response.headers.get("content-type")?.includes("json") === true) {
        const parsed = yield* response.ok
          ? parseJson(bytes).pipe(Effect.map(Option.some))
          : parseJson(bytes).pipe(Effect.option);
        body = Option.getOrUndefined(parsed);
      }
      if (safeAccountRead(path, init) && recoverableRefusal({ body, status: response.status })) {
        return yield* Effect.fail(failure(response, body, path));
      }
      return new Response([204, 205, 304].includes(response.status) ? null : bytes, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      });
    });
    return safeAccountRead(path, init) ? retryRead(operation, attempt) : attempt;
  });
};

/** Mutations, including consuming GETs, are sent once. The caller owns its idempotency key. */
export const callAction = async <Payload>(
  vertical: string,
  actionSlug: string,
  payload: Payload & GatewayRequest<Payload>,
  idempotencyKey: string,
  options: OperationOptions = {},
): Promise<Schema.Json> =>
  await ownerWork(options, (operation) =>
    Effect.gen(function* actionAttempt() {
      const context = yield* mintContext(vertical, operation);
      const path = yield* Effect.try({
        catch: (cause) => cause,
        try: () => `/${segment(vertical)}/actions/${segment(actionSlug)}`,
      });
      const response = yield* reach(
        `${getConfig().shellUrl}${context.apiBaseUrl}${path}`,
        {
          body: JSON.stringify(payload),
          cache: "no-store",
          headers: {
            authorization: `Bearer ${context.token}`,
            "content-type": "application/json",
            "idempotency-key": idempotencyKey,
            "x-correlation-id": randomUUID(),
            "x-ontos-composition-revision": context.compositionRevision,
          },
          method: "POST",
          redirect: "manual",
        },
        operation,
        "owner-request",
      );
      return yield* parseResponse(response, path, operation);
    }),
  );
