import { NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, Logger, ManagedRuntime, Schema } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { once } from "node:events";
import type { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import { loopbackHttpLayer } from "../support/loopback-http";
import { createOperation, OperationError } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import {
  portalRoute,
  storefrontAccessToken,
  storefrontAction,
  storefrontRead,
} from "@/ontos/gateway";
import { OWNER_DOUBLE_PATH, TOKEN_PATH, ownerAnswer, tokenAnswer } from "../support/owner-relay";

const secret = "private-token-apiKey-body-url";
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
    if (path.endsWith(TOKEN_PATH)) {
      return HttpServerResponse.fromWeb(tokenAnswer(secret));
    }
    return HttpServerResponse.fromWeb(
      responseStatus === 200
        ? ownerAnswer({ ok: true })
        : Response.json({ ok: true }, { status: responseStatus }),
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
  failAt = "never";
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
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_CLIENT_ID", "diagnostics-client");
  rstest.stubEnv("ONTOS_STOREFRONT_CLIENT_SECRET", secret);
  // The access token is held before each case: the cases are about the owner requests.
  await storefrontAccessToken();
  paths.length = 0;
});

afterEach(async () => {
  try {
    operation.dispose();
    await network.close();
  } finally {
    rstest.restoreAllMocks();
    rstest.unstubAllEnvs();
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

it.each(["read", "action", "owner-request"])(
  "records native socket failure of a relayed %s without replay or changing the API error",
  async (kind: string) => {
    failAt =
      (
        {
          action: "/storefront/v1/currency-aware/orders",
          "owner-request": "/storefront/v1/email-verifications",
          read: "/storefront/v1/currency-aware/merchandise/records",
        } as const
      )[kind] ?? OWNER_DOUBLE_PATH;
    const dispatch = () => {
      switch (kind) {
        case "read": {
          return storefrontRead("/currency-aware/merchandise/records", { secret }, { operation });
        }
        case "owner-request": {
          return portalRoute(
            {
              body: { token: "once" },
              cookie: null,
              idempotencyKey: "verification-once",
              method: "POST",
              origin: "https://akros.test",
              path: "/email-verifications",
            },
            { operation },
          );
        }
        default: {
          return storefrontAction("/currency-aware/orders", { secret }, secret, { operation });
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
    expect(paths).toHaveLength(1);
    expectDiagnostic("owner-request", "UND_ERR_SOCKET");
  },
);

it("records a native connection refusal, not an upstream HTTP 503", async () => {
  await network.close();
  await expect(
    storefrontRead("/currency-aware/merchandise/records", {}, { operation }),
  ).rejects.toMatchObject({
    code: "backend_unreachable",
    status: 503,
  });
  expectDiagnostic("owner-request", "ECONNREFUSED");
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
  const fetch = rstest
    .spyOn(await import("@/ontos/shell-fetch"), "shellFetch")
    .mockRejectedValue(
      new TypeError(secret, { cause: Object.assign(new Error(secret), { code }) }),
    );
  await expect(
    storefrontRead("/currency-aware/merchandise/records", { secret }, { operation }),
  ).rejects.toMatchObject({
    code: "backend_unreachable",
    status: 503,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expectDiagnostic("owner-request", code === secret ? "unavailable" : code);
});

it("does not let malformed error properties replace the original API error", async () => {
  const error = Object.defineProperty(new Error(secret), "cause", {
    get() {
      throw new Error(secret);
    },
  });
  const fetch = rstest
    .spyOn(await import("@/ontos/shell-fetch"), "shellFetch")
    .mockRejectedValue(error);
  await expect(
    storefrontRead("/currency-aware/merchandise/records", {}, { operation }),
  ).rejects.toMatchObject({
    code: "backend_unreachable",
    status: 503,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expectDiagnostic("owner-request", "unavailable");
});

it.each(["cancelled", "deadline"] satisfies Parameters<Operation["abort"]>[0][])(
  "keeps %s precedence and never replays an in-flight native fetch",
  async (kind: Parameters<Operation["abort"]>[0]) => {
    failAt = "/storefront/v1/currency-aware/merchandise/records";
    hold = true;
    const pending = storefrontRead(
      "/currency-aware/merchandise/records",
      { secret },
      { operation },
    );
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
    storefrontRead("/currency-aware/merchandise/records", {}, { operation, signal: caller.signal }),
  ).rejects.toBeInstanceOf(OperationError);
  expect(paths).toHaveLength(0);
  expect(entries).toHaveLength(0);
});

it("does not diagnose HTTP responses as native fetch failures", async () => {
  failAt = "never";
  responseStatus = 503;
  await expect(
    storefrontRead("/currency-aware/merchandise/records", {}, { operation }),
  ).rejects.toMatchObject({
    code: expect.toSatisfy(Schema.is(Schema.Undefined)),
    status: 503,
  });
  expect(paths).toHaveLength(1);
  expect(entries).toHaveLength(0);
});
