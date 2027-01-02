import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime, Result, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { ERROR_BYTES, RESPONSE_BYTES } from "@ontos/storefront-runtime";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import { GET as namedCarts } from "@/app/api/ontos/carts/route";
import { GET, POST } from "@/app/api/ontos/account/route";
import { POST as acceptInvitation } from "@/app/api/ontos/account/invitation/route";
import { POST as postAddress } from "@/app/api/ontos/account/addresses/route";
import { clearSharedReads } from "@/ontos/shared-read";
import { readCheckoutAddressBook } from "@/ontos/address-book";
import { GET as verifyEmail } from "@/app/commerce-customer-context-api/api/portal-auth/verify-email/route";
import { portalCookie, registrationInput } from "@/ontos/account";
import { nextRequest } from "../support/next-request";
import {
  TEST_ACCESS_TOKEN,
  TOKEN_PATH,
  stubStorefrontClient,
  tokenAnswer,
} from "../support/owner-relay";
import {
  STOREFRONT_API_PREFIX,
  edgeAnswer,
  isRouteRequest,
  routeCallOf,
} from "../support/storefront-api";

const origin = "http://localhost:3070";
const sellingLegalEntityId = "71000000-0000-4000-8000-000000000024";
/** Where the route requests below are shown: the Storefront API's own paths, under a stand-in host. */
const ownerBase = "/storefront/v1";
const disconnect = Symbol("disconnect after receiving credentials");
let ownerAnswer: (
  request: Request,
) => Response | typeof disconnect | Promise<Response | typeof disconnect>;
let ownerRequests: Request[];
/** An edge answer whose head arrives before its body, which the test releases. */
let streamedRelay: (() => Response) | null;
let issuerRequests: Request[];
let network: Awaited<ReturnType<typeof createNetwork>>;
const decodeJsonObject = Schema.decodeUnknownResult(Schema.JsonObject);
const testPassword = randomBytes(24).toString("hex");
const requestAt = (requests: readonly Request[], index = 0) => {
  const request = requests[index];
  if (request === undefined) {
    throw new Error(`Missing request ${index}`);
  }
  return request;
};

/** One Storefront API route request as the test reads it: the shopper's portal cookies as `cookie`. */
const ownerRequestOf = async (request: Request) => {
  const call = await routeCallOf(request);
  const headers = new Headers({ "content-type": "application/json" });
  if (call.cookie !== null) {
    headers.set("cookie", call.cookie);
  }
  if (call.origin !== null) {
    headers.set("origin", call.origin);
  }
  if (call.idempotencyKey !== null) {
    headers.set("idempotency-key", call.idempotencyKey);
  }
  const init: RequestInit = { headers, method: call.method };
  if (call.body !== undefined) {
    init.body = JSON.stringify(call.body);
  }
  const path = new URL(request.url).pathname.slice(STOREFRONT_API_PREFIX.length);
  return { request: new Request(`http://owner.test${ownerBase}${path}`, init) };
};

const answerRequest = async (request: Request) => {
  const path = new URL(request.url).pathname;
  if (path === TOKEN_PATH) {
    return tokenAnswer();
  }
  if (isRouteRequest(request)) {
    issuerRequests.push(request.clone());
    const { request: sent } = await ownerRequestOf(request);
    if (request.headers.get("authorization") !== `Bearer ${TEST_ACCESS_TOKEN}`) {
      return Response.json({ code: "STOREFRONT_AUTHENTICATION_FAILED" }, { status: 403 });
    }
    ownerRequests.push(sent.clone());
    if (streamedRelay !== null) {
      return streamedRelay();
    }
    const answer = await ownerAnswer(sent);
    return answer === disconnect ? disconnect : await edgeAnswer(answer);
  }
  return Response.json({ code: "unexpected_path" }, { status: 404 });
};

// The managed Node fixture owns socket lifecycle and response streaming. Native socket loss and
// separate Set-Cookie lines stay real; no product transport, fetch or Next module is replaced.
const createNetwork = async () => {
  const handler = Effect.gen(function* accountRequest() {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    const request = yield* HttpServerRequest.toWeb(incoming);
    const response = yield* Effect.promise(() => answerRequest(request));
    if (response === disconnect) {
      NodeHttpServerRequest.toIncomingMessage(incoming).socket.destroy();
      return HttpServerResponse.empty();
    }
    return HttpServerResponse.fromWeb(response);
  });
  const runtime = ManagedRuntime.make(
    Layer.provideMerge(HttpServer.serve(handler), NodeHttpServer.layerTest),
  );
  const shellOrigin = await runtime.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
  return {
    close: () => runtime.dispose(),
    origin: shellOrigin,
  };
};

beforeEach(async () => {
  ownerRequests = [];
  streamedRelay = null;
  issuerRequests = [];
  ownerAnswer = () => Response.json({ code: "unexpected_owner_request" }, { status: 500 });
  network = await createNetwork();
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("STOREFRONT_BRAND", "sroubshop");
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", sellingLegalEntityId);
  rstest.stubEnv("ONTOS_STOREFRONT_APP_ID", "akros-storefront");
});
afterEach(async () => {
  try {
    await network.close();
  } finally {
    rstest.unstubAllEnvs();
  }
});

const callRoute = async (route: (request: Request) => Promise<Response>, request: Request) => {
  const context = nextRequest(request.url, { headers: request.headers, method: request.method });
  try {
    return await context.run(() => route(request));
  } finally {
    await context.close();
  }
};
const requestId = "a1234567-1234-4234-8234-123456789abc";
const registrationWithoutPhone = {
  email: "REAL@EXAMPLE.TEST",
  firstName: "Real",
  lastName: "Customer",
  operation: "register",
  password: testPassword,
  passwordConfirmation: testPassword,
  requestId,
  termsAccepted: true,
};
const registration = { ...registrationWithoutPhone, phone: "+420 777 123 456" };
const decodeLead = Schema.decodeUnknownSync(
  Schema.Struct({ inquiry: Schema.Struct({ requestId: Schema.String }) }),
);
/** Work Tasks confirms a filed lead under the request id it was sent with. */
const leadReceipt = async (request: Request) =>
  Response.json({
    requestId: decodeLead(await request.json()).inquiry.requestId,
    taskId: "b2b-lead-task",
  });
const b2bOwnerAnswer =
  (
    enrollment: () => Response = () =>
      Response.json({ attempt: { state: "IN_PROGRESS" }, outcome: "CREATED" }),
  ) =>
  async (request: Request) => {
    const { pathname } = new URL(request.url);
    if (pathname === `${ownerBase}/inquiries`) {
      return await leadReceipt(request);
    }
    if (pathname === `${ownerBase}/customer-enrollments`) {
      return enrollment();
    }
    return Response.json({ code: "unexpected_owner_request" }, { status: 500 });
  };
const b2bDetails = (dic: string) =>
  [
    "Firma: AKROS Test s.r.o.",
    "IČO: 12345678",
    `DIČ: ${dic}`,
    "Kontaktní osoba: Real Customer",
    "E-mail: real@example.test",
    "Telefon: +420 777 123 456",
  ].join("\n");
const b2bLeadBody = (dic: string) => ({
  description: [
    "B2B registrace z webu AKROS – ověřte firmu a přidělte B2B přístup.",
    "",
    b2bDetails(dic),
  ].join("\n"),
  inquiry: {
    email: "real@example.test",
    kind: "CONTACT",
    message: b2bDetails(dic),
    name: "Real Customer",
    requestId: expect.any(String),
    subject: "B2B registrace: AKROS Test s.r.o.",
  },
  title: "Žádost o B2B účet: AKROS Test s.r.o.",
});

const account = {
  email: "real@example.test",
  id: "provider-subject",
  name: "Real Customer",
  partyId: "party",
  tenantId: "tenant",
};
const login = { email: registration.email, operation: "login", password: registration.password };
const readAccount = (session = "real") =>
  callRoute(
    GET,
    new Request(`${origin}/api/ontos/account`, {
      headers: { cookie: `commerce-portal.session_token=${session}` },
    }),
  );
const submit = (body: Schema.JsonObject, requestOrigin: string | null = origin) => {
  const headers = new Headers({
    "content-type": "application/json",
    cookie: "staff.session=private; commerce-portal.session_token=customer",
  });
  if (requestOrigin !== null) {
    headers.set("origin", requestOrigin);
  }
  return callRoute(
    POST,
    new Request(`${origin}/api/ontos/account`, {
      body: JSON.stringify(body),
      headers,
      method: "POST",
    }),
  );
};

describe("owner-backed customer account transport", () => {
  it.each(["", "staff.session=private"])(
    "resolves a guest without a portal round trip (%s)",
    async (cookie) => {
      const response = await callRoute(
        GET,
        new Request(`${origin}/api/ontos/account`, { headers: { cookie } }),
      );
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ account: null, state: "anonymous" });
      expect(issuerRequests).toHaveLength(0);
      expect(ownerRequests).toHaveLength(0);
    },
  );
  it("asks anonymous named-cart callers to sign in before any owner lookup", async () => {
    const response = await callRoute(namedCarts, new Request(`${origin}/api/ontos/carts`));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(issuerRequests).toHaveLength(0);
  });
  it.each(["null", "[]", "true", '"login"', "{"])(
    "rejects malformed or non-object JSON before any owner call (%s)",
    async (body) => {
      const response = await callRoute(
        POST,
        new Request(`${origin}/api/ontos/account`, {
          body,
          headers: { "content-type": "application/json", origin },
          method: "POST",
        }),
      );
      expect(response.status).toBe(400);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(ownerRequests).toHaveLength(0);
      expect(issuerRequests).toHaveLength(0);
    },
  );
  it("rejects a native no-JS form POST with a clean 303 without reading or forwarding credentials", async () => {
    const request = new Request(`${origin}/api/ontos/account`, {
      body: new URLSearchParams([["password", "native-form-probe"]]),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    });
    const response = await callRoute(POST, request);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/prihlaseni");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const bytes = await response.arrayBuffer();
    expect(bytes.byteLength).toBe(0);
    expect(request.bodyUsed).toBe(false);
    expect(ownerRequests).toHaveLength(0);
    expect(issuerRequests).toHaveLength(0);
  });
  it("loads the admitted account after an explicit retryable read-admission failure", async () => {
    let reads = 0;
    ownerAnswer = () => {
      reads += 1;
      return reads === 1
        ? Response.json(
            { retryable: true, type: "https://ontos.dev/problems/gateway-unavailable" },
            { status: 503 },
          )
        : Response.json({ account, state: "authenticated" });
    };
    const response = await readAccount();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ account, state: "authenticated" });
    expect(ownerRequests).toHaveLength(2);
    expect(issuerRequests).toHaveLength(2);
  });
  it.each<Schema.JsonObject>([
    registration,
    login,
    { email: registration.email, operation: "resend-verification" },
    { operation: "logout" },
  ])("never replays an unavailable credential or account write", async (input) => {
    ownerAnswer = () => Response.json({}, { status: 503 });
    const response = await submit(input);
    expect(response.status).toBe(503);
    expect(ownerRequests).toHaveLength(1);
    expect(issuerRequests).toHaveLength(1);
  });
  it("never replays credentials after an ambiguous transport failure", async () => {
    ownerAnswer = () => disconnect;
    const response = await submit(login);
    expect(response.status).toBe(503);
    expect(ownerRequests).toHaveLength(1);
    expect(issuerRequests).toHaveLength(1);
  });
  it("never replays a GET that consumes an email-verification token", async () => {
    ownerAnswer = () => Response.json({}, { status: 503 });
    const response = await callRoute(
      verifyEmail,
      new Request(
        `${origin}/commerce-customer-context-api/api/portal-auth/verify-email?token=one-time-test-token`,
      ),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`${origin}/overeni-emailu?stav=nedostupne`);
    expect(ownerRequests).toHaveLength(1);
    expect(issuerRequests).toHaveLength(1);
  });
  it("forwards only the isolated portal realm cookie", () => {
    expect(
      portalCookie(
        "staff.session=secret; commerce-portal.session_token=one; __Secure-commerce-portal.session_data=two; arbitrary=three",
      ),
    ).toBe("commerce-portal.session_token=one; __Secure-commerce-portal.session_data=two");
  });
  it("stages real names and phone but takes selling scope only from server configuration", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    ownerAnswer = () =>
      Response.json({
        attempt: { state: "IN_PROGRESS" },
        outcome: "CREATED",
        providerSubjectId: "not-public",
      });
    const response = await submit({
      ...registration,
      partyId: "attacker",
      phone: " 777 123 456 ",
      sellingLegalEntityId: "attacker",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "ENROLLMENT_STARTED" });
    const sent = requestAt(ownerRequests, 0);
    expect(new URL(sent.url).pathname).toBe(`${ownerBase}/customer-enrollments`);
    // The seller is the one the storefront's access token names; the edge states it to the realm.
    expect(await sent.json()).toEqual({
      displayName: "Real Customer",
      email: "real@example.test",
      journey: "RETAIL_SELF_ENROLLMENT",
      password: registration.password,
      phone: "777 123 456",
    });
    const { headers } = sent;
    expect(headers.get("cookie")).toBe("commerce-portal.session_token=customer");
    expect(headers.get("idempotency-key")).toBe(`storefront-enrollment:${requestId}`);
    expect(headers.get("idempotency-key")).not.toContain(registration.password);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
  it.each([undefined, "", "   ", "---", "77712345", "+0123456789", "777123456x"])(
    "rejects an invalid AKROS phone before B2C enrollment or a B2B lead (%j)",
    async (phone) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      const contact = phone === undefined ? registrationWithoutPhone : { ...registration, phone };
      const consumer = await submit(contact);
      const business = await submit({
        ...contact,
        b2b: true,
        companyName: "AKROS Test s.r.o.",
        ico: "12345678",
      });
      expect(consumer.status).toBe(400);
      expect(business.status).toBe(400);
      expect(ownerRequests).toHaveLength(0);
      expect(issuerRequests).toHaveLength(0);
    },
  );
  it.each([undefined, "", "   "])(
    "ŠroubShop requires a phone before filing a B2B lead but accepts B2C without one (%j)",
    async (phone) => {
      ownerAnswer = b2bOwnerAnswer();
      const contact = phone === undefined ? registrationWithoutPhone : { ...registration, phone };
      const business = await submit({
        ...contact,
        b2b: true,
        companyName: "AKROS Test s.r.o.",
        ico: "12345678",
      });
      expect(business.status).toBe(400);
      expect(ownerRequests).toHaveLength(0);

      const consumer = await submit({ ...contact, b2b: false });
      expect(consumer.status).toBe(200);
      expect(await consumer.json()).toEqual({ outcome: "ENROLLMENT_STARTED" });
      expect(ownerRequests).toHaveLength(1);
      expect(await requestAt(ownerRequests).json()).not.toHaveProperty("phone");
    },
  );
  const invalidRegistrations: readonly Schema.JsonObject[] = [
    { ...registration, password: "a".repeat(11), passwordConfirmation: "a".repeat(11) },
    { ...registration, passwordConfirmation: `${testPassword}-different` },
    { ...registration, termsAccepted: false },
    { ...registration, requestId: "-".repeat(36) },
    { ...registration, b2b: true },
    { ...registration, b2b: true, companyName: "AKROS Test s.r.o." },
    { ...registration, b2b: true, companyName: " ", ico: "12345678" },
    { ...registration, b2b: true, companyName: "AKROS Test s.r.o.", ico: "1234" },
    { ...registration, b2b: true, companyName: "AKROS Test s.r.o.", dic: "CZ123", ico: "12345678" },
  ];
  it.each(invalidRegistrations)(
    "rejects invalid registration before any owner call (%j)",
    async (invalid) => {
      rstest.stubEnv("STOREFRONT_BRAND", "akros");
      const response = await submit(invalid);
      expect(response.status).toBe(400);
      expect(ownerRequests).toHaveLength(0);
      expect(issuerRequests).toHaveLength(0);
    },
  );
  it("stages declared B2B company details with the retail enrollment and normalizes the optional VAT id", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    ownerAnswer = b2bOwnerAnswer();
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "  AKROS Test s.r.o.  ",
      dic: " cz12345678 ",
      ico: " 12345678 ",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ b2bRequest: "PENDING", outcome: "ENROLLMENT_STARTED" });
    expect(ownerRequests).toHaveLength(2);
    const lead = requestAt(ownerRequests, 0);
    expect(new URL(lead.url).pathname).toBe(`${ownerBase}/inquiries`);
    expect(lead.headers.get("idempotency-key")).toMatch(/^sf-inquiry-[\da-f-]{73}$/u);
    expect(await lead.json()).toEqual(b2bLeadBody("CZ12345678"));
    const sent = requestAt(ownerRequests, 1);
    expect(new URL(sent.url).pathname).toBe(`${ownerBase}/customer-enrollments`);
    expect(await sent.json()).toEqual({
      company: { dic: "CZ12345678", ico: "12345678", name: "AKROS Test s.r.o." },
      displayName: "Real Customer",
      email: "real@example.test",
      journey: "RETAIL_SELF_ENROLLMENT",
      password: registration.password,
      phone: registration.phone,
    });
  });
  it("accepts a B2B registration without the optional VAT id", async () => {
    rstest.stubEnv("STOREFRONT_BRAND", "akros");
    ownerAnswer = b2bOwnerAnswer();
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      dic: "",
      ico: "12345678",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ b2bRequest: "PENDING", outcome: "ENROLLMENT_STARTED" });
    expect(ownerRequests).toHaveLength(2);
    expect(await requestAt(ownerRequests, 0).json()).toEqual(b2bLeadBody("neuvedeno"));
    expect(await requestAt(ownerRequests, 1).json()).toMatchObject({
      company: { ico: "12345678", name: "AKROS Test s.r.o." },
      journey: "RETAIL_SELF_ENROLLMENT",
    });
  });
  it("confirms a filed B2B request even when account enrollment is refused", async () => {
    ownerAnswer = b2bOwnerAnswer(() =>
      Response.json({ code: "ACTION_PERMISSION_DENIED" }, { status: 403 }),
    );
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      ico: "12345678",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      b2bRequest: "PENDING",
      message:
        "Registraci se nepodařilo dokončit. Zkontrolujte údaje. Pokud už máte účet, zkuste se přihlásit.",
    });
    expect(ownerRequests).toHaveLength(2);
    expect(new URL(requestAt(ownerRequests, 0).url).pathname).toBe(`${ownerBase}/inquiries`);
    expect(new URL(requestAt(ownerRequests, 1).url).pathname).toBe(
      `${ownerBase}/customer-enrollments`,
    );
  });
  it("confirms a filed B2B request even when account enrollment is unavailable", async () => {
    ownerAnswer = async (request) =>
      new URL(request.url).pathname === `${ownerBase}/inquiries`
        ? await leadReceipt(request)
        : disconnect;
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      ico: "12345678",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      b2bRequest: "PENDING",
      message: "Spojení s účtem je dočasně nedostupné. Zkuste to prosím znovu.",
    });
    expect(ownerRequests).toHaveLength(2);
  });
  it("never reuses a B2B request id, so a retry after staff decided the first request files a new one", async () => {
    ownerAnswer = b2bOwnerAnswer(() =>
      Response.json({ code: "ACTION_PERMISSION_DENIED" }, { status: 403 }),
    );
    const unchanged = {
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      ico: "12345678",
    };
    await submit(unchanged);
    await submit(unchanged);
    expect(ownerRequests).toHaveLength(4);
    const first = decodeLead(await requestAt(ownerRequests, 0).json());
    const retried = decodeLead(await requestAt(ownerRequests, 2).json());
    expect(retried.inquiry.requestId).not.toBe(first.inquiry.requestId);
    // The account enrollment stays one intent across the retry.
    for (const index of [1, 3]) {
      expect(requestAt(ownerRequests, index).headers.get("idempotency-key")).toBe(
        `storefront-enrollment:${requestId}`,
      );
    }
  });
  it("reports a B2B request the owner already holds as pending, apart from the enrollment", async () => {
    ownerAnswer = (request) =>
      new URL(request.url).pathname === `${ownerBase}/inquiries`
        ? Response.json(
            { code: "ACTION_ALREADY_COMMITTED", invocationId: "original-task" },
            { status: 409 },
          )
        : Response.json({ code: "ACTION_PERMISSION_DENIED" }, { status: 403 });
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      ico: "12345678",
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      b2bRequest: "ALREADY_PENDING",
      message:
        "Registraci se nepodařilo dokončit. Zkontrolujte údaje. Pokud už máte účet, zkuste se přihlásit.",
    });
    expect(ownerRequests).toHaveLength(2);
  });
  it.each([
    { code: "ACTION_COMMIT_UNCONFIRMED", status: 503 },
    { code: "ACTION_REVISION_CONFLICT", status: 409 },
  ])("never confirms a B2B request the owner did not store ($code)", async ({ code, status }) => {
    ownerAnswer = () => Response.json({ code }, { status });
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      ico: "12345678",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("b2bRequest");
    expect(ownerRequests).toHaveLength(1);
  });
  it("refuses a B2B registration before enrollment when the staff lead cannot be filed", async () => {
    ownerAnswer = () => Response.json({ code: "ACTION_SERVICE_UNAVAILABLE" }, { status: 503 });
    const response = await submit({
      ...registration,
      b2b: true,
      companyName: "AKROS Test s.r.o.",
      ico: "12345678",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("b2bRequest");
    expect(ownerRequests).toHaveLength(1);
    expect(new URL(requestAt(ownerRequests, 0).url).pathname).toBe(`${ownerBase}/inquiries`);
  });
  it("does not stage company fields or a lead for a B2C registration", async () => {
    ownerAnswer = () => Response.json({ attempt: { state: "IN_PROGRESS" }, outcome: "CREATED" });
    const response = await submit({
      ...registration,
      b2b: false,
      companyName: "Unexpected s.r.o.",
      dic: "CZ87654321",
      ico: "87654321",
    });
    expect(response.status).toBe(200);
    expect(ownerRequests).toHaveLength(1);
    expect(new URL(requestAt(ownerRequests, 0).url).pathname).toBe(
      `${ownerBase}/customer-enrollments`,
    );
    const sent = await requestAt(ownerRequests, 0).json();
    expect(sent).not.toHaveProperty("company");
  });
  it("accepts the minimum password length", () => {
    expect(
      registrationInput({
        ...registration,
        password: "a".repeat(12),
        passwordConfirmation: "a".repeat(12),
      }).password,
    ).toHaveLength(12);
  });
  it.each([null, "https://foreign.example.test"])(
    "refuses a missing or foreign origin before authentication (%s)",
    async (value) => {
      const response = await submit({ operation: "logout" }, value);
      expect(response.status).toBe(403);
      expect(ownerRequests).toHaveLength(0);
      expect(issuerRequests).toHaveLength(0);
    },
  );
  it.each(["unknown@example.test", "known@example.test"])(
    "does not admit rejected credentials for %s",
    async (email) => {
      ownerAnswer = () =>
        Response.json(
          { code: "invalid_credentials", token: "never-forward" },
          { headers: { "set-cookie": "commerce-portal.session_token=bad; HttpOnly" }, status: 401 },
        );
      const response = await submit({ email, operation: "login", password: testPassword });
      expect(response.status).toBe(401);
      expect(response.headers.getSetCookie()).toEqual([]);
    },
  );
  it("exposes only the typed verification-required code for a rejected login", async () => {
    ownerAnswer = () =>
      Response.json(
        { code: "PORTAL_EMAIL_UNVERIFIED", providerSubjectId: "private", token: "private" },
        { status: 403 },
      );
    const response = await submit(login);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "verification_required" });
    expect(response.headers.getSetCookie()).toEqual([]);
  });
  it.each([
    [403, "ACTION_PERMISSION_DENIED"],
    [404, "CUSTOMER_ENROLLMENT_NOT_FOUND"],
  ])("offers account recovery after a registration refusal (%s, %s)", async (status, code) => {
    ownerAnswer = () => Response.json({ code, detail: "private provider detail" }, { status });
    const response = await submit(registration);
    expect(response.status).toBe(status);
  });
  it("reports an unavailable Commerce registration without leaking the owner response", async () => {
    const warning = rstest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      ownerAnswer = () =>
        Response.json(
          { code: "ACTION_SERVICE_UNAVAILABLE", detail: "private provider detail" },
          { status: 503 },
        );
      const response = await submit(registration);
      expect(response.status).toBe(503);
      expect(warning).toHaveBeenCalledWith(expect.anything(), {
        code: "ACTION_SERVICE_UNAVAILABLE",
        status: 503,
      });
    } finally {
      warning.mockRestore();
    }
  });
  it("does not forward arbitrary provider error codes", async () => {
    ownerAnswer = () => Response.json({ code: "provider_internal_error" }, { status: 503 });
    const response = await submit(login);
    expect(await response.json()).not.toHaveProperty("code");
  });
  it("forwards a real admitted session cookie, never staff cookies or provider metadata", async () => {
    const upstream = new Headers();
    upstream.append("set-cookie", "commerce-portal.session_token=real; HttpOnly; SameSite=Lax");
    upstream.append("set-cookie", "staff.session=not-the-customer-realm; HttpOnly");
    ownerAnswer = (request) =>
      new URL(request.url).pathname.endsWith("/portal-account/enrollment")
        ? Response.json({ code: "enrollment_not_found" }, { status: 404 })
        : Response.json(
            {
              outcome: "SESSION_CREATED",
              session: { providerSubjectId: "internal", sessionRef: "internal" },
            },
            { headers: upstream },
          );
    const response = await submit(login);
    expect(await response.json()).toEqual({ outcome: "SESSION_CREATED" });
    expect(response.headers.getSetCookie()).toEqual([
      "commerce-portal.session_token=real; HttpOnly; SameSite=Lax",
    ]);
  });
  it("opens a staff session with a one-time code alone and marks the browser for its banner", async () => {
    const code = "c".repeat(43);
    ownerAnswer = () =>
      Response.json(
        { outcome: "SESSION_CREATED" },
        { headers: { "set-cookie": "commerce-portal.session_token=staff; HttpOnly" } },
      );
    const response = await submit({ code, operation: "staff-login" });
    expect(await response.json()).toEqual({ outcome: "SESSION_CREATED" });
    const sent = requestAt(ownerRequests, 0);
    expect(new URL(sent.url).pathname).toBe(`${ownerBase}/portal-sessions`);
    expect(await sent.json()).toEqual({ staffCode: code });
    expect(response.headers.getSetCookie()).toEqual([
      "commerce-portal.session_token=staff; HttpOnly",
      expect.stringMatching(
        /^akros-staff-session=[\da-f-]{36}; Max-Age=1800; Path=\/; SameSite=Lax$/u,
      ),
    ]);
    // A used or late code is said as such, never as a wrong password, and opens nothing.
    ownerAnswer = () => Response.json({ code: "PORTAL_CREDENTIALS_INVALID" }, { status: 401 });
    const late = await submit({ code, operation: "staff-login" });
    expect(late.status).toBe(401);
    expect(late.headers.getSetCookie()).toEqual([]);
    expect(await late.json()).toMatchObject({
      message: expect.stringContaining("už neplatí"),
    });
  });
  it("tells the browser who acts as the customer, by name only", async () => {
    const impersonation = {
      expiresAt: "2027-01-02T10:30:00.000Z",
      staffName: "Eva Obsluha",
      testOrders: true,
    };
    ownerAnswer = () =>
      Response.json({
        account,
        impersonation: { ...impersonation, staffPrincipalId: "private" },
        state: "authenticated",
      });
    const response = await readAccount();
    expect(await response.json()).toEqual({ account, impersonation, state: "authenticated" });
  });
  it("does not forward pending MFA cookies as a completed login", async () => {
    ownerAnswer = () =>
      Response.json(
        { outcome: "MFA_REQUIRED" },
        { headers: { "set-cookie": "commerce-portal.session_token=pending; HttpOnly" } },
      );
    const response = await submit(login);
    expect(response.status).toBe(403);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
  it("reads only the live owner-admitted account and strips extra fields", async () => {
    ownerAnswer = () =>
      Response.json({
        account: { ...account, token: "private" },
        session: "private",
        state: "authenticated",
      });
    const response = await readAccount();
    expect(await response.json()).toEqual({ account, state: "authenticated" });
    expect(new URL(requestAt(ownerRequests, 0).url).pathname).toBe(`${ownerBase}/portal-account`);
  });
  it("returns anonymous for a revoked session and never invents a customer", async () => {
    // The edge answers a session the realm does not prove as an anonymous shopper.
    ownerAnswer = () => Response.json({ state: "anonymous" });
    const response = await readAccount("revoked");
    expect(ownerRequests).toHaveLength(1);
    expect(await response.json()).toEqual({ account: null, state: "anonymous" });
  });
  it("answers a signed-in person whose registration is unfinished with its real state, never 5xx", async () => {
    ownerAnswer = (request) =>
      new URL(request.url).pathname.endsWith("/portal-account")
        ? Response.json({ code: "account_disabled" }, { status: 403 })
        : Response.json({ attemptId: "private", revision: 3, state: "VERIFICATION_REQUIRED" });
    const response = await readAccount();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      account: null,
      enrollment: { revision: 3, state: "VERIFICATION_REQUIRED" },
      state: "enrollment",
    });
  });
  it("wakes a registration parked on e-mail verification at sign-in", async () => {
    const paths: string[] = [];
    ownerAnswer = (request) => {
      const path = new URL(request.url).pathname;
      paths.push(`${request.method} ${path.slice(ownerBase.length)}`);
      if (path.endsWith("/portal-sessions")) {
        return Response.json(
          { outcome: "SESSION_CREATED" },
          { headers: { "set-cookie": "commerce-portal.session_token=fresh; HttpOnly" } },
        );
      }
      if (path.endsWith("/portal-account/enrollment")) {
        return Response.json({ revision: 3, state: "VERIFICATION_REQUIRED" });
      }
      return Response.json({ revision: 4, state: "IN_PROGRESS" });
    };
    const response = await submit(login);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "SESSION_CREATED" });
    expect(paths).toEqual([
      "POST /portal-sessions",
      "GET /portal-account/enrollment",
      "POST /portal-account/enrollment/resumptions",
    ]);
    expect(requestAt(ownerRequests, 2).headers.get("cookie")).toBe(
      "commerce-portal.session_token=fresh",
    );
  });
  it.each([
    null,
    {},
    { revision: 3, state: 42 },
    { revision: "3", state: "VERIFICATION_REQUIRED" },
    { revision: 1.5, state: "VERIFICATION_REQUIRED" },
    { revision: Number.MAX_SAFE_INTEGER + 1, state: "VERIFICATION_REQUIRED" },
  ])(
    "omits malformed enrollment progress without exposing owner metadata (%j)",
    async (progress) => {
      ownerAnswer = (request) =>
        new URL(request.url).pathname.endsWith("/portal-account")
          ? Response.json({ code: "account_disabled" }, { status: 403 })
          : Response.json(progress);
      const response = await readAccount();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        account: null,
        enrollment: null,
        state: "enrollment",
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(ownerRequests).toHaveLength(2);
    },
  );
  it.each([200, 503])(
    "preserves only host-only Portal cookies when a logout body exceeds its %s bound",
    async (status) => {
      const headers = new Headers();
      headers.append("set-cookie", "commerce-portal.session_token=; Max-Age=0; HttpOnly");
      headers.append(
        "set-cookie",
        "__Secure-commerce-portal.session_data=rotated; HttpOnly; Secure",
      );
      headers.append("set-cookie", "staff.session=must-not-cross; HttpOnly");
      headers.append("set-cookie", "unrelated=must-not-cross; HttpOnly");
      headers.append("set-cookie", "commerce-portal.session_data=must-not-cross; Domain=shop.test");
      ownerAnswer = () =>
        Response.json(
          { padding: "x".repeat((status === 200 ? RESPONSE_BYTES : ERROR_BYTES) + 1) },
          { headers, status },
        );
      const response = await submit({ operation: "logout" });
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: "body_oversize" });
      expect(response.headers.getSetCookie()).toEqual([
        "commerce-portal.session_token=; Max-Age=0; HttpOnly",
        "__Secure-commerce-portal.session_data=rotated; HttpOnly; Secure",
      ]);
      expect(ownerRequests).toHaveLength(1);
      expect(issuerRequests).toHaveLength(1);
      ownerAnswer = () => Response.json({ outcome: "SESSION_REVOKED" });
      const next = await submit({ operation: "logout" });
      expect(next.headers.getSetCookie()).toEqual([]);
      expect(ownerRequests).toHaveLength(2);
    },
  );
  it.each([
    ["account read", "/api/ontos/account", async () => GET, undefined],
    [
      "profile",
      "/api/ontos/account/profile",
      async () => {
        const route = await import("@/app/api/ontos/account/profile/route");
        return route.GET;
      },
      undefined,
    ],
    [
      "consent",
      "/api/ontos/account/consent",
      async () => {
        const route = await import("@/app/api/ontos/account/consent/route");
        return route.GET;
      },
      undefined,
    ],
    [
      "password",
      "/api/ontos/account/password",
      async () => {
        const route = await import("@/app/api/ontos/account/password/route");
        return route.POST;
      },
      { currentPassword: testPassword, newPassword: `${testPassword}-new` },
    ],
    [
      "enrollment",
      "/api/ontos/enrollment",
      async () => {
        const route = await import("@/app/api/ontos/enrollment/route");
        return route.GET;
      },
      undefined,
    ],
    [
      "orders",
      "/api/ontos/orders",
      async () => {
        const route = await import("@/app/api/ontos/orders/route");
        return route.GET;
      },
      undefined,
    ],
    [
      "reorder",
      "/api/ontos/account/reorder",
      async () => {
        const route = await import("@/app/api/ontos/account/reorder/route");
        return route.POST;
      },
      { orderId: "saved-order" },
    ],
  ] as const)(
    "preserves Portal rotation at the %s outer failure boundary",
    async (_name, path, load, body) => {
      ownerAnswer = () =>
        Response.json(
          { padding: "x".repeat(ERROR_BYTES + 1) },
          {
            headers: { "set-cookie": "commerce-portal.session_token=rotated; HttpOnly" },
            status: 503,
          },
        );
      const init: RequestInit = {
        headers: {
          "content-type": "application/json",
          cookie: "commerce-portal.session_token=old",
          origin,
        },
        method: body === undefined ? "GET" : "POST",
      };
      if (body !== undefined) {
        init.body = JSON.stringify(body);
      }
      const response = await callRoute(await load(), new Request(`${origin}${path}`, init));
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ code: "body_oversize" });
      expect(response.headers.getSetCookie()).toEqual([
        "commerce-portal.session_token=rotated; HttpOnly",
      ]);
      expect(ownerRequests).toHaveLength(1);
      expect(issuerRequests).toHaveLength(1);
    },
  );
  it.each([
    { email: "real@example.test", operation: "login", password: registration.password },
    registration,
    { email: "real@example.test", operation: "resend-verification" },
    { email: "real@example.test", operation: "request-password-reset" },
    {
      newPassword: `${testPassword}-new`,
      operation: "reset-password",
      passwordConfirmation: `${testPassword}-new`,
    },
  ])(
    "does not relay unconfirmed session or public recovery/resend cookies after a body failure (%j)",
    async (body) => {
      ownerAnswer = () =>
        Response.json(
          { padding: "x".repeat(ERROR_BYTES + 1) },
          {
            headers: { "set-cookie": "commerce-portal.session_token=must-not-cross; HttpOnly" },
            status: 503,
          },
        );
      const response = await callRoute(
        POST,
        new Request(`${origin}/api/ontos/account`, {
          body: JSON.stringify(body),
          headers: {
            "content-type": "application/json",
            cookie: "akros-password-reset=reset-token-value",
            origin,
          },
          method: "POST",
        }),
      );
      expect(response.status).toBe(502);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(ownerRequests).toHaveLength(1);
      expect(issuerRequests).toHaveLength(1);
    },
  );
  it("preserves received Portal revocation cookies when the caller aborts a logout body", async () => {
    const controller = new AbortController();
    const received = Promise.withResolvers<null>();
    const release = Promise.withResolvers<null>();
    const events = channel("undici:request:headers");
    const logoutHeaders = Schema.is(
      Schema.Struct({
        request: Schema.Struct({
          path: Schema.Literal(`${STOREFRONT_API_PREFIX}/portal-sessions/current`),
        }),
      }),
    );
    const observe = (
      message: Parameters<Parameters<ReturnType<typeof channel>["subscribe"]>[0]>[0],
    ) => {
      if (logoutHeaders(message)) {
        received.resolve(null);
      }
    };
    events.subscribe(observe);
    streamedRelay = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(body) {
            body.enqueue(new TextEncoder().encode('{"outcome":'));
            void release.promise.then(() => body.close());
          },
        }),
        {
          headers: {
            "content-type": "application/json",
            "ontos-portal-set-cookies": JSON.stringify([
              "commerce-portal.session_token=; Max-Age=0; HttpOnly",
            ]),
          },
        },
      );
    const pending = callRoute(
      POST,
      new Request(`${origin}/api/ontos/account`, {
        body: JSON.stringify({ operation: "logout" }),
        headers: { "content-type": "application/json", origin },
        method: "POST",
        signal: controller.signal,
      }),
    );
    try {
      await received.promise;
      // The native HTTP header event precedes fetch's resolution microtask; let it deliver the headers first.
      await setImmediate();
      controller.abort();
      release.resolve(null);
      const response = await pending;
      expect(response.status).toBe(499);
      expect(await response.json()).toMatchObject({ code: "cancelled" });
      expect(response.headers.getSetCookie()).toEqual([
        "commerce-portal.session_token=; Max-Age=0; HttpOnly",
      ]);
      expect(ownerRequests).toHaveLength(1);
      expect(issuerRequests).toHaveLength(1);
    } finally {
      events.unsubscribe(observe);
      controller.abort();
      release.resolve(null);
      await pending;
    }
  });
  it("logs out through the real owner and forwards only its expired realm cookie", async () => {
    ownerAnswer = () =>
      Response.json(
        { outcome: "SESSION_REVOKED" },
        { headers: { "set-cookie": "commerce-portal.session_token=; Max-Age=0; HttpOnly" } },
      );
    const response = await submit({ operation: "logout", partyId: "ignored" });
    expect(response.status).toBe(200);
    expect(new URL(requestAt(ownerRequests, 0).url).pathname).toBe(
      `${ownerBase}/portal-sessions/current`,
    );
    expect(response.headers.getSetCookie()).toEqual([
      "commerce-portal.session_token=; Max-Age=0; HttpOnly",
    ]);
  });
});

describe("verification resend transport", () => {
  it.each(["unknown@example.test", "verified@example.test", "waiting@example.test"])(
    "returns the same acknowledgement for %s without forwarding identities or any realm cookies",
    async (email) => {
      ownerAnswer = () =>
        Response.json(
          { outcome: "EMAIL_VERIFICATION_REQUESTED", providerSubjectId: "private" },
          { headers: { "set-cookie": "commerce-portal.session_token=must-not-cross; HttpOnly" } },
        );
      const response = await submit({
        email: email.toUpperCase(),
        operation: "resend-verification",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ outcome: "EMAIL_VERIFICATION_REQUESTED" });
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const sent = requestAt(ownerRequests, 0);
      expect(new URL(sent.url).pathname).toBe(`${ownerBase}/email-verification-requests`);
      expect(await sent.json()).toEqual({ email });
      expect(sent.headers.get("cookie")).toBeNull();
    },
  );
  it.each<Schema.JsonObject>([
    { email: "invalid", operation: "resend-verification" },
    {
      email: "valid@example.test",
      operation: "resend-verification",
      providerSubjectId: "attacker",
    },
    { email: "valid@example.test", operation: "resend-verification", partyId: "attacker" },
    { email: "valid@example.test", operation: "resend-verification", password: testPassword },
  ])("rejects malformed or identity-bearing resend requests before the owner", async (input) => {
    const response = await submit(input);
    expect(response.status).toBe(400);
    expect(ownerRequests).toHaveLength(0);
    expect(issuerRequests).toHaveLength(0);
  });
  it.each([null, "https://attacker.example.test"])(
    "rejects an untrusted resend origin %s",
    async (value) => {
      const response = await submit(
        { email: "valid@example.test", operation: "resend-verification" },
        value,
      );
      expect(response.status).toBe(403);
      expect(ownerRequests).toHaveLength(0);
      expect(issuerRequests).toHaveLength(0);
    },
  );
  it("preserves owner throttling without exposing provider details or cookies", async () => {
    ownerAnswer = () =>
      Response.json({ code: "rate_limited", providerSubjectId: "private" }, { status: 429 });
    const response = await submit({
      email: "valid@example.test",
      operation: "resend-verification",
    });
    expect(response.status).toBe(429);
    expect(response.headers.getSetCookie()).toEqual([]);
  });
});

it("ŠroubShop lets the owner apply Party phone rules and preserves invalid-number rejection", async () => {
  ownerAnswer = () => Response.json({ code: "invalid_request" }, { status: 400 });
  const response = await submit({ ...registration, phone: "---" });
  expect(response.status).toBe(400);
  expect(ownerRequests).toHaveLength(1);
  expect(issuerRequests).toHaveLength(1);
  const sent = Result.getOrThrow(decodeJsonObject(await requestAt(ownerRequests, 0).json()));
  expect(sent.phone).toBe("---");
});

const portalRequests = () =>
  ownerRequests.filter((request) => new URL(request.url).pathname.includes("/portal-account"));

describe("checkout address book transport", () => {
  const postalAddress = {
    addressLine1: "Hlavná 1",
    city: "Bratislava",
    countryCode: "SK",
    postalCode: "811 01",
  };
  const czechAddress = {
    addressLine1: "Javorová 18",
    city: "Praha",
    countryCode: "CZ",
    postalCode: "102 00",
  };
  const slovakMarketId = "71000000-0000-4000-8000-000000000026";
  /** The Slovak market as the market catalog and merchandise describe it; any other request is the portal's. */
  const inSlovakMarket =
    (portal: (request: Request) => Response) =>
    (request: Request): Response => {
      const { pathname } = new URL(request.url);
      if (pathname === `${ownerBase}/catalog-reads/market-catalog`) {
        const effectivePeriod = { startsAt: "2020-01-01T00:00:00.000Z" };
        const marketRef = { resourceId: slovakMarketId };
        const sellingLegalEntityRef = { resourceId: sellingLegalEntityId };
        return Response.json({
          associations: [
            {
              channel: "B2C",
              effectivePeriod,
              marketRef,
              sellingLegalEntityRef,
              storefrontRef: { appId: "akros-storefront", tenantId: "tenant" },
            },
          ],
          markets: [
            {
              effectivePeriod,
              jurisdictions: [{ code: "SK", kind: "COUNTRY" }],
              lifecycle: "ACTIVE",
              marketCode: "AKROS-SK",
              marketRef,
              sellingLegalEntityRef,
              supportedLocales: ["sk"],
            },
          ],
        });
      }
      if (pathname === `${ownerBase}/currency-aware/merchandise/records`) {
        return Response.json({
          market: { configured: true, currency: "EUR", marketId: slovakMarketId },
          products: [],
          revision: 1,
        });
      }
      return portal(request);
    };

  it("reads drafts for the active market without fetching its offer", async () => {
    clearSharedReads();
    const snapshot = { customerAccountId: requestId, marketId: slovakMarketId, revision: 0 };
    ownerAnswer = inSlovakMarket(() => Response.json(snapshot));
    const response = await callRoute(
      namedCarts,
      new Request(`${origin}/api/ontos/carts`, {
        headers: {
          cookie: "commerce-portal.session_token=customer",
          "x-akros-market-locale": "sk",
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(snapshot);
    expect(ownerRequests.map((req) => new URL(req.url).pathname)).toEqual([
      `${ownerBase}/catalog-reads/market-catalog`,
      `${ownerBase}/merchandise/customer-carts`,
    ]);
    expect(new URL(requestAt(issuerRequests, 1).url).searchParams.get("marketId")).toBe(
      slovakMarketId,
    );
  });

  it("refuses drafts outside the storefront's market associations", async () => {
    clearSharedReads();
    ownerAnswer = inSlovakMarket(() => Response.json({}));
    const response = await callRoute(
      namedCarts,
      new Request(`${origin}/api/ontos/carts`, {
        headers: {
          cookie: "commerce-portal.session_token=customer",
          "x-akros-market-locale": "cs",
        },
      }),
    );
    expect(response.status).toBe(404);
    expect(ownerRequests).toHaveLength(1);
  });

  it("uses the customer's session and projects only usable addresses in the market's countries", async () => {
    ownerAnswer = inSlovakMarket(() =>
      Response.json({
        addresses: [
          {
            addressId: "address-1",
            postalAddress,
            purposes: ["DELIVERY"],
            revision: 1,
            source: "STOREFRONT",
          },
          {
            addressId: "czech-address",
            postalAddress: czechAddress,
            purposes: ["DELIVERY"],
            revision: 1,
            source: "STOREFRONT",
          },
          { addressId: "party-address", purposes: ["BILLING"], revision: 1, source: "PARTY" },
        ],
        defaults: { revision: 1 },
      }),
    );
    const context = nextRequest(origin, {
      headers: new Headers({
        cookie: "staff.session=private; commerce-portal.session_token=customer",
        host: "localhost:3070",
        "x-akros-market-locale": "sk",
      }),
    });
    try {
      expect(await context.run(readCheckoutAddressBook)).toEqual([
        {
          city: "Bratislava",
          country: "SK",
          id: "address-1",
          postalCode: "811 01",
          purposes: ["DELIVERY"],
          street: "Hlavná 1",
        },
      ]);
      const sent = requestAt(portalRequests());
      expect(new URL(sent.url).pathname).toBe(`${ownerBase}/portal-account/addresses`);
      expect(sent.headers.get("cookie")).toBe("commerce-portal.session_token=customer");
    } finally {
      await context.close();
    }
  });

  const saveAddress = (address: typeof postalAddress) =>
    callRoute(
      postAddress,
      new Request(`${origin}/api/ontos/account/addresses`, {
        body: JSON.stringify({
          operationId: requestId,
          postalAddress: address,
          profileId: "foreign-profile",
          purpose: "BILLING",
        }),
        headers: {
          "content-type": "application/json",
          cookie: "commerce-portal.session_token=customer",
          origin,
          "x-akros-market-locale": "sk",
        },
        method: "POST",
      }),
    );
  it("refuses to save an address outside the market's countries", async () => {
    ownerAnswer = inSlovakMarket(() => Response.json({ outcome: "SAVED" }));
    const response = await saveAddress(czechAddress);
    expect(response.status).toBe(400);
    expect(portalRequests()).toEqual([]);
  });
  it("forwards the stable intent and leaves profile selection to the owner", async () => {
    ownerAnswer = inSlovakMarket(() => Response.json({ outcome: "SAVED" }));
    const response = await saveAddress(postalAddress);
    expect(response.status).toBe(204);
    const sent = requestAt(portalRequests());
    expect(new URL(sent.url).pathname).toBe(`${ownerBase}/portal-account/address-book/commands`);
    expect(sent.headers.get("idempotency-key")).toBe(requestId);
    expect(await sent.json()).toEqual({
      operation: "add",
      operationId: requestId,
      postalAddress,
      purposes: ["BILLING"],
    });
  });
});

describe("company invitation", () => {
  const invitationId = "f1cd7525-680f-4a37-8c35-d07af211a122";
  const proof = { claimProof: randomBytes(32).toString("hex"), proofReference: "reference" };
  const claim = (
    cookie = "commerce-portal.session_token=customer; staff.session=other",
    from = origin,
  ) =>
    callRoute(
      acceptInvitation,
      new Request(`${origin}/api/ontos/account/invitation`, {
        body: Schema.encodeSync(Schema.fromJsonString(Schema.JsonObject))({
          ...proof,
          counterpartyId: requestId,
          invitationId,
          requestId,
        }),
        headers: { "content-type": "application/json", cookie, origin: from },
        method: "POST",
      }),
    );
  it("binds acceptance only to the portal session and link, never to a submitted company", async () => {
    ownerAnswer = () =>
      Response.json({
        counterpartyId: sellingLegalEntityId,
        invitationId,
        permissions: ["counterparty.profile.read"],
        scope: "COUNTERPARTY",
      });
    const answer = await claim();
    expect(answer.status).toBe(204);
    const bytes = await answer.arrayBuffer();
    expect(bytes.byteLength).toBe(0);
    expect(await routeCallOf(requestAt(issuerRequests))).toMatchObject({
      body: proof,
      cookie: "commerce-portal.session_token=customer",
      idempotencyKey: requestId,
      origin,
      route: `PUT /invitations/${invitationId}/acceptance`,
    });
  });
  it("does not submit a proof for a guest or foreign origin", async () => {
    const guest = await claim("staff.session=other");
    expect(guest.status).toBe(401);
    const foreign = await claim(undefined, "https://elsewhere.test");
    expect(foreign.status).toBe(403);
    expect(ownerRequests).toHaveLength(0);
  });
  it("keeps recipient refusals private and rejects a success for a different invitation", async () => {
    ownerAnswer = () =>
      Response.json({ code: "INVITATION_RECIPIENT_MISMATCH", ...proof }, { status: 403 });
    const refused = await claim();
    expect(refused.status).toBe(403);
    const bytes = await refused.arrayBuffer();
    expect(bytes.byteLength).toBe(0);
    ownerAnswer = () =>
      Response.json({
        counterpartyId: sellingLegalEntityId,
        invitationId: requestId,
        permissions: [],
        scope: "COUNTERPARTY",
      });
    const mismatch = await claim();
    expect(mismatch.status).toBe(503);
  });
});
