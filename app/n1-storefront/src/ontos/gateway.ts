import "server-only";
import { randomUUID } from "node:crypto";
import { Clock, Effect, Exit, Schedule, Schema } from "effect";
import { HttpClient } from "effect/http";
import type { HttpClientResponse } from "effect/http";
import { recoverableReadAdmission } from "@ontos/storefront-runtime";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { boundedBody, withOwnerOperation } from "./owner-operation";
import { refusedToken, storefrontAccessToken, storefrontRequest } from "./edge";
import type { Shopper, StorefrontRouteRequest } from "./edge";
import type { StorefrontConfiguration } from "./config";

/** The body of a governed question: the instant of the market catalog, a product image, or a records view. */
type StorefrontQuestion =
  | { readonly at: string }
  | { readonly image: string; readonly productId: string; readonly rendition: "full" | "thumbnail" }
  | {
      readonly view: {
        readonly includeCategories: false;
        readonly limit: 0;
        readonly orderClientRequestId: string;
        readonly ordersLimit: 1;
        readonly storefront: true;
      };
    }
  | {
      readonly view: {
        readonly storefront: true;
        readonly storefrontCatalog:
          | {
              readonly categorySlug?: string;
              readonly featured?: boolean;
              readonly fields: "card" | "full";
              readonly includeCategories: boolean;
              readonly marketId: string;
              readonly page?: number;
              readonly pageSize: number;
              readonly productIds?: readonly string[];
              readonly q?: string;
              readonly slug?: string;
              readonly storefrontAppId?: string;
            }
          | {
              readonly includeCategories: false;
              /** Absent only for the company-wide catalogue revision head read. */
              readonly marketId?: string;
              readonly mode: "categories";
            };
        readonly storefrontCheckout?: true;
      };
    };

export class StorefrontReadUnavailable extends Schema.TaggedError<StorefrontReadUnavailable>()(
  "StorefrontReadUnavailable",
  {
    reason: Schema.Literals([
      "transport",
      "forbidden",
      "response",
      "contract",
      "cancelled",
      "deadline",
      "overloaded",
      "body_oversize",
    ]),
    retryable: Schema.optionalKey(Schema.Boolean),
    status: Schema.optionalKey(Schema.Number),
  },
) {}

/** The governed reads N1 makes (`/storefront/v1/...`): questions, and the signed-in customer's own orders. */
export type StorefrontReadRoute =
  | "/catalog-reads/market-catalog"
  | "/merchandise/media"
  | "/currency-aware/merchandise/records"
  | `/currency-aware/merchandise/customer-orders?${string}`;

/** The gateway's phase timings are short `name;dur=` entries; bound the value so a log line stays one line. */
const SERVER_TIMING_LOG_LIMIT = 512;

interface StorefrontReadAttempt {
  readonly attempt: number;
  readonly correlationId: string;
  /** The route without its query: the customer's order selectors are never logged. */
  readonly route: string;
  readonly startedAt: number;
}

/**
 * One Info line (visible on stage; Debug is below Effect's default minimum) per upstream attempt, so a slow render
 * explains itself by correlation id. Only closed identifiers and timings: never the key, query, body or customer data.
 */
const logStorefrontRead = (
  read: StorefrontReadAttempt,
  status: number | "transport",
  serverTiming: string | null,
) =>
  Clock.currentTimeMillis.pipe(
    Effect.flatMap((endedAt) =>
      Effect.logInfo("N1 gateway read").pipe(
        Effect.annotateLogs({
          attempt: read.attempt,
          correlationId: read.correlationId,
          durationMs: endedAt - read.startedAt,
          route: read.route,
          serverTiming:
            serverTiming === null
              ? "none"
              : serverTiming.replaceAll(/[\r\n]/gu, " ").slice(0, SERVER_TIMING_LOG_LIMIT),
          status,
        }),
      ),
    ),
  );

const decodeOwnerResponse = <A, I>(
  response: HttpClientResponse.HttpClientResponse,
  schema: Schema.Codec<A, I>,
) =>
  Effect.gen(function* decodeOwnerResponseProgram() {
    const bytes = yield* boundedBody(response).pipe(
      Effect.mapError(
        () => new StorefrontReadUnavailable({ reason: "contract", status: response.status }),
      ),
    );
    const body = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(
      new TextDecoder().decode(bytes),
    ).pipe(
      Effect.mapError(
        () =>
          new StorefrontReadUnavailable({
            reason: response.status === 401 || response.status === 403 ? "forbidden" : "contract",
            status: response.status,
          }),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* new StorefrontReadUnavailable({
        reason: response.status === 401 || response.status === 403 ? "forbidden" : "response",
        retryable: recoverableReadAdmission(response.status, body),
        status: response.status,
      });
    }
    return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
      Effect.mapError(() => new StorefrontReadUnavailable({ reason: "contract" })),
    );
  });

/**
 * One governed read of the Storefront API with the storefront's access token: a question (`POST` with its body) or a
 * `GET`; a signed-in shopper's read carries their portal session. The credential never crosses the server edge.
 */
export const readStorefront = <A, I>(
  config: StorefrontConfiguration,
  route: StorefrontReadRoute,
  question: StorefrontQuestion | undefined,
  schema: Schema.Codec<A, I>,
  { shopper, ...options }: OperationOptions & { readonly shopper?: Shopper } = {},
) =>
  withOwnerOperation(
    Effect.suspend(() => {
      // Counted per execution of this read, across its retries.
      let attempt = 0;
      return Effect.gen(function* readStorefrontProgram() {
        attempt += 1;
        const correlationId = randomUUID();
        const token = yield* storefrontAccessToken(config).pipe(
          Effect.mapError(() => new StorefrontReadUnavailable({ reason: "transport" })),
        );
        const sent: StorefrontRouteRequest =
          question === undefined
            ? { method: "GET", path: route, shopper: shopper ?? {} }
            : { body: question, method: "POST", path: route, shopper: shopper ?? {} };
        const request = storefrontRequest(config, token, sent, correlationId);
        const client = yield* HttpClient.HttpClient;
        const read: StorefrontReadAttempt = {
          attempt,
          correlationId,
          route: route.split("?", 1)[0] ?? route,
          startedAt: yield* Clock.currentTimeMillis,
        };
        const response = yield* client.execute(request).pipe(
          Effect.onExitIf(Exit.isFailure, () => logStorefrontRead(read, "transport", null)),
          Effect.mapError(() => new StorefrontReadUnavailable({ reason: "transport" })),
        );
        yield* logStorefrontRead(read, response.status, response.headers["server-timing"] ?? null);
        if (response.status === 401) {
          refusedToken(config, token);
        }
        return yield* decodeOwnerResponse(response, schema);
      }).pipe(
        Effect.retry({
          schedule: Schedule.spaced("400 millis"),
          times: 2,
          while: (error) => error.reason === "response" && error.retryable === true,
        }),
      );
    }),
    options,
  ).pipe(
    Effect.catchTags({
      OperationError: (error) => Effect.fail(new StorefrontReadUnavailable({ reason: error.kind })),
      SchemaError: () => Effect.fail(new StorefrontReadUnavailable({ reason: "contract" })),
    }),
  );
