import { boundOwnerClient, ResponseHeadObserver, withOwnerOperation } from "./owner-operation";
import "server-only";
import { storefrontRoute } from "./edge";
import type { StorefrontRouteRequest } from "./edge";
import { createHmac, randomUUID } from "node:crypto";
import { Effect, Match, Option, Redacted, Schema, Struct } from "effect";
import type { HttpClientResponse } from "effect/http";
import type { OperationError } from "@ontos/storefront-runtime";
import type { StorefrontConfiguration } from "./config";
import { readConfiguration } from "./config";
import type { PortalLogin, PortalOutcome, PortalRegistration } from "./portal";
import type { CustomerAddressCommand } from "./customer-addresses";
import {
  decodePortalAdmission,
  enrollmentBody,
  loginWithPortalOwner,
  mergePortalCookies,
  portalCookie,
  portalEnrollmentIdempotencyKey,
  portalEnrollmentProgress,
  PortalFailure,
  portalSetCookies,
  registerWithPortalOwner,
  verifyEmailWithPortalOwner,
} from "./portal-model";
import type { StorefrontRouteRefusal } from "./storefront-route-refusal";

/*
 * N1's access to the Commerce Portal realm: the Storefront API's governed demo portal routes (`portal-account` reads,
 * `portal-account-changes` changes, `customer-enrollments` start), with the storefront's access token, the shopper's
 * portal cookies and origin. The realm proves the session itself and hands its cookies back in
 * `Ontos-Portal-Set-Cookies`, which this server keeps for the browser.
 */

export interface PortalRequestContext {
  cookie: string;
  readonly origin: string;
  /** The delay the edge stated with its last refusal, if any. */
  retryAfterSeconds?: number;
  readonly setCookies: string[];
}
export const portalRequestContext = (
  origin: string,
  cookie: string | undefined,
): PortalRequestContext => ({ cookie: portalCookie(cookie), origin, setCookies: [] });

const decodeRealmCookies = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const decodeRetryAfter = Schema.decodeUnknownOption(Schema.NumberFromString.check(Schema.isInt()));

/** The realm's cookies and the edge's delay of one answer, kept on the shopper's request. */
const observeAnswer =
  (request: PortalRequestContext) => (response: HttpClientResponse.HttpClientResponse) =>
    Effect.sync(() => {
      // Each bound of the storefront's client observes the same answer; a cookie is kept once.
      const updates = portalSetCookies(
        Option.getOrElse(
          decodeRealmCookies(response.headers["ontos-portal-set-cookies"]),
          () => [],
        ),
      ).filter((cookie) => !request.setCookies.includes(cookie));
      request.setCookies.push(...updates);
      request.cookie = mergePortalCookies(request.cookie, updates);
      const delay = decodeRetryAfter(response.headers["retry-after"]);
      if (Option.isSome(delay)) {
        request.retryAfterSeconds = delay.value;
      }
    });

/** One portal route: a read, or a change sent once with its own Idempotency-Key. */
interface PortalRoute {
  readonly body?: Schema.Json;
  readonly change: boolean;
  readonly idempotencyKey?: string;
  readonly method: StorefrontRouteRequest["method"];
  readonly path: string;
}

/** The route as the edge's client sends it: a change with its own Idempotency-Key, with the shopper's session. */
const routeRequest = (
  route: PortalRoute,
  request?: PortalRequestContext,
): StorefrontRouteRequest => {
  const sent: StorefrontRouteRequest = {
    ...Struct.pick(route, ["body", "method", "path"]),
    shopper: request === undefined ? {} : { cookie: request.cookie, origin: request.origin },
  };
  return route.change ? { ...sent, idempotencyKey: route.idempotencyKey ?? randomUUID() } : sent;
};

/**
 * One portal route for the shopper: its answer decoded with `answer`, the edge's refusal as `StorefrontRouteRefusal`,
 * and any transport or decoding failure as `PortalFailure` (`unconfirmed` for a change, which may have been made).
 */
const portalRoute = <Answer, Encoded>(
  config: StorefrontConfiguration,
  route: PortalRoute,
  answer: Schema.Codec<Answer, Encoded>,
  request?: PortalRequestContext,
) =>
  storefrontRoute(config, routeRequest(route, request), answer, (client) =>
    boundOwnerClient(client),
  ).pipe(
    // The realm's cookies are observed at header receipt, before the body bound: they survive a body it refuses.
    Effect.updateService(ResponseHeadObserver, (observer) =>
      request === undefined ? observer : observeAnswer(request),
    ),
    // The Shell refused the storefront's own credential: nothing was sent to the realm.
    Effect.catchTag("StorefrontAccessUnavailable", ({ status }) => {
      const refused = status === 401 || status === 403;
      return Effect.logWarning("N1 Portal request refused").pipe(
        Effect.annotateLogs({
          operation: "access-token",
          reason: refused ? "forbidden" : "unavailable",
        }),
        Effect.andThen(
          Effect.fail(
            refused
              ? new PortalFailure({ diagnostic: "gateway-context-forbidden", reason: "refused" })
              : new PortalFailure({ reason: "unavailable" }),
          ),
        ),
      );
    }),
    // Any other failure of the transport or of the answer: a change may have been made.
    Effect.mapError((failure) =>
      Match.value(failure).pipe(
        Match.tag(
          "StorefrontRouteRefusal",
          (refusal): PortalFailure | StorefrontRouteRefusal => refusal,
        ),
        Match.tag("PortalFailure", (portal): PortalFailure | StorefrontRouteRefusal => portal),
        Match.orElse(
          (): PortalFailure | StorefrontRouteRefusal =>
            new PortalFailure({ reason: route.change ? "unconfirmed" : "unavailable" }),
        ),
      ),
    ),
  );

const configuration = readConfiguration(process.env).pipe(
  Effect.mapError(() => new PortalFailure({ reason: "unavailable" })),
);

const RecoveryStartedSchema = Schema.Struct({
  outcome: Schema.Literal("ACCOUNT_RECOVERY_STARTED"),
});
const RecoveredSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT") }),
  Schema.Struct({
    conflictClass: Schema.String,
    outcome: Schema.Literal("ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED"),
  }),
]);
const VerifiedSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("EMAIL_VERIFICATION_COMPLETED_SAME_SUBJECT") }),
  Schema.Struct({
    conflictClass: Schema.String,
    outcome: Schema.Literal("ACCOUNT_RECOVERY_RECONCILIATION_REQUIRED"),
  }),
]);

/** Recovery carries no browser session: neither staff nor Portal cookies travel. */
export const requestPasswordResetWithOwner = (
  config: StorefrontConfiguration,
  email: string,
  origin: string,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      { body: { email }, change: true, method: "POST", path: "/password-reset-requests" },
      RecoveryStartedSchema,
      portalRequestContext(origin, ""),
    ),
  );
export const resetPasswordWithOwner = (
  config: StorefrontConfiguration,
  newPassword: Redacted.Redacted,
  token: Redacted.Redacted,
  origin: string,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      {
        body: { newPassword: Redacted.value(newPassword), token: Redacted.value(token) },
        change: true,
        method: "POST",
        path: "/password-resets",
      },
      RecoveredSchema,
      portalRequestContext(origin, ""),
    ),
  );
/** Provider mail links target this public path. The token is the only browser authority; it is consumed once. */
export const verifyPortalEmailServer = (token: string, origin: string) =>
  withOwnerOperation(
    verifyEmailWithPortalOwner(
      Effect.gen(function* verifyPortalEmailProgram() {
        const config = yield* configuration;
        return yield* portalRoute(
          config,
          { body: { token }, change: true, method: "POST", path: "/email-verifications" },
          VerifiedSchema,
          portalRequestContext(origin, ""),
        );
      }),
    ),
  );

const nonempty = Schema.String.check(Schema.isMinLength(1));
const ProfileSchema = Schema.Struct({
  contactEmail: Schema.String,
  displayName: Schema.String,
  phone: Schema.String,
  version: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
});
export type PortalOwnProfile = typeof ProfileSchema.Type;
const PostalAddressSchema = Schema.Struct({
  addressLine1: Schema.String,
  addressLine2: Schema.optionalKey(Schema.String),
  city: Schema.String,
  countryCode: Schema.String,
  postalCode: Schema.String,
  region: Schema.optionalKey(Schema.String),
});
const AddressBookSchema = Schema.Struct({
  addresses: Schema.Array(
    Schema.Struct({
      addressId: nonempty,
      label: Schema.optionalKey(Schema.String),
      postalAddress: Schema.optionalKey(PostalAddressSchema),
      purposes: Schema.Array(Schema.Literals(["BILLING", "DELIVERY"])),
      revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      source: Schema.Literals(["PARTY", "STOREFRONT"]),
    }),
  ),
  defaults: Schema.Struct({
    billing: Schema.optionalKey(nonempty),
    delivery: Schema.optionalKey(nonempty),
    revision: Schema.Int,
  }),
});
export type PortalOwnAddressBook = typeof AddressBookSchema.Type;
const AddressSavedSchema = Schema.Struct({ outcome: Schema.Literal("SAVED") });
const EnrollmentSchema = Schema.Struct({
  revision: Schema.Int,
  state: Schema.Literals([
    "IN_PROGRESS",
    "VERIFICATION_REQUIRED",
    "COMPLETE",
    "RECONCILIATION_REQUIRED",
    "TERMINATED",
  ]),
});
const SignedInSchema = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("SESSION_CREATED") }),
  Schema.Struct({
    methods: Schema.Array(Schema.Literals(["otp", "totp"])),
    outcome: Schema.Literal("MFA_REQUIRED"),
  }),
]);
const EnrollmentStartedSchema = Schema.Struct({
  outcome: Schema.Literals(["CREATED", "EXISTING"]),
  state: EnrollmentSchema.fields.state,
});

interface PortalAccountIdentity {
  readonly email: string;
  readonly id: string;
  readonly name: string;
  readonly partyId: string;
  readonly tenantId: string;
}
export type PortalServerIdentity =
  | { readonly account: PortalAccountIdentity; readonly state: "admitted" }
  | { readonly state: "anonymous" };

/** The native account subject stays on the server; a browser's claimed IDs are never an input. */
export const readPortalIdentityWithConfiguration = (
  config: StorefrontConfiguration,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      { change: false, method: "GET", path: "/portal-account" },
      Schema.Unknown,
      request,
    ).pipe(
      Effect.flatMap(decodePortalAdmission),
      Effect.flatMap((observation): Effect.Effect<PortalServerIdentity, PortalFailure> => {
        if (observation.state === "anonymous") {
          return Effect.succeed({ state: "anonymous" });
        }
        if (observation.account.tenantId !== config.tenantId) {
          return Effect.fail(new PortalFailure({ reason: "unconfirmed" }));
        }
        return Effect.succeed({ account: observation.account, state: "admitted" });
      }),
    ),
  );
const readAdmission = (config: StorefrontConfiguration, request: PortalRequestContext) =>
  readPortalIdentityWithConfiguration(config, request).pipe(
    Effect.map((identity): PortalOutcome =>
      identity.state === "anonymous"
        ? { state: "anonymous" }
        : {
            // Opaque presentation identity only; native subjects and authority remain server-owned.
            customerKey: createHmac("sha256", config.clientSecret)
              .update(
                JSON.stringify([
                  config.appId,
                  config.tenantId,
                  config.legalEntityId,
                  identity.account.id,
                ]),
              )
              .digest("hex"),
            email: identity.account.email,
            name: identity.account.name,
            state: "admitted",
          },
    ),
  );
/** Own-profile operations share the Portal transport boundary; consumers never construct a client. */
export const readPortalOwnProfile = (
  config: StorefrontConfiguration,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      { change: false, method: "GET", path: "/portal-account/profile" },
      ProfileSchema,
      request,
    ),
  );
export const updatePortalOwnProfile = (
  config: StorefrontConfiguration,
  payload: PortalOwnProfile,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      { body: { ...payload }, change: true, method: "PUT", path: "/portal-account/profile" },
      ProfileSchema,
      request,
    ),
  );
/** The realm derives the address-book subject from the live Portal session. */
export const readPortalOwnAddressBook = (
  config: StorefrontConfiguration,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      { change: false, method: "GET", path: "/portal-account/addresses" },
      AddressBookSchema,
      request,
    ),
  );
export const changePortalOwnAddressBook = (
  config: StorefrontConfiguration,
  payload: CustomerAddressCommand,
  request: PortalRequestContext,
) =>
  withOwnerOperation(
    portalRoute(
      config,
      {
        body: { ...payload },
        change: true,
        method: "POST",
        path: "/portal-account/address-book/commands",
      },
      AddressSavedSchema,
      request,
    ),
  );

/** Only the edge's finite public refusal code enters logs; the error and any cause remain unobserved. */
const logEnrollmentFailure = (
  operation: "enrollment-resume" | "enrollment-start",
  error: PortalFailure | StorefrontRouteRefusal,
) =>
  Match.value(error).pipe(
    Match.tag("PortalFailure", () => Effect.void),
    Match.tag("StorefrontRouteRefusal", ({ code }) =>
      Effect.logWarning("N1 Portal enrollment failed").pipe(
        Effect.annotateLogs({ operation, reason: code ?? "other" }),
      ),
    ),
    Match.exhaustive,
  );

const readEnrollment = (
  config: StorefrontConfiguration,
  request: PortalRequestContext,
  resume: boolean,
) =>
  portalRoute(
    config,
    resume
      ? { body: {}, change: true, method: "POST", path: "/portal-account/enrollment/resumptions" }
      : { change: false, method: "GET", path: "/portal-account/enrollment" },
    EnrollmentSchema,
    request,
  ).pipe(
    Effect.tapError((failure) =>
      resume ? logEnrollmentFailure("enrollment-resume", failure) : Effect.void,
    ),
    Effect.map((attempt) => portalEnrollmentProgress(attempt.state)),
  );

export const loginPortalServer = (input: PortalLogin, request: PortalRequestContext) =>
  withOwnerOperation(
    Effect.gen(function* loginPortalProgram() {
      const config = yield* configuration;
      return yield* loginWithPortalOwner({
        complete: Effect.gen(function* completePortalLogin() {
          const admitted = yield* readAdmission(config, request);
          return admitted.state === "admitted"
            ? admitted
            : yield* readEnrollment(config, request, false);
        }),
        signIn: portalRoute(
          config,
          {
            body: {
              email: input.email.toLowerCase(),
              password: input.password,
              rememberMe: input.rememberMe,
            },
            change: true,
            method: "POST",
            path: "/portal-sessions",
          },
          SignedInSchema,
          request,
        ),
      });
    }),
  );
export const registerPortalServer = (input: PortalRegistration, request: PortalRequestContext) =>
  withOwnerOperation(
    Effect.gen(function* registerPortalProgram() {
      const config = yield* configuration;
      return yield* registerWithPortalOwner({
        admit: readAdmission(config, request),
        start: portalRoute(
          config,
          {
            body: enrollmentBody(input),
            change: true,
            idempotencyKey: portalEnrollmentIdempotencyKey(input.requestId),
            method: "POST",
            path: "/customer-enrollments",
          },
          EnrollmentStartedSchema,
          request,
        ).pipe(
          Effect.tapError((error) => logEnrollmentFailure("enrollment-start", error)),
          Effect.map(({ state }) => ({ attempt: { state } })),
        ),
      });
    }),
  );
/** Whether the edge refused the route with one of these public codes. */
const isRouteCode = (error: PortalFailure | StorefrontRouteRefusal, ...codes: readonly string[]) =>
  Match.value(error).pipe(
    Match.tag("StorefrontRouteRefusal", ({ code }) => codes.includes(code ?? "")),
    Match.orElse(() => false),
  );
export const currentPortalServer = (request: PortalRequestContext, resume = false) =>
  withOwnerOperation(
    Effect.gen(function* currentPortalProgram() {
      const config = yield* configuration;
      // Without a realm cookie there is no session or enrollment to resolve at the owner.
      if (request.cookie === "") {
        return { state: "anonymous" as const };
      }
      const admitted = yield* readAdmission(config, request);
      if (admitted.state === "admitted") {
        return admitted;
      }
      const progress = yield* readEnrollment(config, request, resume).pipe(
        Effect.catchIf(
          (error) =>
            isRouteCode(
              error,
              "CUSTOMER_SESSION_INVALID",
              "CUSTOMER_SESSION_EXPIRED",
              "CUSTOMER_ENROLLMENT_NOT_FOUND",
            ),
          () => Effect.succeed<PortalOutcome>({ state: "anonymous" }),
        ),
      );
      if (resume && progress.state === "registration-progress" && progress.phase === "COMPLETE") {
        const admission = yield* readAdmission(config, request).pipe(
          Effect.mapError(() => new PortalFailure({ reason: "unconfirmed" })),
        );
        return admission.state === "admitted" ? admission : progress;
      }
      return progress;
    }),
  );
export const logoutPortalServer = (request: PortalRequestContext) =>
  withOwnerOperation(
    Effect.gen(function* logoutPortalProgram() {
      const config = yield* configuration;
      yield* portalRoute(
        config,
        { change: true, method: "DELETE", path: "/portal-sessions/current" },
        Schema.Unknown,
        request,
      );
      return { state: "anonymous" as const };
    }),
  );

/** The edge's declared refusal of a portal route as the shopper's outcome; anything else stays unconfirmed. */
const refusalOutcome = (
  { code, status }: StorefrontRouteRefusal,
  retryAfterSeconds: number | undefined,
): PortalOutcome =>
  Match.value(code ?? "").pipe(
    Match.withReturnType<PortalOutcome>(),
    Match.when(
      (value) =>
        [
          "PORTAL_CREDENTIALS_INVALID",
          "CUSTOMER_SESSION_INVALID",
          "CUSTOMER_SESSION_EXPIRED",
        ].includes(value),
      () => ({ state: "credentials" }),
    ),
    Match.when("PORTAL_EMAIL_UNVERIFIED", () => ({ state: "verification-required" })),
    Match.when("PORTAL_SESSION_LIMIT_REACHED", () => ({ state: "session-limit" })),
    Match.when("ACTION_PERMISSION_DENIED", () => ({
      diagnostic: "owner-enrollment-rejected",
      state: "refused",
    })),
    Match.when("ORIGIN_NOT_ALLOWED", () => ({
      diagnostic: "owner-origin-not-trusted",
      state: "refused",
    })),
    Match.when(
      (value) => value.startsWith("STOREFRONT_"),
      () => ({ diagnostic: "gateway-context-forbidden", state: "refused" }),
    ),
    Match.when("PORTAL_ACCOUNT_DISABLED", () => ({ state: "refused" })),
    // The realm offers no such enrollment journey for the seller: a refusal, not the shopper's input.
    Match.when(
      (value) => value === "ACTION_INVALID_INPUT" && status === 422,
      () => ({ diagnostic: "owner-journey-unavailable", state: "refused" }),
    ),
    Match.when(
      (value) => value === "ACTION_INVALID_INPUT" || value === "REQUEST_INVALID",
      () => ({ state: "invalid" }),
    ),
    Match.when(
      (value) => value === "ACTION_RATE_LIMITED" || value === "REQUEST_LIMIT_EXCEEDED",
      () => ({ retryAfterSeconds: retryAfterSeconds ?? 0, state: "rate-limited" }),
    ),
    Match.orElse(() => ({ state: "unconfirmed" })),
  );

/** Declared refusals are safe state transitions; every unknown write outcome stays unconfirmed. */
export const portalFailureOutcome = (
  error: PortalFailure | StorefrontRouteRefusal | OperationError | Schema.SchemaError,
  request?: PortalRequestContext,
): PortalOutcome =>
  Match.value(error).pipe(
    Match.withReturnType<PortalOutcome>(),
    Match.tag("StorefrontRouteRefusal", (refusal) =>
      refusalOutcome(refusal, request?.retryAfterSeconds),
    ),
    Match.tag("PortalFailure", (failure) =>
      failure.reason === "refused"
        ? { ...Struct.pick(failure, ["diagnostic"]), state: "refused" }
        : { state: failure.reason },
    ),
    Match.orElse(() => ({ state: "unconfirmed" })),
  );
