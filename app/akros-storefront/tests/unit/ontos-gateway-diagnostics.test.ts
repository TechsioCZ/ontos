// @vitest-environment node
import { NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, Logger, ManagedRuntime, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { once } from "node:events";
import type { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loopbackHttpLayer } from "../support/loopback-http";
import { createOperation, OperationError } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { callAction, ownerRequest, readRecords } from "@/ontos/gateway";

const secret = "private-token-apiKey-body-url";
const context = {
  apiBaseUrl: "/shell-super-app-api/module-api/owner",
  compositionRevision: "a".repeat(64),
  expiresAt: 99,
  token: secret,
};
type Entry = ReturnType<typeof Logger.formatStructured.log>;
let entries: Entry[];
let operation: Operation;
let network: Awaited<ReturnType<typeof serveGateway>>;
let paths: string[];
let failAt: string;
let responseStatus: number;
let hold: boolean;
let started: ReturnType<typeof Promise.withResolvers<null>>;

const serveGateway = async () => {
  const sockets = new Set<Socket>();
  const handler = Effect.gen(function* gatewayRequest() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* request.text;
    const { socket } = NodeHttpServerRequest.toIncomingMessage(request);
    sockets.add(socket);
    const path = request.url;
    paths.push(path);
    if (path.endsWith(failAt)) {
      const closed = once(socket, "close");
      started.resolve(null);
      if (!hold) {
        socket.destroy();
      }
      yield* Effect.promise(() => closed);
      return HttpServerResponse.empty();
    }
    return HttpServerResponse.fromWeb(
      Response.json(path.endsWith("gateway-context") ? context : { ok: true }, {
        headers: { "x-ontos-gateway-context": JSON.stringify(context) },
        status: responseStatus,
      }),
    );
  });
  const runtime = ManagedRuntime.make(
    Layer.provideMerge(HttpServer.serve(handler), loopbackHttpLayer),
  );
  const origin = await runtime.runPromise(HttpServer.addressFormattedWith(Effect.succeed));
  return {
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await runtime.dispose();
    },
    origin,
    runtime,
  };
};

beforeEach(async () => {
  entries = [];
  paths = [];
  failAt = "";
  responseStatus = 200;
  hold = false;
  started = Promise.withResolvers<null>();
  network = await serveGateway();
  const base = await network.runtime.runPromise(createOperation());
  const logs = Logger.layer([
    Logger.make((options) => entries.push(Logger.formatStructured.log(options))),
  ]);
  operation = {
    ...base,
    run: (work) => base.run(work.pipe(Effect.provide(logs))),
  };
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", secret);
});

afterEach(async () => {
  try {
    operation.dispose();
    await network.close();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

const expectDiagnostic = (gatewayPhase: string, nativeCauseCode: string) => {
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    annotations: {
      abortKind: "unavailable",
      gatewayPhase,
      nativeCauseCode,
      signalAborted: false,
    },
    level: "WARN",
    message: "AKROS gateway fetch failed",
  });
  expect(entries[0]?.cause).toBeUndefined();
  expect(Object.keys(entries[0]?.annotations ?? {}).toSorted()).toEqual([
    "abortKind",
    "gatewayPhase",
    "nativeCauseCode",
    "signalAborted",
  ]);
  expect(JSON.stringify(entries)).not.toContain(secret);
  expect(JSON.stringify(entries)).not.toContain("http://");
  expect(JSON.stringify(entries)).not.toContain("/shell-super-app-api");
};

it.each(["gateway-context", "gateway-read", "action", "owner-request"])(
  "records native socket failure for %s without replay or changing the API error",
  async (phase: string) => {
    switch (phase) {
      case "action": {
        failAt = "/merchandise/actions/order";
        break;
      }
      case "owner-request": {
        failAt = "/api/portal-auth/verify-email";
        break;
      }
      default: {
        failAt = phase;
      }
    }
    const dispatch = () => {
      switch (phase) {
        case "gateway-read": {
          return readRecords("merchandise", "records", { secret }, { operation });
        }
        case "owner-request": {
          return ownerRequest(
            "commerce-customer-context",
            "/api/portal-auth/verify-email",
            { method: "GET" },
            { operation },
          );
        }
        default: {
          return callAction("merchandise", "order", { secret }, secret, { operation });
        }
      }
    };
    const pending = dispatch();
    await expect(pending).rejects.toMatchObject({
      body: expect.toSatisfy(Schema.is(Schema.Undefined)),
      code: "backend_unreachable",
      detail: expect.toSatisfy(Schema.is(Schema.Undefined)),
      message: "OntOS is unreachable",
      name: "OntosError",
      status: 503,
    });
    expect(paths).toHaveLength(phase === "gateway-read" || phase === "gateway-context" ? 1 : 2);
    expectDiagnostic(
      phase === "gateway-read" || phase === "gateway-context" ? phase : "owner-request",
      "UND_ERR_SOCKET",
    );
  },
);

it("records a native connection refusal, not an upstream HTTP 503", async () => {
  await network.close();
  await expect(readRecords("merchandise", "records", {}, { operation })).rejects.toMatchObject({
    code: "backend_unreachable",
    status: 503,
  });
  expectDiagnostic("gateway-read", "ECONNREFUSED");
});

it.each([
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "ABORT_ERR",
  secret,
])("allowlists a rejected fetch's native cause code: %s", async (code: string) => {
  const fetch = vi
    .spyOn(await import("@/ontos/shell-fetch"), "shellFetch")
    .mockRejectedValue(
      new TypeError(secret, { cause: Object.assign(new Error(secret), { code }) }),
    );
  await expect(
    readRecords("merchandise", "records", { secret }, { operation }),
  ).rejects.toMatchObject({
    code: "backend_unreachable",
    status: 503,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expectDiagnostic("gateway-read", code === secret ? "unavailable" : code);
});

it("does not let malformed error properties replace the original API error", async () => {
  const error = Object.defineProperty(new Error(secret), "cause", {
    get() {
      throw new Error(secret);
    },
  });
  const fetch = vi
    .spyOn(await import("@/ontos/shell-fetch"), "shellFetch")
    .mockRejectedValue(error);
  await expect(readRecords("merchandise", "records", {}, { operation })).rejects.toMatchObject({
    code: "backend_unreachable",
    status: 503,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expectDiagnostic("gateway-read", "unavailable");
});

it.each(["cancelled", "deadline"] satisfies Parameters<Operation["abort"]>[0][])(
  "keeps %s precedence and never replays an in-flight native fetch",
  async (kind: Parameters<Operation["abort"]>[0]) => {
    failAt = "gateway-read";
    hold = true;
    const pending = readRecords("merchandise", "records", { secret }, { operation });
    const abortStarted = async () => {
      await started.promise;
      operation.abort(kind);
    };
    await Promise.all([
      expect(pending).rejects.toBeInstanceOf(OperationError),
      expect(pending).rejects.toMatchObject({ kind }),
      abortStarted(),
    ]);
    expect(paths).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(secret);
  },
);

it("keeps an already-cancelled caller's arbitrary abort reason private and dispatches nothing", async () => {
  const caller = new AbortController();
  caller.abort(new Error(secret, { cause: { code: secret } }));
  await expect(
    readRecords("merchandise", "records", {}, { operation, signal: caller.signal }),
  ).rejects.toBeInstanceOf(OperationError);
  expect(paths).toHaveLength(0);
  expect(entries).toHaveLength(0);
});

it("does not diagnose HTTP responses as native fetch failures", async () => {
  failAt = "never";
  responseStatus = 503;
  await expect(readRecords("merchandise", "records", {}, { operation })).rejects.toMatchObject({
    code: expect.toSatisfy(Schema.is(Schema.Undefined)),
    status: 503,
  });
  expect(paths).toHaveLength(1);
  expect(entries).toHaveLength(0);
});
