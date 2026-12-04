// @vitest-environment node
import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST, PUT } from "@/app/api/ontos/enrollment/route";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";

const origin = "http://localhost:3070";
const url = `${origin}/api/ontos/enrollment`;
const cookie = "staff.session=private; commerce-portal.session_token=customer";
const contextPath = "/shell-super-app-api/auth/api-key/gateway-context";
const ownerBase = "/shell-super-app-api/commerce-customer-context";
const unavailableRead = () =>
  Response.json(
    { retryable: true, type: "https://ontos.dev/problems/gateway-unavailable" },
    { status: 503 },
  );
const gatewayContext = {
  apiBaseUrl: ownerBase,
  compositionRevision: "a".repeat(64),
  expiresAt: 4_000_000_000,
  token: "enrollment-test-assertion",
};
let network: Awaited<ReturnType<typeof serveHttp>>;
let answers: (() => Response)[];
let contextProblem: { code: string; status: number } | null;
let brokenShell: Awaited<ReturnType<typeof serveBrokenShell>> | null;

beforeEach(async () => {
  answers = [];
  contextProblem = null;
  network = await serveHttp((request) => {
    const path = new URL(request.url).pathname;
    if (path === contextPath) {
      return contextProblem
        ? Response.json({ code: contextProblem.code }, { status: contextProblem.status })
        : Response.json(gatewayContext);
    }
    const answer = answers.shift();
    if (!answer) {
      throw new Error(`Unexpected owner request: ${request.method} ${path}`);
    }
    return answer();
  });
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "enrollment-test-key");
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
});

const expectGatewayRequest = async (request: Request) => {
  const path = new URL(request.url).pathname;
  if (path === contextPath) {
    expect(request.method).toBe("POST");
    expect(request.headers.get("x-api-key")).toBe("enrollment-test-key");
    expect(await request.json()).toEqual({
      audience: "commerce-customer-context",
      legalEntityId: "71000000-0000-4000-8000-000000000024",
    });
  } else {
    expect(path.startsWith(`${ownerBase}/api/portal-auth/`)).toBe(true);
    expect(request.headers.get("authorization")).toBe(`Bearer ${gatewayContext.token}`);
    expect(request.headers.get("x-ontos-composition-revision")).toBe(
      gatewayContext.compositionRevision,
    );
  }
};

afterEach(async () => {
  try {
    await brokenShell?.close();
    await network.close();
  } finally {
    brokenShell = null;
    vi.unstubAllEnvs();
  }
  // Assert outside the server callback so its HTTP error handling cannot absorb a failed assertion.
  await Promise.all(network.requests.map(expectGatewayRequest));
});

const requestAt = (requests: readonly Request[], index: number) => {
  const request = requests[index];
  if (request === undefined) {
    throw new Error(`Missing request ${index}`);
  }
  return request;
};

const ownerRequests = () =>
  network.requests.filter((request) => new URL(request.url).pathname.startsWith(`${ownerBase}/`));
const ownerPaths = () =>
  ownerRequests().map((request) => new URL(request.url).pathname.slice(ownerBase.length));

const call = async (handler: typeof GET, request: Request) => {
  const init: RequestInit = { headers: request.headers, method: request.method };
  if (request.body !== null) {
    init.body = await request.text();
  }
  const context = nextRequest(request.url, init);
  try {
    return await context.run(() => handler(context.request));
  } finally {
    await context.close();
    await network.idle();
    await setImmediate();
    await setImmediate();
  }
};

// Socket closure is a real transport failure, unlike a served HTTP 503.
const serveBrokenShell = async (failures: number) => {
  const paths: string[] = [];
  let remainingFailures = failures;
  const handler = Effect.gen(function* brokenShellRequest() {
    const incoming = yield* HttpServerRequest.HttpServerRequest;
    // Receive the entire credential request before severing its connection.
    yield* incoming.text;
    const path = incoming.url;
    paths.push(path);
    if (path === contextPath && remainingFailures > 0) {
      remainingFailures -= 1;
      NodeHttpServerRequest.toIncomingMessage(incoming).socket.destroy();
      return HttpServerResponse.empty();
    }
    return HttpServerResponse.fromWeb(
      Response.json(path === contextPath ? gatewayContext : { state: "authenticated" }),
    );
  });
  const runtime = ManagedRuntime.make(
    Layer.provideMerge(HttpServer.serve(handler), NodeHttpServer.layerTest),
  );
  const shellOrigin = await runtime.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
  return {
    close: () => runtime.dispose(),
    origin: shellOrigin,
    paths,
  };
};

it("reloads progress from the verified owner without any browser registration handle", async () => {
  answers.push(
    () => Response.json({ code: "account_disabled" }, { status: 403 }),
    () =>
      Response.json({
        portalEnrollmentAttemptId: "private",
        providerSubjectId: "private",
        revision: 7,
        state: "RECONCILIATION_REQUIRED",
      }),
  );
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(await response.json()).toEqual({ revision: 7, state: "RECONCILIATION_REQUIRED" });
  const request = requestAt(ownerRequests(), 1);
  expect(new URL(request.url).pathname).toBe(`${ownerBase}/api/portal-auth/enrollment/current`);
  expect(request.method).toBe("GET");
  expect(request.headers.get("cookie")).toBe("commerce-portal.session_token=customer");
  expect(await request.text()).toBe("");
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it("confirms real customer admission before navigation, including mid-session binding", async () => {
  answers.push(() => Response.json({ state: "authenticated" }));
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(await response.json()).toEqual({ state: "ADMITTED" });
  expect(ownerRequests()).toHaveLength(1);
});

it("admits a verified customer after an explicit account read-admission failure", async () => {
  answers.push(unavailableRead, () => Response.json({ state: "authenticated" }));
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ state: "ADMITTED" });
  expect(ownerPaths()).toEqual([
    "/api/portal-auth/customer-account",
    "/api/portal-auth/customer-account",
  ]);
  for (const request of ownerRequests()) {
    expect(request.method).toBe("GET");
    expect(request.headers.get("cookie")).toBe("commerce-portal.session_token=customer");
  }
});

it.each([1, 3])(
  "never retries an ambiguous gateway transport failure (%s pending failures)",
  async (failures: number) => {
    brokenShell = await serveBrokenShell(failures);
    vi.stubEnv("ONTOS_SHELL_URL", brokenShell.origin);
    const response = await call(GET, new Request(url, { headers: { cookie } }));
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("state");
    expect(brokenShell.paths).toEqual([contextPath]);
  },
);

it.each([
  [503, "storefront_not_configured"],
  [403, "gateway_forbidden"],
])(
  "does not retry a configuration error or gateway denial (%s, %s)",
  async (status: number, code: string) => {
    contextProblem = { code, status };
    const response = await call(GET, new Request(url, { headers: { cookie } }));
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("state");
    // The failed mint is the one ownerRequest attempt; no owner HTTP call is authorized.
    expect(network.requests).toHaveLength(1);
    expect(new URL(requestAt(network.requests, 0).url).pathname).toBe(contextPath);
    expect(ownerRequests()).toHaveLength(0);
  },
);

it("reads pending enrollment after an explicit read-admission failure without inventing customer admission", async () => {
  answers.push(
    () => Response.json({}, { status: 403 }),
    unavailableRead,
    () => Response.json({ revision: 3, state: "VERIFICATION_REQUIRED" }),
  );
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ revision: 3, state: "VERIFICATION_REQUIRED" });
  expect(ownerPaths()).toEqual([
    "/api/portal-auth/customer-account",
    "/api/portal-auth/enrollment/current",
    "/api/portal-auth/enrollment/current",
  ]);
});

it("stops after three explicit account read-admission failures and keeps access closed", async () => {
  answers.push(...Array.from({ length: 3 }, () => unavailableRead));
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(response.status).toBe(503);
  expect(await response.json()).not.toHaveProperty("state");
  expect(ownerRequests()).toHaveLength(3);
  expect(ownerPaths().every((path) => path === "/api/portal-auth/customer-account")).toBe(true);
});

it("sends only the native current-subject resume with no Attempt, Party or email authority", async () => {
  answers.push(
    () => Response.json({}, { status: 403 }),
    () => Response.json({ revision: 8, state: "IN_PROGRESS" }),
  );
  const response = await call(
    POST,
    new Request(url, {
      body: "{}",
      headers: { "content-type": "application/json", cookie, origin },
      method: "POST",
    }),
  );
  expect(response.status).toBe(200);
  const request = requestAt(ownerRequests(), 1);
  expect(new URL(request.url).pathname).toBe(
    `${ownerBase}/api/portal-auth/enrollment/current/resume`,
  );
  expect(request.method).toBe("POST");
  expect(await request.text()).toBe("{}");
  expect(request.headers.has("idempotency-key")).toBe(false);
});

it.each([
  { body: "{}", requestOrigin: origin, target: `${url}?attemptId=foreign` },
  { body: '{"partyId":"foreign"}', requestOrigin: origin, target: url },
  { body: '{"email":"other@example.test"}', requestOrigin: origin, target: url },
  { body: "{}", requestOrigin: "https://other.example", target: url },
])(
  "refuses browser identifiers and cross-origin resumes before any owner request ($target, $body, $requestOrigin)",
  async ({
    body,
    requestOrigin,
    target,
  }: {
    body: string;
    requestOrigin: string;
    target: string;
  }) => {
    const response = await call(
      POST,
      new Request(target, {
        body,
        headers: { "content-type": "application/json", origin: requestOrigin },
        method: "POST",
      }),
    );
    expect([400, 403]).toContain(response.status);
    expect(network.requests).toHaveLength(0);
  },
);

it.each([401, 404, 429, 503])(
  "preserves an actual owner refusal (%s), never inventing enrollment progress",
  async (status: number) => {
    answers.push(
      () => Response.json({}, { status: 403 }),
      () => Response.json({}, { status }),
    );
    const response = await call(GET, new Request(url));
    expect(response.status).toBe(status);
    expect(await response.json()).not.toHaveProperty("state");
    expect(ownerRequests()).toHaveLength(2);
  },
);

it.each([POST, PUT])(
  "never replays an unavailable enrollment write",
  async (handler: typeof POST) => {
    answers.push(
      () => Response.json({}, { status: 403 }),
      () => Response.json({}, { status: 503 }),
    );
    const response = await call(
      handler,
      new Request(url, {
        body: "{}",
        headers: { "content-type": "application/json", cookie, origin },
        method: handler === POST ? "POST" : "PUT",
      }),
    );
    expect(response.status).toBe(503);
    expect(ownerRequests()).toHaveLength(2);
    expect(requestAt(ownerRequests(), 1).method).toBe("POST");
  },
);

it("starts a native existing-account enrollment with only an empty verified-session request", async () => {
  answers.push(
    () => Response.json({}, { status: 403 }),
    () =>
      Response.json({ portalEnrollmentAttemptId: "private", revision: 2, state: "IN_PROGRESS" }),
  );
  const response = await call(
    PUT,
    new Request(url, {
      body: "{}",
      headers: { "content-type": "application/json", cookie, origin },
      method: "PUT",
    }),
  );
  expect(await response.json()).toEqual({ revision: 2, state: "IN_PROGRESS" });
  const request = requestAt(ownerRequests(), 1);
  expect(new URL(request.url).pathname).toBe(
    `${ownerBase}/api/portal-auth/enrollment/current/restart`,
  );
  expect(request.method).toBe("POST");
  expect(await request.text()).toBe("{}");
  expect(request.headers.has("idempotency-key")).toBe(false);
});

it.each(['{"attemptId":"old"}', '{"partyId":"foreign"}', '{"email":"foreign@example.test"}'])(
  "refuses foreign or caller-selected restart authority before contacting the owner (%s)",
  async (body: string) => {
    const response = await call(
      PUT,
      new Request(url, {
        body,
        headers: { "content-type": "application/json", cookie, origin },
        method: "PUT",
      }),
    );
    expect(response.status).toBe(400);
    expect(network.requests).toHaveLength(0);
  },
);
