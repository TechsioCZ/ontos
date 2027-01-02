import { channelFor } from "@/ontos/channel";
import { Console, Option, Result, Schema } from "effect";
import { storefrontRuntime } from "@/ontos/runtime";
import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { randomUUID } from "node:crypto";
import "server-only";
import { OntosError, storefrontAction } from "@/ontos/gateway";
import { b2bRegistrationActionPayload } from "@/ontos/inquiry-model";
import type { B2bRegistrationLead } from "@/ontos/inquiry-model";
import { localizeHref } from "@/ontos/market-href";
import { MARKET_LOCALE_HEADER } from "@/ontos/market-locale";
import {
  accountMessage,
  passwordResetCookie,
  passwordResetToken,
  appendPortalCookies,
  portalRequest,
  portalSetCookies,
  readAccountState,
  registrationInput,
  staffSessionCookie,
} from "@/ontos/account";
import type {
  AccountSubmissionResponse,
  B2bRequestState,
  PortalRequestOptions,
  PortalRoute,
  RegistrationCompany,
  RegistrationEnrollment,
} from "@/ontos/account";
import { staffSessionId } from "@/lib/staff-session";
import type { Dictionary } from "@/i18n";
import {
  guardTransport,
  jsonBody,
  problem,
  RequestError,
  requestDictionary,
  requestOrigin,
} from "@/ontos/http";

const isString = Schema.is(Schema.String);
const replySchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  outcome: Schema.optionalKey(Schema.String),
});
const decodeReply = Schema.decodeUnknownResult(replySchema);
const isEnrollmentRefusalCode = Schema.is(
  Schema.Literals([
    "ACTION_PERMISSION_DENIED",
    "CUSTOMER_ENROLLMENT_NOT_FOUND",
    "ORIGIN_NOT_ALLOWED",
    "ACTION_SERVICE_UNAVAILABLE",
  ]),
);
const decodeEnrollment = Schema.decodeUnknownResult(
  Schema.Struct({ state: Schema.optionalKey(Schema.String) }),
);
const enrollmentSchema = Schema.Struct({
  revision: Schema.Number.check(Schema.isInt()),
  state: Schema.String,
});
const isEnrollment = Schema.is(enrollmentSchema);
const resendVerification = "resend-verification";
/** A staff member opens the shop as one customer, with the administration's one-time code. */
const staffLogin = "staff-login";
const opensSession = ({ operation }: Schema.JsonObject) =>
  operation === "login" || operation === staffLogin;
const emailInput = (data: Schema.JsonObject, t: Dictionary) => {
  if (
    Object.keys(data).some((key) => key !== "operation" && key !== "email") ||
    !isString(data.email) ||
    data.email.trim().length > 320 ||
    !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(data.email.trim())
  ) {
    throw new RequestError(400, t.server.account.invalidEmail);
  }
  return { email: data.email.trim().toLowerCase() };
};

const noStore = { "cache-control": "no-store" };

/**
 * Recovery carries no browser session and is never replayed: a lost response is reported, not retried.
 * The reset credential stays in its HttpOnly cookie and is only forwarded to the owner from here.
 */
const passwordResetSubmission = async (
  data: Schema.JsonObject,
  origin: string,
  cookie: string | null,
  t: Dictionary,
  options: PortalRequestOptions,
): Promise<Response> => {
  if (data.operation === "request-password-reset") {
    const response = await portalRequest(
      "passwordResetRequest",
      origin,
      null,
      emailInput(data, t),
      undefined,
      options,
    );
    if (!response.ok) {
      return Response.json(
        { message: accountMessage(t, response.status) } satisfies AccountSubmissionResponse,
        { headers: noStore, status: response.status },
      );
    }
    // A sign-out answers no body.
    const result = Result.getOrThrow(
      decodeReply(response.status === 204 ? {} : await response.json()),
    );
    if (result.outcome !== "ACCOUNT_RECOVERY_STARTED") {
      throw new Error("Password reset request was not acknowledged");
    }
    return Response.json({ outcome: "ACCOUNT_RECOVERY_STARTED" }, { headers: noStore });
  }
  const { newPassword, passwordConfirmation } = data;
  if (
    Object.keys(data).some(
      (key) => key !== "operation" && key !== "newPassword" && key !== "passwordConfirmation",
    ) ||
    !isString(newPassword) ||
    !isString(passwordConfirmation) ||
    newPassword.length < 12 ||
    newPassword.length > 128 ||
    newPassword !== passwordConfirmation
  ) {
    throw new RequestError(400, t.server.account.invalidInput);
  }
  const clearCookie = { ...noStore, "set-cookie": passwordResetCookie(origin, null) };
  const token = passwordResetToken(cookie);
  if (token === null) {
    return Response.json(
      { message: t.server.account.resetLinkInvalid } satisfies AccountSubmissionResponse,
      { headers: clearCookie, status: 400 },
    );
  }
  const response = await portalRequest(
    "passwordReset",
    origin,
    null,
    { newPassword, token },
    undefined,
    options,
  );
  if (response.status === 400) {
    return Response.json(
      { message: t.server.account.resetLinkInvalid } satisfies AccountSubmissionResponse,
      { headers: clearCookie, status: 400 },
    );
  }
  if (!response.ok) {
    return Response.json(
      { message: accountMessage(t, response.status) } satisfies AccountSubmissionResponse,
      { headers: noStore, status: response.status },
    );
  }
  const result = Result.getOrThrow(decodeReply(await response.json()));
  if (result.outcome !== "ACCOUNT_RECOVERY_COMPLETED_SAME_SUBJECT") {
    throw new Error("Password reset was not acknowledged");
  }
  return Response.json({ outcome: "PASSWORD_RESET_COMPLETED" }, { headers: clearCookie });
};

/**
 * Sign-in is only possible with a verified e-mail. A registration parked on that verification waits for a caller
 * (the hosted worker does not rediscover it), so the sign-in itself wakes it here on the server, with the session it
 * just created; the worker then finishes it without anything more from the person or the browser.
 */
const wakeVerifiedEnrollment = async (
  origin: string,
  setCookies: readonly string[],
  options: PortalRequestOptions,
): Promise<void> => {
  const cookie = portalSetCookies(setCookies)
    .map((value) => value.split(";")[0])
    .join("; ");
  const current = await portalRequest("enrollment", origin, cookie, undefined, undefined, options);
  // 404: an account without a registration of its own here.
  if (current.status === 404) {
    return;
  }
  if (!current.ok) {
    throw new Error(`current enrollment HTTP ${current.status}`);
  }
  const { state } = Result.getOrThrow(decodeEnrollment(await current.json()));
  if (state !== "VERIFICATION_REQUIRED") {
    return;
  }
  const resumed = await portalRequest("enrollmentResume", origin, cookie, {}, undefined, options);
  if (!resumed.ok) {
    throw new Error(`enrollment resume HTTP ${resumed.status}`);
  }
};

export const GET = async (request: Request) => {
  const responseHeaders = new Headers(noStore);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  try {
    const origin = requestOrigin(request);
    const cookie = request.headers.get("cookie");
    const options = { operation: lifetime, responseHeaders };
    const current = await readAccountState(origin, cookie, options);
    if (current.state !== "enrollment") {
      return Response.json(current, { headers: responseHeaders });
    }
    // Signed in, not (yet) a customer: the registration's real state, so the shop can offer to finish it.
    const progress = await portalRequest(
      "enrollment",
      origin,
      cookie,
      undefined,
      undefined,
      options,
    );
    if (!progress.ok && progress.status !== 404) {
      throw new Error("Enrollment progress unavailable");
    }
    const enrollment: unknown = progress.ok ? await progress.json() : undefined;
    return Response.json(
      {
        ...current,
        // Never forward Attempt/Party/provider identifiers.
        enrollment: isEnrollment(enrollment)
          ? { revision: enrollment.revision, state: enrollment.state }
          : null,
      },
      { headers: responseHeaders },
    );
  } catch (error) {
    return problem(error, accountMessage(requestDictionary(request), 503), responseHeaders);
  } finally {
    lifetime.dispose();
  }
};

const companyEnrollmentBody = (company: RegistrationCompany): Schema.JsonObject =>
  company.dic === undefined
    ? { ico: company.ico, name: company.name }
    : { dic: company.dic, ico: company.ico, name: company.name };

const enrollmentBody = (registration: RegistrationEnrollment): Schema.JsonObject => {
  const base = {
    displayName: registration.displayName,
    email: registration.email,
    journey: registration.journey,
    password: registration.password,
  };
  const withPhone =
    registration.phone === undefined ? base : { ...base, phone: registration.phone };
  const { company } = registration;
  return company === undefined
    ? withPhone
    : { ...withPhone, company: companyEnrollmentBody(company) };
};

interface AccountWrite {
  body?: Schema.JsonObject;
  idempotencyKey?: string;
  registration?: RegistrationEnrollment;
  route: PortalRoute;
}

const accountWrite = (data: Schema.JsonObject, t: Dictionary): AccountWrite => {
  if (data.operation === "register") {
    const registration = registrationInput(data, t);
    if (
      !isString(data.requestId) ||
      !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu.test(data.requestId)
    ) {
      throw new RequestError(400, t.server.account.missingRegistrationId);
    }
    return {
      body: enrollmentBody(registration),
      idempotencyKey: `storefront-enrollment:${data.requestId}`,
      registration,
      route: "enrollmentStart",
    };
  } else if (data.operation === "login") {
    if (!isString(data.email) || !isString(data.password) || data.password.length > 128) {
      throw new RequestError(400, t.server.account.missingCredentials);
    }
    return {
      body: {
        email: data.email.trim().toLowerCase(),
        password: data.password,
        rememberMe: data.rememberMe === true,
      },
      route: "signIn",
    };
  } else if (data.operation === staffLogin) {
    if (!isString(data.code) || !/^[\w-]{43}$/u.test(data.code)) {
      throw new RequestError(400, t.server.account.staffCodeInvalid);
    }
    return { body: { staffCode: data.code }, route: "signIn" };
  } else if (data.operation === resendVerification) {
    return { body: emailInput(data, t), route: "verificationRequest" };
  } else if (data.operation === "logout") {
    return { route: "signOut" };
  }
  throw new RequestError(400, t.server.request.unknown);
};

/** What the browser learns of a write that succeeded: a registration started, a session revoked, or the outcome. */
const accountOutcome = (data: Schema.JsonObject, result: typeof replySchema.Type) => {
  if (data.operation === "register") {
    return "ENROLLMENT_STARTED";
  }
  return data.operation === "logout" ? "SESSION_REVOKED" : result.outcome;
};

const decodeInquiryReceipt = Schema.decodeUnknownOption(
  Schema.Struct({ requestId: Schema.String, taskId: Schema.String.check(Schema.isMinLength(1)) }),
);

/**
 * A B2B registration asks staff to verify the company and grant B2B access: its Work Tasks lead is filed before the
 * enrollment starts, so a successful B2B registration never exists without a request staff can follow up. The
 * owner refuses a request whose e-mail and IČO already have one pending; the full company details stay on the enrollment.
 * Every submission is a request of its own: the registration id would answer a retry with the task it filed before, even
 * after staff decided it.
 */
const fileB2bRegistrationLead = async (
  registration: RegistrationEnrollment | undefined,
  operation: Operation,
): Promise<B2bRequestState | undefined> => {
  if (registration?.company === undefined) {
    return undefined;
  }
  const { company } = registration;
  const requestId = randomUUID();
  const lead: B2bRegistrationLead = {
    companyName: company.name,
    contactName: registration.displayName,
    email: registration.email,
    ico: company.ico,
    requestId,
  };
  if (company.dic !== undefined) {
    lead.dic = company.dic;
  }
  if (registration.phone !== undefined) {
    lead.phone = registration.phone;
  }
  const payload = b2bRegistrationActionPayload(lead);
  if (payload === null) {
    throw new Error("B2B registration lead is not admissible");
  }
  const { storefrontInquiry, ...task } = payload;
  let raw: Schema.Json;
  try {
    raw = await storefrontAction(
      "/inquiries",
      { ...task, inquiry: storefrontInquiry },
      `sf-inquiry-${storefrontInquiry.requestId}-${randomUUID()}`,
      { operation },
    );
  } catch (error) {
    // The Action key is new on every call, so only an earlier pending request can already be committed.
    if (OntosError.is(error) && error.code === "ACTION_ALREADY_COMMITTED") {
      return "ALREADY_PENDING";
    }
    throw error;
  }
  const receipt = Option.getOrUndefined(decodeInquiryReceipt(raw));
  if (receipt?.requestId !== requestId) {
    throw new Error("B2B registration lead was not confirmed");
  }
  return "PENDING";
};

const successBody = (
  data: Schema.JsonObject,
  result: typeof replySchema.Type,
  b2bRequest: B2bRequestState | undefined,
) => {
  // The remaining governed owner transitions continue durably; this is not customer completion.
  const outcome = accountOutcome(data, result);
  return b2bRequest === undefined ? { outcome } : { b2bRequest, outcome };
};

const rejectionBody = (
  data: Schema.JsonObject,
  result: typeof replySchema.Type,
  message: string,
  b2bRequest: B2bRequestState | undefined,
): AccountSubmissionResponse => {
  const unverified = data.operation === "login" && result.code === "PORTAL_EMAIL_UNVERIFIED";
  if (unverified) {
    return b2bRequest === undefined
      ? { code: "verification_required", message }
      : { b2bRequest, code: "verification_required", message };
  }
  return b2bRequest === undefined ? { message } : { b2bRequest, message };
};

const submissionRefusal = (
  data: Schema.JsonObject,
  result: typeof replySchema.Type,
  response: Response,
  t: Dictionary,
  responseHeaders: Headers,
  b2bRequest: B2bRequestState | undefined,
) => {
  if (!response.ok) {
    const registrationRefused =
      data.operation === "register" && (response.status === 403 || response.status === 404);
    if (registrationRefused || (data.operation === "register" && response.status >= 500)) {
      storefrontRuntime.runSync(
        Console.warn("[ontos] registration failed at Commerce", {
          code: isEnrollmentRefusalCode(result.code) ? result.code : "unknown",
          status: response.status,
        }),
      );
    }
    const offerAccountRecovery =
      registrationRefused &&
      (result.code === "ACTION_PERMISSION_DENIED" ||
        result.code === "CUSTOMER_ENROLLMENT_NOT_FOUND");
    const refused =
      data.operation === staffLogin && response.status === 401
        ? t.server.account.staffCodeInvalid
        : accountMessage(t, response.status, result.code);
    const message = offerAccountRecovery ? t.server.account.registrationRefused : refused;
    return Response.json(rejectionBody(data, result, message, b2bRequest), {
      headers: responseHeaders,
      status: response.status,
    });
  }
  if (data.operation === resendVerification) {
    if (result.outcome !== "EMAIL_VERIFICATION_REQUESTED") {
      throw new Error("Verification resend was not acknowledged");
    }
    return Response.json({ outcome: "EMAIL_VERIFICATION_REQUESTED" }, { headers: responseHeaders });
  }
  // Never return provider subjects, session references or credentials to browser JavaScript.
  if (opensSession(data) && result.outcome !== "SESSION_CREATED") {
    return Response.json(
      { message: t.server.account.twoFactorRequired },
      { headers: responseHeaders, status: 403 },
    );
  }
  if (
    data.operation === "register" &&
    result.outcome !== "CREATED" &&
    result.outcome !== "EXISTING"
  ) {
    throw new Error("Enrollment start was not acknowledged");
  }
  return null;
};

/** The cookies an admitted write leaves: a new session's, and the mark of a staff member's one. */
const appendSessionCookies = (
  responseHeaders: Headers,
  response: Response,
  data: Schema.JsonObject,
  request: Request,
  origin: string,
) => {
  if (opensSession(data) || data.operation === "register") {
    appendPortalCookies(responseHeaders, response.headers.getSetCookie());
  }
  // Every other way in or out of an account ends a staff member's session in this browser.
  const staff = data.operation === staffLogin;
  if (staff || staffSessionId(request.headers.get("cookie")) !== "") {
    responseHeaders.append("set-cookie", staffSessionCookie(origin, staff));
  }
};

export const POST = async (request: Request) => {
  // The JSON client owns sign-in. A native no-JS form POST must not echo or replay its credentials.
  if (
    request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded") === true ||
    request.headers.get("content-type")?.startsWith("multipart/form-data") === true
  ) {
    return new Response(null, {
      headers: {
        ...noStore,
        // The login page in the market's own words when the request names its market; else the Czech one.
        location: localizeHref(
          "/prihlaseni",
          request.headers.get(MARKET_LOCALE_HEADER) ?? undefined,
        ),
        "referrer-policy": "no-referrer",
      },
      status: 303,
    });
  }
  const t = requestDictionary(request);
  const responseHeaders = new Headers(noStore);
  const lifetime = storefrontRuntime.runSync(createOperation({ signal: request.signal }));
  let b2bRequest: B2bRequestState | undefined;
  try {
    // Nothing here acts as the customer a page shows: it signs in or out, or writes to an e-mail the person typed.
    guardTransport(request, t);
    const origin = requestOrigin(request);
    if (request.headers.get("origin") !== origin) {
      throw new RequestError(403, t.server.request.foreignOrigin);
    }
    const data = await jsonBody(request, t, lifetime);
    const b2b = channelFor(new URL(origin).host) === "B2B";
    if (b2b && !opensSession(data) && data.operation !== "logout") {
      throw new RequestError(403, "Firemní účty zakládá pouze AKROS.");
    }
    if (data.operation === "request-password-reset" || data.operation === "reset-password") {
      return await passwordResetSubmission(data, origin, request.headers.get("cookie"), t, {
        operation: lifetime,
        responseHeaders,
      });
    }
    const { body, idempotencyKey, registration, route } = accountWrite(data, t);
    b2bRequest = await fileB2bRegistrationLead(registration, lifetime);
    const response = await portalRequest(
      route,
      origin,
      data.operation === resendVerification ? null : request.headers.get("cookie"),
      body,
      idempotencyKey,
      { operation: lifetime, responseHeaders },
    );
    // A sign-out answers no body.
    const result = Result.getOrThrow(
      decodeReply(response.status === 204 ? {} : await response.json()),
    );
    const refusal = submissionRefusal(data, result, response, t, responseHeaders, b2bRequest);
    if (refusal !== null) {
      return refusal;
    }
    appendSessionCookies(responseHeaders, response, data, request, origin);
    // The person is signed in already: a failed wake is logged, and /dokonceni-registrace (where
    // sign-in lands) resumes the registration again.
    if (!b2b && data.operation === "login") {
      await wakeVerifiedEnrollment(origin, response.headers.getSetCookie(), {
        operation: lifetime,
        responseHeaders,
      }).catch((error) => {
        lifetime.check();
        storefrontRuntime.runSync(
          Console.error("[ontos] verified enrollment wake after sign-in failed", error),
        );
      });
    }
    return Response.json(successBody(data, result, b2bRequest), { headers: responseHeaders });
  } catch (error) {
    return problem(error, accountMessage(t, 503), responseHeaders, { b2bRequest });
  } finally {
    lifetime.dispose();
  }
};
