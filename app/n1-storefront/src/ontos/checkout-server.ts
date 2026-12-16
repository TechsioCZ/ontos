import {
  actionMayHaveDispatched,
  boundOwnerClient,
  recordActionDispatch,
  withActionDispatch,
  withOwnerOperation,
} from "./owner-operation";
import "server-only";
import { storefrontRoute } from "./edge";
import type { StorefrontRouteRefusal } from "./edge";
import { randomUUID } from "node:crypto";
import { cache } from "react";
import { DateTime, Effect, Match, Schema, Struct } from "effect";
import type { ApplyPlaceStorefrontOrderCommandSchema } from "@app/merchandise-storefront-contracts/storefront-order";
import {
  PlaceStorefrontOrderPayloadSchema,
  StorefrontOrderLineRequestSchema,
  StorefrontOrderResultSchema,
} from "@app/merchandise-storefront-contracts/storefront-order";
import {
  OrderContactSchema,
  OrderSchema,
} from "@app/merchandise-storefront-contracts/merchandise-model";
import {
  CheckoutRecoveryRequestSchema,
  CheckoutRequestSchema,
  CheckoutResultSchema,
} from "./checkout";
import type { CheckoutRecoveryRequest, CheckoutRequest } from "./checkout";
import type { CartScope } from "./cart-quote";
import { readConfiguration } from "./config";
import type { StorefrontConfiguration } from "./config";
import { readStorefront } from "./gateway";
import { readOrderedProducts } from "./ordered-product-server";
import { storefrontRuntime } from "./runtime";
import { createSharedRead } from "./shared-read";
import { CheckoutFailure, readCheckoutContext, sameCheckoutScope } from "./checkout-context";
import type { FulfillmentInfo } from "./fulfillment-model";
import { readPortalIdentityWithConfiguration } from "./portal-server";
import type { PortalRequestContext, PortalServerIdentity } from "./portal-server";

export { CheckoutFailure } from "./checkout-context";

export type CheckoutOptions =
  | {
      countryCodes: readonly string[];
      paymentAvailable: boolean;
      scope: CartScope;
      shippingMethods: FulfillmentInfo["shippingMethods"];
      state: "ready";
    }
  | { state: "unavailable" };

const configuration = () =>
  readConfiguration(process.env).pipe(
    Effect.mapError(() => new CheckoutFailure({ state: "unavailable" })),
  );

const sharedCheckoutOptions = createSharedRead<CheckoutOptions>();

/** Public delivery options are shared by language. The quote and order still check current rules. */
export const getCheckoutOptions = cache(
  async (locale: string): Promise<CheckoutOptions> =>
    await sharedCheckoutOptions(
      locale,
      15_000,
      async (operation) =>
        await storefrontRuntime.runPromise(
          withOwnerOperation(
            configuration().pipe(Effect.flatMap((config) => readCheckoutContext(config, locale))),
            { operation },
          ).pipe(
            Effect.match({
              onFailure: () => ({ state: "unavailable" as const }),
              onSuccess: (context) => ({
                countryCodes: context.countryCodes,
                paymentAvailable: context.paymentAvailable,
                scope: context.scope,
                shippingMethods: context.shippingMethods,
                state: "ready" as const,
              }),
            }),
          ),
        ),
      { keep: (result) => result.state === "ready" },
    ),
);

const scopedContext = (config: StorefrontConfiguration, locale: string, scope: CartScope) =>
  Effect.gen(function* scopedCheckoutContext() {
    if (scope.tenantId !== config.tenantId || scope.legalEntityId !== config.legalEntityId) {
      return yield* new CheckoutFailure({ state: "scope-mismatch" });
    }
    const context = yield* readCheckoutContext(config, locale);
    if (!sameCheckoutScope(context.scope, scope)) {
      return yield* new CheckoutFailure({ state: "scope-mismatch" });
    }
    return context;
  });

type NativeCheckoutOrder = typeof StorefrontOrderResultSchema.Type;
type GuestCommand = typeof ApplyPlaceStorefrontOrderCommandSchema.Encoded;
type MutableGuestCommand = { -readonly [Key in keyof GuestCommand]: GuestCommand[Key] };

const buyerFailure = (
  error: Effect.Error<ReturnType<typeof readPortalIdentityWithConfiguration>>,
) =>
  new CheckoutFailure({
    state: Match.value(error).pipe(
      Match.tag("PortalFailure", (failure) =>
        failure.reason === "refused" ? ("forbidden" as const) : ("unavailable" as const),
      ),
      Match.orElse(() => "unavailable" as const),
    ),
  });

/** No browser subject is trusted. A presented but unusable Portal session never becomes a guest. */
const checkoutBuyer = (config: StorefrontConfiguration, request?: PortalRequestContext) =>
  request === undefined || request.cookie === ""
    ? Effect.succeed<PortalServerIdentity>({ state: "anonymous" })
    : readPortalIdentityWithConfiguration(config, request).pipe(
        Effect.mapError(buyerFailure),
        Effect.flatMap((identity) =>
          identity.state === "admitted"
            ? Effect.succeed(identity)
            : Effect.fail(new CheckoutFailure({ state: "forbidden" })),
        ),
      );

/** The edge confirms a placed order only as one of the records Merchandise wrote; N1 checks the outcome fits. */
const correctOutcomeEvidence = (request: CheckoutRequest, order: NativeCheckoutOrder) => {
  const placed = order.outcome === "PLACED" || order.outcome === "REPLAYED";
  if (
    (request.mode === "quote" && placed) ||
    (request.mode === "place" && order.outcome === "VALID")
  ) {
    return false;
  }
  return placed
    ? order.orderId !== undefined && order.orderNumber !== undefined
    : order.orderId === undefined && order.orderNumber === undefined;
};
const correctMarketEvidence = (request: CheckoutRequest, order: NativeCheckoutOrder) => {
  if (
    order.market !== undefined &&
    (order.market.marketId !== request.scope.marketId ||
      order.market.currency !== request.scope.currency)
  ) {
    return false;
  }
  return (
    order.outcome === "REJECTED" ||
    (order.market?.configured === true &&
      order.shippingPriceMinor === request.expectedShippingPriceMinor)
  );
};
const correctLineEvidence = (request: CheckoutRequest, order: NativeCheckoutOrder) => {
  const seen = new Set<string>();
  for (const line of order.lines) {
    const identity = JSON.stringify([line.productId, line.variantId ?? null]);
    const input = request.lines.find(
      (entry) => entry.productId === line.productId && entry.variantId === line.variantId,
    );
    if (
      seen.has(identity) ||
      input === undefined ||
      input.quantity !== line.quantity ||
      (order.outcome !== "REJECTED" && input.expectedUnitPriceMinor !== line.unitPriceMinor)
    ) {
      return false;
    }
    seen.add(identity);
  }
  return order.outcome === "REJECTED" || order.lines.length === request.lines.length;
};

/** A malformed placement reply can conceal a committed order, so it must keep the submission guard. */
const confirmCheckoutResult = (request: CheckoutRequest, order: NativeCheckoutOrder) =>
  Effect.gen(function* confirmCheckoutResultProgram() {
    const failure = () =>
      new CheckoutFailure({ state: request.mode === "place" ? "uncertain" : "unavailable" });
    if (!correctOutcomeEvidence(request, order)) {
      return yield* failure();
    }
    if (!correctMarketEvidence(request, order)) {
      return yield* failure();
    }
    if (!correctLineEvidence(request, order)) {
      return yield* failure();
    }
    return yield* Schema.decodeUnknownEffect(CheckoutResultSchema)({
      issues: order.issues.map((issue) =>
        Struct.pick(issue, ["code", "currentUnitPriceMinor", "productId", "variantId"]),
      ),
      lines: order.lines,
      orderId: order.orderId ?? null,
      orderNumber: order.orderNumber ?? null,
      outcome: order.outcome,
      receipt: null,
      scope: request.scope,
      shippingPriceMinor: order.shippingPriceMinor ?? null,
      status: order.status ?? null,
      totalMinor: order.totalMinor ?? null,
      totalVatMinor: order.totalVatMinor ?? null,
    }).pipe(Effect.mapError(failure));
  });

const GuestOrderSnapshotSchema = Schema.Struct({ orders: Schema.Array(OrderSchema) });

/** Nonce is an intent locator; customer receipts additionally require the current native subject. */
const readCheckoutReceipt = (
  config: StorefrontConfiguration,
  request: CheckoutRecoveryRequest,
  buyer: PortalServerIdentity,
) =>
  Effect.gen(function* readGuestReceiptProgram() {
    const snapshot = yield* readStorefront(
      config,
      "/merchandise/records",
      {
        view: {
          includeCategories: false,
          limit: 0,
          orderClientRequestId: request.clientRequestId,
          ordersLimit: 1,
          storefront: true,
        },
      },
      GuestOrderSnapshotSchema,
    ).pipe(Effect.mapError(() => new CheckoutFailure({ state: "unavailable" })));
    if (snapshot.orders.length === 0) {
      return { state: "unconfirmed" as const };
    }
    const [order] = snapshot.orders;
    if (
      snapshot.orders.length !== 1 ||
      order === undefined ||
      order.clientRequestId !== request.clientRequestId ||
      order.channel !== "STOREFRONT" ||
      order.market?.marketId !== request.scope.marketId ||
      order.market.currency !== request.scope.currency ||
      order.pricesIncludeVat !== true ||
      order.shipping === undefined
    ) {
      return yield* new CheckoutFailure({ state: "unavailable" });
    }
    if (
      order.customerAccountId !== undefined &&
      (buyer.state !== "admitted" ||
        order.customerAccountId !== buyer.account.id ||
        order.partyId !== buyer.account.partyId)
    ) {
      return yield* new CheckoutFailure({ state: "forbidden" });
    }
    const result = yield* Schema.decodeUnknownEffect(CheckoutResultSchema)({
      issues: [],
      lines: order.lines.map((line) => ({
        lineTotalMinor: null,
        name: line.productName,
        productId: line.productId,
        quantity: line.quantity,
        sku: line.sku,
        unitPriceMinor: line.unitPriceMinor,
        ...Struct.pick(line, ["variantId", "variantName"]),
      })),
      orderId: order.id,
      orderNumber: order.number,
      outcome: "REPLAYED",
      receipt: {
        contact: order.contact ?? null,
        createdAt: DateTime.formatIso(order.createdAt),
        deliveryAddress: order.deliveryAddress ?? null,
        shippingMethod: order.shipping.method,
      },
      scope: request.scope,
      shippingPriceMinor: order.shipping.priceMinor,
      status: order.status,
      totalMinor: order.totalMinor,
      totalVatMinor: order.totalVatMinor,
    }).pipe(Effect.mapError(() => new CheckoutFailure({ state: "unavailable" })));
    const productPresentation = yield* readOrderedProducts(
      config,
      request.scope,
      result.lines.map((line) => line.productId),
    );
    return {
      result: productPresentation.length === 0 ? result : { ...result, productPresentation },
      state: "confirmed" as const,
    };
  });

export const recoverCheckoutWithConfiguration = (
  config: StorefrontConfiguration,
  input: CheckoutRecoveryRequest,
  portal?: PortalRequestContext,
) =>
  withOwnerOperation(
    Effect.gen(function* recoverCheckoutProgram() {
      const request = yield* Schema.decodeUnknownEffect(CheckoutRecoveryRequestSchema, {
        onExcessProperty: "error",
      })(input).pipe(Effect.mapError(() => new CheckoutFailure({ state: "invalid" })));
      yield* scopedContext(config, request.locale, request.scope);
      const buyer = yield* checkoutBuyer(config, portal);
      return yield* readCheckoutReceipt(config, request, buyer);
    }),
  ).pipe(
    Effect.catchTags({
      OperationError: () => Effect.fail(new CheckoutFailure({ state: "unavailable" })),
      SchemaError: () => Effect.fail(new CheckoutFailure({ state: "unavailable" })),
    }),
  );

export const recoverCheckout = (input: CheckoutRecoveryRequest, portal?: PortalRequestContext) =>
  configuration().pipe(
    Effect.flatMap((config) => recoverCheckoutWithConfiguration(config, input, portal)),
  );

const checkoutDispatchFailure = (mode: CheckoutRequest["mode"]) =>
  actionMayHaveDispatched.pipe(
    Effect.flatMap((dispatched) =>
      Effect.fail(
        new CheckoutFailure({
          state: mode === "place" && dispatched ? "uncertain" : "unavailable",
        }),
      ),
    ),
  );

/** The edge's refusal of an order by its declared problem; anything else may have placed it. */
const checkoutRefusal = <Failure extends { readonly _tag: string }>(
  error: Failure,
  mode: CheckoutRequest["mode"],
) =>
  Match.value<{ readonly _tag: string }>(error).pipe(
    Match.tag("StorefrontRouteRefusal", (refusal: StorefrontRouteRefusal) =>
      Match.value(refusal.code).pipe(
        Match.when("ACTION_PERMISSION_DENIED", () =>
          Effect.fail(new CheckoutFailure({ state: "forbidden" })),
        ),
        Match.when("CUSTOMER_SESSION_INVALID", () =>
          Effect.fail(new CheckoutFailure({ state: "forbidden" })),
        ),
        Match.when("ACTION_INVALID_INPUT", () =>
          Effect.fail(new CheckoutFailure({ state: "invalid" })),
        ),
        // Parked for approval: nothing was placed.
        Match.when("ACTION_APPROVAL_REQUIRED", () =>
          Effect.fail(new CheckoutFailure({ state: "unavailable" })),
        ),
        Match.orElse(() => checkoutDispatchFailure(mode)),
      ),
    ),
    Match.orElse(() => checkoutDispatchFailure(mode)),
  );

export const submitCheckoutWithConfiguration = (
  config: StorefrontConfiguration,
  input: CheckoutRequest,
  portal?: PortalRequestContext,
) =>
  withActionDispatch(
    withOwnerOperation(
      Effect.gen(function* submitCheckoutProgram() {
        const request = yield* Schema.decodeUnknownEffect(CheckoutRequestSchema, {
          onExcessProperty: "error",
        })(input).pipe(Effect.mapError(() => new CheckoutFailure({ state: "invalid" })));
        yield* Schema.decodeUnknownEffect(Schema.Array(StorefrontOrderLineRequestSchema))(
          request.lines,
        ).pipe(Effect.mapError(() => new CheckoutFailure({ state: "invalid" })));
        const contact = yield* Schema.decodeUnknownEffect(OrderContactSchema)({
          email: request.contact.email,
          name: `${request.contact.firstName} ${request.contact.lastName}`,
          ...Struct.pick(request.contact, ["phone"]),
        }).pipe(Effect.mapError(() => new CheckoutFailure({ state: "invalid" })));
        const context = yield* scopedContext(config, request.locale, request.scope);
        const buyer = yield* checkoutBuyer(config, portal);
        if (request.mode === "place") {
          const existing = yield* readCheckoutReceipt(config, request, buyer);
          if (existing.state === "confirmed") {
            return existing.result;
          }
        }
        if (
          request.address.country === undefined ||
          !context.countryCodes.includes(request.address.country)
        ) {
          return yield* new CheckoutFailure({ state: "invalid" });
        }
        const method = context.shippingMethods.find((entry) => entry.id === request.shippingMethod);
        if (method === undefined || method.priceMinor !== request.expectedShippingPriceMinor) {
          return yield* new CheckoutFailure({ state: "invalid" });
        }
        const quoteId = `n1-checkout-quote-${randomUUID()}`;
        const command: MutableGuestCommand = {
          _tag: "PlaceStorefrontOrder",
          billingAddress: request.address,
          clientRequestId: request.mode === "place" ? request.clientRequestId : quoteId,
          contact,
          deliveryAddress: request.address,
          dryRun: request.mode === "quote",
          expectedShippingPriceMinor: request.expectedShippingPriceMinor,
          lines: request.lines,
          marketId: context.scope.marketId,
          shippingMethod: method.id,
        };
        if (buyer.state === "admitted") {
          command.customerAccountId = buyer.account.id;
          command.partyId = buyer.account.partyId;
        }
        if (request.contact.phone !== undefined && request.contact.phone !== "") {
          command.deliveryRecipient = {
            firstName: request.contact.firstName,
            lastName: request.contact.lastName,
            phone: request.contact.phone,
          };
        }
        const payload = yield* Schema.decodeUnknownEffect(PlaceStorefrontOrderPayloadSchema)({
          command,
          // This native command explicitly ignores the aggregate revision under the head lock.
          // Keep the Core request hash stable across duplicate submissions; no browser revision is trusted.
          expectedRevision: request.mode === "place" ? 0 : context.revision,
        }).pipe(Effect.mapError(() => new CheckoutFailure({ state: "invalid" })));
        const body = yield* Schema.encodeEffect(PlaceStorefrontOrderPayloadSchema)(payload).pipe(
          Effect.mapError(() => new CheckoutFailure({ state: "invalid" })),
        );
        // A signed-in order names the admitted customer: the edge places it only for this portal session.
        const order = yield* storefrontRoute(
          config,
          {
            body,
            idempotencyKey:
              request.mode === "place" ? `n1-checkout-place-${request.clientRequestId}` : quoteId,
            method: "POST",
            path: "/orders",
            shopper: portal ?? {},
          },
          StorefrontOrderResultSchema,
          (client) =>
            boundOwnerClient(client, request.mode === "place" ? recordActionDispatch : Effect.void),
        ).pipe(Effect.catch((error) => checkoutRefusal(error, request.mode)));
        // Return commit evidence immediately. Canonical receipt enrichment is a separate read-only status call,
        // so its timeout cannot turn an already confirmed placement into an uncertain submission.
        return yield* confirmCheckoutResult(request, order);
      }),
    ).pipe(
      Effect.catchTags({
        OperationError: () => checkoutDispatchFailure(input.mode),
        SchemaError: () => Effect.fail(new CheckoutFailure({ state: "unavailable" })),
      }),
    ),
  );

export const submitCheckout = (input: CheckoutRequest, portal?: PortalRequestContext) =>
  configuration().pipe(
    Effect.flatMap((config) => submitCheckoutWithConfiguration(config, input, portal)),
  );
