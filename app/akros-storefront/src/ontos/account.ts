import "server-only";
import { Effect, Option, Schema } from "effect";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { ownerRequest } from "./gateway";
import type { OperationOptions } from "@ontos/storefront-runtime";
import { getConfig } from "./config";
import type { Dictionary } from "@/i18n";
import { cs } from "@/i18n/cs";
import { RequestError } from "./http";
import { marketHref } from "./active-market";

/** Public account transport; provider internals never reach the browser. */
export type AccountSubmissionResponse =
  | { readonly code?: never; readonly message?: never; readonly outcome: string }
  | {
      readonly code?: "verification_required";
      readonly message: string;
      readonly outcome?: never;
    };

const accountText = Schema.String.check(Schema.isMinLength(1));
const customerAccountSchema = Schema.Struct({
  email: accountText,
  /** Stable owner-authenticated provider subject; never accepted from a browser request body. */
  id: accountText,
  name: accountText,
  partyId: accountText,
  tenantId: accountText,
});
export type CustomerAccount = typeof customerAccountSchema.Type;
const decodeAccount = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ state: Schema.Literal("anonymous") }),
    Schema.Struct({ account: customerAccountSchema, state: Schema.Literal("authenticated") }),
  ]),
);

const owner = "commerce-customer-context";
const base = "/api/portal-auth";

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

const publicPortalPath = (path: string) =>
  /^\/(?:request-password-reset|reset-password|verify-email|send-verification-email)(?:[/?]|$)/u.test(
    path,
  );
const createsPortalSession = (path: string) =>
  path === "/sign-in/email" || path === "/enrollment/start";
const revokesPortalCookie = (cookie: string) =>
  /^[^=]+=\s*(?:;|$)/u.test(cookie) || /;\s*max-age=0(?:;|$)/iu.test(cookie);

export const portalRequest = async (
  path: string,
  origin: string,
  cookie: string | null,
  body?: Schema.JsonObject,
  idempotencyKey?: string,
  options: PortalRequestOptions = {},
): Promise<Response> => {
  const requestHeaders = new Headers({ cookie: portalCookie(cookie), origin });
  const init: RequestInit = {
    headers: requestHeaders,
    method: body === undefined ? "GET" : "POST",
  };
  if (body !== undefined) {
    requestHeaders.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }
  if (idempotencyKey !== undefined) {
    requestHeaders.set("idempotency-key", idempotencyKey);
  }
  return await ownerRequest(owner, `${base}${path}`, init, {
    ...options,
    onResponse: (response) =>
      Effect.sync(() => {
        const { responseHeaders } = options;
        if (responseHeaders === undefined || publicPortalPath(path)) {
          return;
        }
        const updates = portalSetCookies(response.headers.getSetCookie());
        // A sign-in/enrollment body must confirm admission before creating a session.
        // Revocations, and rotations by existing-session operations, survive body failures.
        appendPortalCookies(
          responseHeaders,
          createsPortalSession(path) ? updates.filter(revokesPortalCookie) : updates,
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
  if (code === "verification_required") {
    return messages.verificationRequired;
  }
  if (code === "session_limit_reached") {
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
  email: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(320)),
  firstName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  lastName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(99)),
  password: Schema.String.check(Schema.isMinLength(12), Schema.isMaxLength(128)),
  passwordConfirmation: Schema.String,
  phone: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
  termsAccepted: Schema.Literal(true),
});
const decodeRegistration = Schema.decodeUnknownOption(registrationSchema);
type RegistrationEnrollment = Pick<typeof registrationSchema.Type, "email" | "password"> & {
  displayName: string;
  journey: "RETAIL_SELF_ENROLLMENT";
  phone?: string;
  sellingLegalEntityId: string;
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
  const enrollment: RegistrationEnrollment = {
    displayName: `${registration.firstName.trim()} ${registration.lastName.trim()}`.trim(),
    email: registration.email.trim().toLowerCase(),
    journey: "RETAIL_SELF_ENROLLMENT",
    password: registration.password,
    sellingLegalEntityId: getConfig().legalEntityId,
  };
  const phone = registration.phone?.trim();
  if (phone !== undefined && phone !== "") {
    enrollment.phone = phone;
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
  | { readonly account: CustomerAccount; readonly state: "authenticated" };

export const readAccountState = async (
  origin: string,
  cookie: string | null,
  options: PortalRequestOptions = {},
): Promise<AccountState> => {
  const response = await portalRequest(
    "/customer-account",
    origin,
    cookie,
    undefined,
    undefined,
    options,
  );
  if (response.status === 401) {
    return { account: null, state: "anonymous" };
  }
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
  return {
    account: {
      email: value.account.email,
      id: value.account.id,
      name: value.account.name,
      partyId: value.account.partyId,
      tenantId: value.account.tenantId,
    },
    state: "authenticated",
  };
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
    redirect(await marketHref("/dokonceni-registrace"));
  }
  if (current.state === "anonymous") {
    redirect(await marketHref("/prihlaseni"));
  }
  return current.account;
};
