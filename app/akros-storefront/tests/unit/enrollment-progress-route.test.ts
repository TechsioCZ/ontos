// @vitest-environment node
import { NodeHttpServer, NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST, PUT } from "@/app/api/ontos/enrollment/route";
import { serveHttp } from "../support/http";
import {
  RELAY_PATH,
  ownerAnswer,
  TEST_ACCESS_TOKEN,
  TOKEN_PATH,
  relayedAnswer,
  relayedCalls,
  stubStorefrontClient,
  tokenAnswer,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const origin = "http://localhost:3070";
const url = `${origin}/api/ontos/enrollment`;
const cookie = "staff.session=private; commerce-portal.session_token=customer";
const unavailableRead = () =>
  Response.json(
    { retryable: true, type: "https://ontos.dev/problems/gateway-unavailable" },
    { status: 503 },
  );
let network: Awaited<ReturnType<typeof serveHttp>>;
let answers: (() => Response)[];
let contextProblem: { code: string; status: number } | null;
let brokenShell: Awaited<ReturnType<typeof serveBrokenShell>> | null;

beforeEach(async () => {
  answers = [];
  contextProblem = null;
  network = await serveHttp(async (request) => {
    const path = new URL(request.url).pathname;
    if (path === TOKEN_PATH) {
      return tokenAnswer();
    }
    // The edge's own refusal of the relay: no owner is asked.
    if (contextProblem) {
      return Response.json({ code: contextProblem.code }, { status: contextProblem.status });
    }
    const answer = answers.shift();
    if (!answer) {
      throw new Error(`Unexpected owner request: ${request.method} ${path}`);
    }
    return await relayedAnswer(answer());
  });
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  stubStorefrontClient();
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
});

const expectOwnerRequests = async (requests: readonly Request[]) => {
  for (const owner of await relayedCalls(requests)) {
    expect(owner.owner).toBe("commerce-customer-context");
    expect(owner.path.startsWith("/api/portal-auth/")).toBe(true);
    expect(owner.authorization).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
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
  await expectOwnerRequests(network.requests);
});

const requestAt = <Entry>(requests: readonly Entry[], index: number) => {
  const request = requests[index];
  if (request === undefined) {
    throw new Error(`Missing request ${index}`);
  }
  return request;
};

const ownerRequests = async () => await relayedCalls(network.requests);
const ownerPaths = async () => {
  const owners = await ownerRequests();
  return owners.map((owner) => owner.path);
};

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
    if (path === RELAY_PATH && remainingFailures > 0) {
      remainingFailures -= 1;
      NodeHttpServerRequest.toIncomingMessage(incoming).socket.destroy();
      return HttpServerResponse.empty();
    }
    return HttpServerResponse.fromWeb(
      path === TOKEN_PATH ? tokenAnswer() : ownerAnswer({ state: "authenticated" }),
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
  const request = requestAt(await ownerRequests(), 1);
  expect(request.path).toBe("/api/portal-auth/enrollment/current");
  expect(request.method).toBe("GET");
  expect(request.cookie).toBe("commerce-portal.session_token=customer");
  expect(request.query).toBeUndefined();
  expect(response.headers.get("cache-control")).toBe("no-store");
});

it("confirms real customer admission before navigation, including mid-session binding", async () => {
  answers.push(() => Response.json({ state: "authenticated" }));
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(await response.json()).toEqual({ state: "ADMITTED" });
  expect(await ownerRequests()).toHaveLength(1);
});

it("admits a verified customer after an explicit account read-admission failure", async () => {
  answers.push(unavailableRead, () => Response.json({ state: "authenticated" }));
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ state: "ADMITTED" });
  expect(await ownerPaths()).toEqual([
    "/api/portal-auth/customer-account",
    "/api/portal-auth/customer-account",
  ]);
  for (const request of await ownerRequests()) {
    expect(request.method).toBe("GET");
    expect(request.cookie).toBe("commerce-portal.session_token=customer");
  }
});

it("recovers a safe account read after one reset connection", async () => {
  brokenShell = await serveBrokenShell(1);
  vi.stubEnv("ONTOS_SHELL_URL", brokenShell.origin);
  const response = await call(GET, new Request(url, { headers: { cookie } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ state: "ADMITTED" });
  expect(brokenShell.paths.filter((path) => path !== TOKEN_PATH)).toEqual([RELAY_PATH, RELAY_PATH]);
});

it.each([2, 3])(
  "stops a reset account read after one replay (%s consecutive resets)",
  async (failures: number) => {
    brokenShell = await serveBrokenShell(failures);
    vi.stubEnv("ONTOS_SHELL_URL", brokenShell.origin);
    const response = await call(GET, new Request(url, { headers: { cookie } }));
    expect(response.status).toBe(503);
    expect(await response.json()).not.toHaveProperty("state");
    expect(brokenShell.paths.filter((path) => path !== TOKEN_PATH)).toEqual([
      RELAY_PATH,
      RELAY_PATH,
    ]);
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
    // The edge's refusal is the one relay attempt; nothing is retried.
    expect(network.requests.filter((request) => request.url.endsWith(RELAY_PATH))).toHaveLength(1);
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
  expect(await ownerPaths()).toEqual([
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
  expect(await ownerRequests()).toHaveLength(3);
  const paths = await ownerPaths();
  expect(paths.every((path) => path === "/api/portal-auth/customer-account")).toBe(true);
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
  const request = requestAt(await ownerRequests(), 1);
  expect(request.path).toBe("/api/portal-auth/enrollment/current/resume");
  expect(request.method).toBe("POST");
  expect(request.query).toEqual({});
  expect(request.idempotencyKey).toBeUndefined();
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
    expect(await ownerRequests()).toHaveLength(2);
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
    expect(await ownerRequests()).toHaveLength(2);
    expect(requestAt(await ownerRequests(), 1).method).toBe("POST");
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
  const request = requestAt(await ownerRequests(), 1);
  expect(request.path).toBe("/api/portal-auth/enrollment/current/restart");
  expect(request.method).toBe("POST");
  expect(request.query).toEqual({});
  expect(request.idempotencyKey).toBeUndefined();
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
