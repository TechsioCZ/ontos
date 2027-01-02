import "server-only";
import { normalizeContactPhone } from "@app/party-registry/domain/contact-phone-normalization";
import { getBrandId } from "@/brand/market-policy";
import { Effect, Option, Schema } from "effect";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { portalRoute } from "./gateway";
import type { OwnerRequestOptions } from "./gateway";
import type { OperationOptions } from "@ontos/storefront-runtime";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { staffSessionCookieName } from "@/lib/staff-session";
import { RequestError } from "./http";
import { signInHref } from "./active-market";

/** `PENDING`: this submission filed the request. `ALREADY_PENDING`: an earlier one did, and nothing new was filed. */
export type B2bRequestState = "ALREADY_PENDING" | "PENDING";
/** Public account transport; provider internals never reach the browser. */
export type AccountSubmissionResponse =
  | {
      readonly b2bRequest?: B2bRequestState;
      readonly code?: never;
      readonly message?: never;
      readonly outcome: string;
    }
  | {
      readonly b2bRequest?: B2bRequestState;
      readonly code?: "verification_required";
      readonly message: string;
      readonly outcome?: never;
    };

const accountText = Schema.String.check(Schema.isMinLength(1));
const activeCompanySchema = Schema.Struct({
  /** IČO. */
  companyId: Schema.optionalKey(Schema.String),
  counterpartyId: accountText,
  name: accountText,
  /** The ORGANIZATION Party imported from the ERP: its orders carry it. */
  partyId: accountText,
  permissions: Schema.Array(Schema.String),
  profileId: accountText,
  state: Schema.Literal("ACTIVE"),
});
export type ActiveCompany = typeof activeCompanySchema.Type;
const customerAccountSchema = Schema.Struct({
  /** The company the account buys for, decided by Commerce; absent for a retail customer. */
  company: Schema.optionalKey(
    Schema.Union([activeCompanySchema, Schema.Struct({ state: Schema.Literal("UNAVAILABLE") })]),
  ),
  email: accountText,
  /** Stable owner-authenticated provider subject; never accepted from a browser request body. */
  id: accountText,
  name: accountText,
  partyId: accountText,
  tenantId: accountText,
});
export type CustomerAccount = typeof customerAccountSchema.Type;
/** A staff member acting as this customer: the shop says so on every page until `expiresAt`. */
const impersonationSchema = Schema.Struct({
  expiresAt: accountText,
  staffName: Schema.String,
  testOrders: Schema.Boolean,
});
export type StaffImpersonation = typeof impersonationSchema.Type;
const decodeAccount = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("anonymous") }),
    Schema.Struct({
      account: customerAccountSchema,
      impersonation: Schema.optionalKey(impersonationSchema),
      state: Schema.Literal("authenticated"),
    }),
  ]),
);

/**
 * Marks a browser whose portal session was opened by a staff member, for exactly as long as that session may live. It
 * only tells the layout to ask the owner who acts here, so a page of any other shopper never waits for that answer, and
 * every open tab which session the browser holds now: scripts read it, it admits nobody.
 */
const STAFF_SESSION_SECONDS = 1800;
export const staffSessionCookie = (origin: string, active: boolean): string =>
  `${staffSessionCookieName}=${active ? crypto.randomUUID() : ""}; Max-Age=${active ? STAFF_SESSION_SECONDS : 0}; Path=/; SameSite=Lax${new URL(origin).protocol === "https:" ? "; Secure" : ""}`;

/**
 * The Storefront API routes this storefront reaches the Commerce Portal realm through (demo `portal-account*` groups,
 * and the enrollment start of `customer-enrollments`), by what the shopper does. A change sends an Idempotency-Key.
 */
const portalRoutes = {
  account: { change: false, method: "GET", path: "/portal-account" },
  addressBookChange: {
    change: true,
    method: "POST",
    path: "/portal-account/address-book/commands",
  },
  addresses: { change: false, method: "GET", path: "/portal-account/addresses" },
  consent: { change: false, method: "GET", path: "/portal-account/consent" },
  consentChange: { change: true, method: "PUT", path: "/portal-account/consent" },
  enrollment: { change: false, method: "GET", path: "/portal-account/enrollment" },
  enrollmentRestart: { change: true, method: "POST", path: "/portal-account/enrollment/restarts" },
  enrollmentResume: {
    change: true,
    method: "POST",
    path: "/portal-account/enrollment/resumptions",
  },
  enrollmentStart: { change: true, method: "POST", path: "/customer-enrollments" },
  passwordChange: { change: true, method: "PUT", path: "/portal-account/password" },
  passwordReset: { change: true, method: "POST", path: "/password-resets" },
  passwordResetRequest: { change: true, method: "POST", path: "/password-reset-requests" },
  prices: { change: false, method: "POST", path: "/portal-account/catalog-page-prices" },
  profile: { change: false, method: "GET", path: "/portal-account/profile" },
  profileChange: { change: true, method: "PUT", path: "/portal-account/profile" },
  signIn: { change: true, method: "POST", path: "/portal-sessions" },
  signOut: { change: true, method: "DELETE", path: "/portal-sessions/current" },
  verification: { change: true, method: "POST", path: "/email-verifications" },
  verificationRequest: { change: true, method: "POST", path: "/email-verification-requests" },
} as const satisfies Record<
  string,
  { change: boolean; method: "DELETE" | "GET" | "POST" | "PUT"; path: `/${string}` }
>;
export type PortalRoute = keyof typeof portalRoutes;

/** Forward only this realm's host-only cookies, never the staff realm or arbitrary client headers. */
export const portalCookie = (cookie: string | null): string =>
  (cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => /^(?:__Secure-)?commerce-portal\.[\w.-]+=/u.test(part))
    .join("; ");

/** Response state is owned by the native incoming request, never the gateway or a render cache. */
export interface PortalRequestOptions extends OperationOptions {
  readonly responseHeaders?: Headers;
}

/** Only host-only commerce-realm cookies may leave the Portal boundary. */
export const portalSetCookies = (cookies: readonly string[]): string[] =>
  cookies.filter((cookie) => {
    const first = cookie.split(";")[0] ?? "";
    return (
      first.length > 0 &&
      portalCookie(first) === first &&
      !/[\r\n]/u.test(cookie) &&
      !/;\s*domain\s*=/iu.test(cookie)
    );
  });

export const appendPortalCookies = (responseHeaders: Headers, cookies: readonly string[]): void => {
  for (const cookie of portalSetCookies(cookies)) {
    responseHeaders.append("set-cookie", cookie);
  }
};

/** Options of a route read or changed for the shopper: the realm's cookies reach the browser's response. */
export const portalOwnerOptions = (options: PortalRequestOptions): OwnerRequestOptions => {
  const { responseHeaders, ...operationOptions } = options;
  if (responseHeaders === undefined) {
    return operationOptions;
  }
  return {
    ...operationOptions,
    onResponse: (response) =>
      Effect.sync(() => {
        appendPortalCookies(responseHeaders, response.headers.getSetCookie());
      }),
  };
};

/** Recovery and verification carry no browser session: their answers never set one. */
const publicPortalRoute = (route: PortalRoute) =>
  route === "passwordReset" ||
  route === "passwordResetRequest" ||
  route === "verification" ||
  route === "verificationRequest";
const createsPortalSession = (route: PortalRoute) =>
  route === "signIn" || route === "enrollmentStart";
const revokesPortalCookie = (cookie: string) =>
  /^[^=]+=\s*(?:;|$)/u.test(cookie) || /;\s*max-age=0(?:;|$)/iu.test(cookie);

export const portalRequest = async (
  route: PortalRoute,
  origin: string,
  cookie: string | null,
  body?: Schema.JsonObject,
  idempotencyKey?: string,
  options: PortalRequestOptions = {},
): Promise<Response> => {
  const forwarded = portalCookie(cookie);
  const { change, method, path } = portalRoutes[route];
  const request = {
    body: body ?? null,
    cookie: forwarded === "" ? null : forwarded,
    idempotencyKey: change ? (idempotencyKey ?? crypto.randomUUID()) : null,
    method,
    origin,
    path,
  };
  return await portalRoute(request, {
    ...options,
    onResponse: (response) =>
      Effect.sync(() => {
        const { responseHeaders } = options;
        if (responseHeaders === undefined || publicPortalRoute(route)) {
          return;
        }
        const updates = portalSetCookies(response.headers.getSetCookie());
        // A sign-in/enrollment body must confirm admission before creating a session.
        // Revocations, and rotations by existing-session operations, survive body failures.
        appendPortalCookies(
          responseHeaders,
          createsPortalSession(route) ? updates.filter(revokesPortalCookie) : updates,
        );
      }),
  });
};

/** Holds the one-time reset credential between the mail link and the new-password form. Scripts cannot read it. */
const resetCredentialCookieName = "akros-password-reset";
export { resetCredentialCookieName as passwordResetCookieName };
const passwordResetMaxAge = 600;

export const passwordResetCookie = (origin: string, token: string | null): string =>
  `${resetCredentialCookieName}=${token ?? ""}; Max-Age=${token === null ? 0 : passwordResetMaxAge}; Path=/; HttpOnly; SameSite=Lax${new URL(origin).protocol === "https:" ? "; Secure" : ""}`;

export const passwordResetToken = (cookie: string | null): string | null => {
  const pairs = (cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${resetCredentialCookieName}=`));
  // Two copies may come from different hosts or paths. Never choose between them.
  const [pair] = pairs;
  if (pairs.length !== 1 || pair === undefined) {
    return null;
  }
  const token = pair.slice(resetCredentialCookieName.length + 1);
  return token.length <= 2048 && /^[\w.~-]+$/u.test(token) ? token : null;
};

/** The account message for an owner status, in the request's language (`t`: `requestDictionary`). */
export const accountMessage = (t: Dictionary, status: number, code?: string): string => {
  const messages = t.server.account;
  if (code === "PORTAL_EMAIL_UNVERIFIED") {
    return messages.verificationRequired;
  }
  if (code === "PORTAL_SESSION_LIMIT_REACHED") {
    return messages.sessionLimit;
  }
  if (status === 401) {
    return messages.wrongCredentials;
  }
  if (status === 429) {
    return messages.tooManyAttempts;
  }
  if (status === 400) {
    return messages.invalidInput;
  }
  if (status === 403) {
    return messages.refused;
  }
  return messages.unavailable;
};

const registrationSchema = Schema.Struct({
  b2b: Schema.optional(Schema.Boolean),
  companyName: Schema.optional(Schema.String.check(Schema.isMaxLength(300))),
  dic: Schema.optional(Schema.String.check(Schema.isMaxLength(16))),
  email: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320)),
  firstName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ico: Schema.optional(Schema.String.check(Schema.isMaxLength(16))),
  lastName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(99)),
  password: Schema.String.check(Schema.isMinLength(12), Schema.isMaxLength(128)),
  passwordConfirmation: Schema.String,
  phone: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
  termsAccepted: Schema.Literal(true),
});
const decodeRegistration = Schema.decodeUnknownOption(registrationSchema);
export interface RegistrationCompany {
  readonly dic?: string;
  readonly ico: string;
  readonly name: string;
}
/** The Storefront API's enrollment start; the seller is the one the storefront's access token names. */
export type RegistrationEnrollment = Pick<typeof registrationSchema.Type, "email" | "password"> & {
  company?: RegistrationCompany;
  displayName: string;
  journey: "RETAIL_SELF_ENROLLMENT";
  phone?: string;
};

const registrationCompany = (
  registration: typeof registrationSchema.Type,
  t: Dictionary,
): RegistrationCompany | undefined => {
  if (registration.b2b !== true) {
    return undefined;
  }
  const name = registration.companyName?.trim() ?? "";
  if (name === "") {
    throw new RequestError(400, t.auth.companyRequired);
  }
  const ico = registration.ico?.trim() ?? "";
  if (ico === "") {
    throw new RequestError(400, t.auth.icoRequired);
  }
  if (!/^\d{8}$/u.test(ico)) {
    throw new RequestError(400, t.auth.icoInvalid);
  }
  const dic = registration.dic?.trim().toUpperCase() ?? "";
  if (dic !== "" && !/^CZ\d{8,10}$/u.test(dic)) {
    throw new RequestError(400, t.auth.dicInvalid);
  }
  return dic === "" ? { ico, name } : { dic, ico, name };
};

/** Passwords are never included in an idempotency key, digest, log or browser storage. */
export const registrationInput = (
  input: Schema.JsonObject,
  t: Dictionary = cs,
): RegistrationEnrollment => {
  const parsed = decodeRegistration(input);
  if (Option.isNone(parsed)) {
    throw new RequestError(400, t.server.account.invalidRegistration);
  }
  const registration = parsed.value;
  if (
    registration.firstName.trim() === "" ||
    registration.lastName.trim() === "" ||
    !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(registration.email.trim()) ||
    registration.password !== registration.passwordConfirmation
  ) {
    throw new RequestError(400, t.server.account.invalidRegistration);
  }
  const company = registrationCompany(registration, t);
  const enrollment: RegistrationEnrollment = {
    displayName: `${registration.firstName.trim()} ${registration.lastName.trim()}`.trim(),
    email: registration.email.trim().toLowerCase(),
    journey: "RETAIL_SELF_ENROLLMENT",
    password: registration.password,
  };
  const phone = registration.phone?.trim() ?? "";
  const akros = getBrandId() === "akros";
  if ((akros || company !== undefined) && phone === "") {
    throw new RequestError(400, t.auth.phoneRequired);
  }
  // Check the same Party contract as Commerce before the route can file a B2B lead.
  if (akros && !normalizeContactPhone(phone, phone.startsWith("+") ? undefined : "CZ").ok) {
    throw new RequestError(400, t.checkout.validation.phone);
  }
  if (phone !== "") {
    enrollment.phone = phone;
  }
  if (company !== undefined) {
    enrollment.company = company;
  }
  return enrollment;
};

/**
 * The session as Commerce sees it. "enrollment": signed in, but Commerce does not admit the person as a customer (the
 * owner answers 403: the registration is not finished yet, or admission was refused). Such a session has no customer
 * context: it sees, quotes and orders exactly as a guest does, and is offered to finish the registration; never an error.
 */
export type AccountState =
  | { readonly account: null; readonly state: "anonymous" }
  | { readonly account: null; readonly state: "enrollment" }
  | {
      readonly account: CustomerAccount;
      readonly impersonation?: StaffImpersonation;
      readonly state: "authenticated";
    };

export const readAccountState = async (
  origin: string,
  cookie: string | null,
  options: PortalRequestOptions = {},
): Promise<AccountState> => {
  // No other cookie or credential can reach the portal. A guest cart needs no owner round trip.
  if (portalCookie(cookie) === "") {
    return { account: null, state: "anonymous" };
  }
  const response = await portalRequest("account", origin, cookie, undefined, undefined, options);
  if (response.status === 403) {
    return { account: null, state: "enrollment" };
  }
  if (!response.ok) {
    throw new Error("Customer account unavailable");
  }
  const parsed = decodeAccount(await response.json());
  if (Option.isNone(parsed)) {
    throw new Error("Customer account response is malformed");
  }
  const { value } = parsed;
  if (value.state === "anonymous") {
    return { account: null, state: "anonymous" };
  }
  const { account, impersonation } = value;
  return impersonation === undefined
    ? { account, state: "authenticated" }
    : { account, impersonation, state: "authenticated" };
};

/** The admitted customer, or null: a guest and a signed-in person Commerce does not admit have no customer context. */
export const readAccount = async (
  origin: string,
  cookie: string | null,
  options: PortalRequestOptions = {},
): Promise<CustomerAccount | null> => {
  const current = await readAccountState(origin, cookie, options);
  return current.account;
};

/** The current server request's own origin and cookie, as the portal routes are called with them. */
export const requestPortal = async (): Promise<{ cookie: string | null; origin: string }> => {
  const requestHeaders = await headers();
  const host = requestHeaders.get("host");
  if (host === null || host === "") {
    throw new Error("Storefront request host is missing");
  }
  const protocol =
    host.startsWith("localhost:") || host.startsWith("127.0.0.1:") ? "http" : "https";
  return { cookie: requestHeaders.get("cookie"), origin: `${protocol}://${host}` };
};

/** The fresh owner admission of the current server request, or null for a guest. */
export const readRequestAccount = async (
  options: PortalRequestOptions = {},
): Promise<CustomerAccount | null> => {
  const { cookie, origin } = await requestPortal();
  return await readAccount(origin, cookie, options);
};

/** Server pages require a fresh owner admission. No browser-storage or email-based identity fallback. */
export const requireCustomerAccount = async (
  options: PortalRequestOptions = {},
): Promise<CustomerAccount> => {
  const { cookie, origin } = await requestPortal();
  const current = await readAccountState(origin, cookie, options);
  // Signed in with an unfinished registration: the shop offers to finish it rather than a second sign-in.
  if (current.state === "enrollment") {
    redirect(await signInHref("/dokonceni-registrace"));
  }
  if (current.state === "anonymous") {
    redirect(await signInHref("/prihlaseni"));
  }
  return current.account;
};
