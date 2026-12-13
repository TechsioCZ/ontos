import { withOwnerOperation } from "./owner-operation";
import "server-only";
import { Effect, Match, Schema } from "effect";
import type { StorefrontConfiguration } from "./config";
import { readConfiguration } from "./config";
import {
  readPortalOwnProfile,
  updatePortalOwnProfile,
  readPortalIdentityWithConfiguration,
} from "./portal-server";
import type { PortalRequestContext } from "./portal-server";
import type { StorefrontRouteRefusal } from "./storefront-route-refusal";
import { CustomerProfileSchema, CustomerProfileUpdateSchema } from "./customer-profile";
import type { CustomerProfilePageState, CustomerProfileUpdate } from "./customer-profile";
import { storefrontRuntime } from "./runtime";

export class CustomerProfileFailure extends Schema.TaggedError<CustomerProfileFailure>()(
  "CustomerProfileFailure",
  {
    state: Schema.Literals([
      "invalid",
      "anonymous",
      "forbidden",
      "conflict",
      "unavailable",
      "unconfirmed",
    ]),
  },
) {}
const configuration = () =>
  readConfiguration(process.env).pipe(
    Effect.mapError(() => new CustomerProfileFailure({ state: "unavailable" })),
  );
/** The customer's state an edge refusal of a profile route means; anything else keeps `otherwise`. */
const profileRefusalState = (
  { code }: StorefrontRouteRefusal,
  otherwise: "unavailable" | "unconfirmed",
) =>
  Match.value(code ?? "").pipe(
    Match.when(
      (value) => value === "CUSTOMER_SESSION_INVALID" || value === "CUSTOMER_SESSION_EXPIRED",
      () => "anonymous" as const,
    ),
    Match.when(
      (value) => value === "PROFILE_ACCESS_DENIED" || value === "PORTAL_ACCOUNT_DISABLED",
      () => "forbidden" as const,
    ),
    Match.when("ACTION_REVISION_CONFLICT", () => "conflict" as const),
    Match.when("ACTION_INVALID_INPUT", () => "invalid" as const),
    Match.orElse(() => otherwise),
  );

const admission = (config: StorefrontConfiguration, request: PortalRequestContext) =>
  readPortalIdentityWithConfiguration(config, request).pipe(
    Effect.mapError((problem) =>
      Match.value(problem).pipe(
        Match.tag(
          "StorefrontRouteRefusal",
          (refusal) =>
            new CustomerProfileFailure({ state: profileRefusalState(refusal, "unavailable") }),
        ),
        Match.tag(
          "PortalFailure",
          (portalFailure) =>
            new CustomerProfileFailure({
              state: portalFailure.reason === "refused" ? "forbidden" : "unavailable",
            }),
        ),
        Match.orElse(() => new CustomerProfileFailure({ state: "unavailable" })),
      ),
    ),
  );

export const readCustomerProfileWithConfiguration = (
  config: StorefrontConfiguration,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    Effect.gen(function* readCustomerProfileProgram() {
      const identity = yield* admission(config, request);
      if (identity.state === "anonymous") {
        return { state: "anonymous" as const };
      }
      const native = yield* readPortalOwnProfile(config, request).pipe(
        Effect.catch((error) =>
          Match.value(error).pipe(
            Match.tag("StorefrontRouteRefusal", (refusal) =>
              Effect.fail(
                new CustomerProfileFailure({ state: profileRefusalState(refusal, "unavailable") }),
              ),
            ),
            Match.orElse(() => Effect.fail(new CustomerProfileFailure({ state: "unavailable" }))),
          ),
        ),
      );
      const profile = yield* Schema.decodeUnknownEffect(CustomerProfileSchema)(native).pipe(
        Effect.mapError(() => new CustomerProfileFailure({ state: "unavailable" })),
      );
      return { profile, state: "ready" as const, viewerEmail: identity.account.email };
    }),
  ).pipe(
    Effect.catchTags({
      OperationError: () => Effect.fail(new CustomerProfileFailure({ state: "unavailable" })),
      SchemaError: () => Effect.fail(new CustomerProfileFailure({ state: "unavailable" })),
    }),
  );

export const readCustomerProfile = (request: PortalRequestContext) =>
  configuration().pipe(
    Effect.flatMap((config) => readCustomerProfileWithConfiguration(config, request)),
  );

export const updateCustomerProfileWithConfiguration = (
  config: StorefrontConfiguration,
  input: CustomerProfileUpdate,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    Effect.gen(function* updateCustomerProfileProgram() {
      const payload = yield* Schema.decodeUnknownEffect(CustomerProfileUpdateSchema, {
        onExcessProperty: "error",
      })(input).pipe(Effect.mapError(() => new CustomerProfileFailure({ state: "invalid" })));
      const identity = yield* admission(config, request);
      if (identity.state === "anonymous") {
        return yield* new CustomerProfileFailure({ state: "anonymous" });
      }
      // Admission consumed its assertion. The profile update always acquires a new one.
      const native = yield* updatePortalOwnProfile(config, payload, request).pipe(
        Effect.catch((error) =>
          Match.value(error).pipe(
            // A failed transport or malformed reply may follow a committed update.
            Match.tag("PortalFailure", ({ reason }) =>
              Effect.fail(
                new CustomerProfileFailure({
                  state: reason === "unconfirmed" ? "unconfirmed" : "unavailable",
                }),
              ),
            ),
            Match.tag("StorefrontRouteRefusal", (refusal) =>
              Effect.fail(
                new CustomerProfileFailure({ state: profileRefusalState(refusal, "unconfirmed") }),
              ),
            ),
            // A failed transport, unavailable owner or malformed reply may follow a committed update.
            Match.orElse(() => Effect.fail(new CustomerProfileFailure({ state: "unconfirmed" }))),
          ),
        ),
      );
      const profile = yield* Schema.decodeUnknownEffect(CustomerProfileSchema)(native).pipe(
        Effect.mapError(() => new CustomerProfileFailure({ state: "unconfirmed" })),
      );
      return { profile, state: "ready" as const };
    }),
  ).pipe(
    Effect.catchTags({
      OperationError: (error) =>
        Effect.fail(
          new CustomerProfileFailure({
            state: error.kind === "overloaded" ? "unavailable" : "unconfirmed",
          }),
        ),
      SchemaError: () => Effect.fail(new CustomerProfileFailure({ state: "unavailable" })),
    }),
  );
export const updateCustomerProfile = (
  input: CustomerProfileUpdate,
  request: PortalRequestContext,
) =>
  configuration().pipe(
    Effect.flatMap((config) => updateCustomerProfileWithConfiguration(config, input, request)),
  );

/** Safe SSR projection. A fresh read reconciles an unconfirmed update without replaying it. */
export const getCustomerProfile = async (
  request: PortalRequestContext,
): Promise<CustomerProfilePageState> =>
  await storefrontRuntime.runPromise(
    configuration().pipe(
      Effect.flatMap((config) => readCustomerProfileWithConfiguration(config, request)),
      Effect.match({
        onFailure: (error) =>
          Match.value(error.state).pipe(
            Match.when("anonymous", () => ({ state: "anonymous" as const })),
            Match.when("forbidden", () => ({ state: "forbidden" as const })),
            Match.orElse(() => ({ state: "unavailable" as const })),
          ),
        onSuccess: (value) => value,
      }),
    ),
  );
