import { boundOwnerClient, withOwnerOperation } from "./owner-operation";
import "server-only";
import { storefrontRoute } from "./edge";
import type { StorefrontRouteRefusal } from "./edge";
import { randomUUID } from "node:crypto";
import {
  PlaceStorefrontOrderPayloadSchema,
  StorefrontOrderLineRequestSchema,
  StorefrontOrderResultSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import type { StorefrontOrderResult } from "@app/merchandise-storefront-contracts/storefront-order";
import { StorefrontMarketSchema } from "@app/merchandise-storefront-contracts/market-offers";
import { Effect, Match, Schema, Struct } from "effect";
import { CartQuoteDiagnosticSchema, CartQuoteRequestSchema, CartQuoteSchema } from "./cart-quote";
import type { CartQuote, CartQuoteRequest, CartScope } from "./cart-quote";
import { CatalogResponseSchema, projectCatalog } from "./catalog-model";
import { readConfiguration } from "./config";
import type { StorefrontConfiguration } from "./config";
import { readStorefront, StorefrontReadUnavailable } from "./gateway";
import { readCheckoutContext } from "./checkout-context";
import { selectMarket } from "./market";
import { readCurrentMarketCatalog, readSharedMarketCatalog } from "./market-catalog-read";

export class CartQuoteFailure extends Schema.TaggedError<CartQuoteFailure>()("CartQuoteFailure", {
  diagnostic: Schema.optionalKey(CartQuoteDiagnosticSchema),
  state: Schema.Literals(["unavailable", "invalid", "forbidden", "scope-mismatch"]),
}) {}
const scopeMismatchState = "scope-mismatch";
const contextReadUnavailableDiagnostic = "context-read-unavailable";
/** A dry run places nothing: no order id or number, and only a verdict. */
const DryRunEvidenceSchema = Schema.Struct({
  ...StorefrontOrderResultSchema.fields,
  orderId: Schema.optionalKey(Schema.Never),
  orderNumber: Schema.optionalKey(Schema.Never),
  outcome: Schema.Literals(["VALID", "REJECTED"]),
});
const OwnerSnapshotSchema = Schema.Struct({
  market: StorefrontMarketSchema,
  revision: Schema.Int.check(Schema.isBetween({ maximum: Number.MAX_SAFE_INTEGER, minimum: 0 })),
});
const sameScope = (left: CartScope, right: CartScope) =>
  left.tenantId === right.tenantId &&
  left.legalEntityId === right.legalEntityId &&
  left.marketId === right.marketId &&
  left.currency === right.currency;
const readQuoteContext = (
  config: StorefrontConfiguration,
  locale: string,
  readMarkets: typeof readCurrentMarketCatalog | typeof readSharedMarketCatalog,
) =>
  Effect.gen(function* readQuoteContextProgram() {
    const { markets, now } = yield* readMarkets(config);
    const market = yield* selectMarket(markets, config, locale, now);
    const snapshot = yield* readStorefront(
      config,
      "/currency-aware/merchandise/records",
      {
        view: {
          storefront: true,
          storefrontCatalog: {
            fields: "card",
            includeCategories: false,
            marketId: market.marketRef.resourceId,
            pageSize: 1,
            storefrontAppId: config.appId,
          },
        },
      },
      OwnerSnapshotSchema,
    );
    if (!snapshot.market.configured || snapshot.market.marketId !== market.marketRef.resourceId) {
      return yield* new CartQuoteFailure({ state: "unavailable" });
    }
    const scope: CartScope = {
      currency: snapshot.market.currency,
      legalEntityId: config.legalEntityId,
      marketId: snapshot.market.marketId,
      tenantId: config.tenantId,
    };
    return { revision: snapshot.revision, scope };
  }).pipe(
    Effect.catchTags({
      StorefrontMarketUnavailable: () =>
        Effect.fail(
          new CartQuoteFailure({
            diagnostic: contextReadUnavailableDiagnostic,
            state: "unavailable",
          }),
        ),
      StorefrontReadUnavailable: (error) =>
        Effect.fail(
          new CartQuoteFailure({
            diagnostic:
              error.reason === "forbidden"
                ? "context-read-forbidden"
                : contextReadUnavailableDiagnostic,
            state: error.reason === "forbidden" ? "forbidden" : "unavailable",
          }),
        ),
    }),
  );

/** Current stock hints bound the quantity controls; the native quote remains order authority. */
const readCartStocks = (config: StorefrontConfiguration, request: CartQuoteRequest) =>
  Effect.gen(function* readCartStocksProgram() {
    const productIds = [...new Set(request.lines.map((line) => line.productId))];
    const stocks: NonNullable<CartQuote["stocks"]>[number][] = [];
    for (let offset = 0; offset < productIds.length; offset += 24) {
      const chunk = productIds.slice(offset, offset + 24);
      const requestedIds = new Set<string>(chunk);
      const body = yield* readStorefront(
        config,
        "/currency-aware/merchandise/records",
        {
          view: {
            storefront: true,
            storefrontCatalog: {
              fields: "full",
              includeCategories: false,
              marketId: request.scope.marketId,
              pageSize: chunk.length,
              productIds: chunk,
            },
          },
        },
        CatalogResponseSchema,
      );
      if (
        !body.market.configured ||
        body.market.marketId !== request.scope.marketId ||
        body.market.currency !== request.scope.currency ||
        body.products.some((product) => !requestedIds.has(product.id)) ||
        new Set(body.products.map((product) => product.id)).size !== body.products.length
      ) {
        return yield* new StorefrontReadUnavailable({ reason: "contract" });
      }
      const { details } = projectCatalog(body, []);
      for (const line of request.lines.filter((entry) => requestedIds.has(entry.productId))) {
        const product = details.find((entry) => entry.id === line.productId);
        let stockQuantity = product?.stockQuantity ?? null;
        if (line.variantId !== undefined) {
          const variants =
            product?.variants.filter((variant) => variant.id === line.variantId) ?? [];
          stockQuantity = variants.length === 1 ? (variants[0]?.stockQuantity ?? null) : null;
        }
        stocks.push({
          ...Struct.pick(line, ["productId", "variantId"]),
          stockQuantity,
        });
      }
    }
    return yield* Schema.decodeUnknownEffect(CartQuoteSchema.fields.stocks)(stocks);
  }).pipe(
    Effect.timeout("2 seconds"),
    Effect.match({ onFailure: () => null, onSuccess: (stocks) => stocks }),
  );

/** Fresh server-only scope for SSR. No browser identity, catalog fallback or cached market is accepted. */
export const getCartScope = (locale: string) =>
  withOwnerOperation(
    Effect.gen(function* getCartScopeProgram() {
      yield* Schema.decodeUnknownEffect(Schema.Literals(["cs", "en"]))(locale).pipe(
        Effect.mapError(() => new CartQuoteFailure({ state: "invalid" })),
      );
      const config = yield* readConfiguration(process.env).pipe(
        Effect.mapError(() => new CartQuoteFailure({ state: "unavailable" })),
      );
      return (yield* readQuoteContext(config, locale, readSharedMarketCatalog)).scope;
    }),
  ).pipe(
    Effect.catchTags({
      OperationError: () => Effect.fail(new CartQuoteFailure({ state: "unavailable" })),
      SchemaError: () => Effect.fail(new CartQuoteFailure({ state: "unavailable" })),
    }),
  );

/** Require a dry run matching the requested shipping; goods-only callers still require zero shipping. */
export const confirmCartQuote = (
  scope: CartScope,
  result: StorefrontOrderResult,
  shipping?: CartQuoteRequest["shipping"],
) =>
  Effect.gen(function* confirmCartQuoteProgram() {
    const order = yield* Schema.decodeUnknownEffect(DryRunEvidenceSchema)(result).pipe(
      Effect.mapError(() => new CartQuoteFailure({ state: "unavailable" })),
    );
    if (
      order.market !== undefined &&
      (order.market.marketId !== scope.marketId || order.market.currency !== scope.currency)
    ) {
      return yield* new CartQuoteFailure({ state: scopeMismatchState });
    }
    const totalsConfirmed =
      order.shippingPriceMinor === (shipping?.expectedPriceMinor ?? 0) &&
      order.market?.configured !== false;
    if (
      order.outcome === "VALID" &&
      (!totalsConfirmed ||
        order.totalMinor === undefined ||
        order.totalVatMinor === undefined ||
        order.issues.length !== 0)
    ) {
      return yield* new CartQuoteFailure({ state: "unavailable" });
    }
    const quote = {
      issues: order.issues.map((issue) =>
        Struct.pick(issue, ["code", "currentUnitPriceMinor", "productId", "variantId"]),
      ),
      outcome: order.outcome,
      scope,
      totalMinor: totalsConfirmed ? (order.totalMinor ?? null) : null,
      totalVatMinor: totalsConfirmed ? (order.totalVatMinor ?? null) : null,
    };
    const priced =
      shipping === undefined
        ? quote
        : { ...quote, shippingPriceMinor: totalsConfirmed ? order.shippingPriceMinor : null };
    return yield* Schema.decodeUnknownEffect(CartQuoteSchema)(priced).pipe(
      Effect.mapError(() => new CartQuoteFailure({ state: "unavailable" })),
    );
  });

/** Only the edge's declared code and status and closed tags enter logs, never the request, body or cause. */
const logNativeQuoteFailure = <Failure extends { readonly _tag: string }>(error: Failure) =>
  Effect.logWarning("N1 cart quote native request failed").pipe(
    Effect.annotateLogs({
      nativeCode: Match.value<{ readonly _tag: string }>(error).pipe(
        Match.tag(
          "StorefrontRouteRefusal",
          (refusal: StorefrontRouteRefusal) => refusal.code ?? "none",
        ),
        Match.orElse(() => "other"),
      ),
      nativeTag: error._tag,
      operation: "cart-quote",
      upstreamStatus: Match.value<{ readonly _tag: string }>(error).pipe(
        Match.tag("StorefrontRouteRefusal", (refusal: StorefrontRouteRefusal) => refusal.status),
        Match.orElse(() => "none"),
      ),
    }),
  );

export const quoteCart = (input: CartQuoteRequest) =>
  withOwnerOperation(
    Effect.gen(function* quoteCartProgram() {
      const request = yield* Schema.decodeUnknownEffect(CartQuoteRequestSchema, {
        onExcessProperty: "error",
      })(input).pipe(Effect.mapError(() => new CartQuoteFailure({ state: "invalid" })));
      // The public owner has tighter quantity bounds than the cart's storage envelope. Refuse them before any HTTP.
      yield* Schema.decodeUnknownEffect(Schema.Array(StorefrontOrderLineRequestSchema))(
        request.lines,
      ).pipe(Effect.mapError(() => new CartQuoteFailure({ state: "invalid" })));
      const config = yield* readConfiguration(process.env).pipe(
        Effect.mapError(() => new CartQuoteFailure({ state: "unavailable" })),
      );
      if (
        request.scope.tenantId !== config.tenantId ||
        request.scope.legalEntityId !== config.legalEntityId
      ) {
        return yield* new CartQuoteFailure({ state: scopeMismatchState });
      }
      const snapshot = yield* request.shipping === undefined
        ? readQuoteContext(config, request.locale, readCurrentMarketCatalog).pipe(
            Effect.map((context) => ({ ...context, shippingMethods: [] })),
          )
        : readCheckoutContext(config, request.locale).pipe(
            Effect.catchTag("CheckoutFailure", (error) =>
              Effect.fail(
                new CartQuoteFailure({
                  diagnostic:
                    error.state === "forbidden"
                      ? "context-read-forbidden"
                      : contextReadUnavailableDiagnostic,
                  state: error.state === "forbidden" ? "forbidden" : "unavailable",
                }),
              ),
            ),
          );
      if (request.shipping !== undefined) {
        const method = snapshot.shippingMethods.find(
          (entry) => entry.id === request.shipping?.method,
        );
        if (method === undefined || method.priceMinor !== request.shipping.expectedPriceMinor) {
          return yield* new CartQuoteFailure({ state: "invalid" });
        }
      }
      if (!sameScope(snapshot.scope, request.scope)) {
        return yield* new CartQuoteFailure({ state: scopeMismatchState });
      }
      const requestId = `n1-quote-${randomUUID()}`;
      const payload = yield* Schema.decodeUnknownEffect(PlaceStorefrontOrderPayloadSchema)({
        command: {
          _tag: "PlaceStorefrontOrder",
          clientRequestId: requestId,
          dryRun: true,
          expectedShippingPriceMinor: request.shipping?.expectedPriceMinor ?? 0,
          lines: request.lines,
          marketId: snapshot.scope.marketId,
          shippingMethod: request.shipping?.method ?? "OSOBNI_ODBER",
        },
        expectedRevision: snapshot.revision,
      }).pipe(
        Effect.flatMap(Schema.encodeEffect(PlaceStorefrontOrderPayloadSchema)),
        Effect.mapError(() => new CartQuoteFailure({ state: "invalid" })),
      );
      const correlationId = randomUUID();
      const result = yield* storefrontRoute(
        config,
        {
          body: payload,
          correlationId,
          idempotencyKey: requestId,
          method: "POST",
          path: "/currency-aware/orders",
        },
        StorefrontOrderResultSchema,
        (client) => boundOwnerClient(client),
      ).pipe(
        Effect.tapError((error) =>
          logNativeQuoteFailure(error).pipe(Effect.annotateLogs({ correlationId })),
        ),
        Effect.catch((error) =>
          Match.value(error).pipe(
            Match.tag("StorefrontRouteRefusal", (refusal) =>
              Effect.fail(
                refusal.code === "ACTION_PERMISSION_DENIED"
                  ? new CartQuoteFailure({
                      diagnostic: "native-action-forbidden",
                      state: "forbidden",
                    })
                  : new CartQuoteFailure({
                      diagnostic: "native-action-unavailable",
                      state: "unavailable",
                    }),
              ),
            ),
            Match.orElse(() =>
              Effect.fail(
                new CartQuoteFailure({
                  diagnostic: "native-action-unavailable",
                  state: "unavailable",
                }),
              ),
            ),
          ),
        ),
      );
      const quote = yield* confirmCartQuote(snapshot.scope, result, request.shipping);
      const stocks = request.shipping === undefined ? yield* readCartStocks(config, request) : null;
      return stocks === null || stocks === undefined ? quote : { ...quote, stocks };
    }),
  ).pipe(
    Effect.catchTags({
      OperationError: () => Effect.fail(new CartQuoteFailure({ state: "unavailable" })),
      SchemaError: () => Effect.fail(new CartQuoteFailure({ state: "unavailable" })),
    }),
  );
