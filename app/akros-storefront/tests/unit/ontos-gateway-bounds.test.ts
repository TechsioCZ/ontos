// @vitest-environment node
import { NodeHttpServerRequest } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime } from "effect";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loopbackHttpLayer } from "../support/loopback-http";
import {
  createOperation,
  ERROR_BYTES,
  REQUEST_LIMIT,
  OWNER_WORK_LIMIT,
} from "@ontos/storefront-runtime";
import { callAction, ownerRequest, readRecords } from "@/ontos/gateway";

let network: Awaited<ReturnType<typeof serveGateway>>;
let respond: (path: string, response: ServerResponse) => void;
let credentials: number;
let writes: number;
const context = {
  apiBaseUrl: "/shell-super-app-api/module-api/owner",
  compositionRevision: "a".repeat(64),
  expiresAt: 99,
  token: "once",
};
const json = (response: ServerResponse, status: number, body: string) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body);
};
// Managed ownership preserves real partial bodies and client socket cancellation.
const serveGateway = async () => {
  const sockets = new Set<Socket>();
  const handler = Effect.gen(function* gatewayRequest() {
    const request = yield* HttpServerRequest.HttpServerRequest;
    yield* request.text;
    const response = NodeHttpServerRequest.toServerResponse(request);
    if ("stream" in response) {
      throw new Error("Gateway fixture requires the loopback HTTP/1 transport");
    }
    sockets.add(NodeHttpServerRequest.toIncomingMessage(request).socket);
    const closed = once(response, "close");
    respond(request.url, response);
    yield* Effect.promise(() => closed);
    return HttpServerResponse.empty();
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
  credentials = 0;
  writes = 0;
  respond = (path, response) => {
    if (path.endsWith("gateway-context")) {
      credentials += 1;
      json(response, 200, JSON.stringify(context));
    } else if (path.endsWith("gateway-read")) {
      credentials += 1;
      response.setHeader("x-ontos-gateway-context", JSON.stringify(context));
      json(response, 200, JSON.stringify({ ok: true }));
    } else {
      writes += 1;
      json(
        response,
        503,
        JSON.stringify({
          retryable: true,
          type: "https://ontos.dev/problems/gateway-unavailable",
        }),
      );
    }
  };
  network = await serveGateway();
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "test-key");
});
afterEach(async () => {
  try {
    await network.close();
  } finally {
    vi.unstubAllEnvs();
  }
});

it("saturation admits no extra credential work, then recovers permits after body abort", async () => {
  const started = Promise.withResolvers<null>();
  respond = (_, response) => {
    credentials += 1;
    response.writeHead(200, {
      "content-type": "application/json",
      "x-ontos-gateway-context": JSON.stringify(context),
    });
    response.write('{"ok":');
    if (credentials === REQUEST_LIMIT) {
      started.resolve(null);
    }
  };
  const controllers = Array.from({ length: REQUEST_LIMIT }, () => new AbortController());
  const pending = controllers.map(async (caller) => {
    await expect(
      readRecords("merchandise", "records", {}, { signal: caller.signal }),
    ).rejects.toMatchObject({ kind: "cancelled" });
  });
  await started.promise;
  const before = credentials;
  await expect(readRecords("merchandise", "records", {})).rejects.toMatchObject({
    kind: "overloaded",
  });
  expect(credentials - before).toBe(0);
  for (const caller of controllers) {
    caller.abort();
  }
  await Promise.all(pending);
  respond = (_, response) => {
    response.setHeader("x-ontos-gateway-context", JSON.stringify(context));
    json(response, 200, JSON.stringify({ recovered: true }));
  };
  await expect(readRecords("merchandise", "records", {})).resolves.toEqual({ recovered: true });
});

it("keeps the total deadline after headers and counts streamed error bodies", async () => {
  respond = (_, response) => {
    response.writeHead(200);
    response.write("{");
  };
  const operation = await network.runtime.runPromise(createOperation({ timeoutMs: 150 }));
  try {
    await expect(readRecords("merchandise", "records", {}, { operation })).rejects.toMatchObject({
      kind: "deadline",
    });
  } finally {
    operation.dispose();
  }
  respond = (_, response) => {
    response.writeHead(503);
    response.write("x".repeat(ERROR_BYTES));
    response.end("ž");
  };
  await expect(readRecords("merchandise", "records", {})).rejects.toMatchObject({
    kind: "body_oversize",
  });
});

it("never replays a mutation or one-time verification GET", async () => {
  await expect(
    callAction("merchandise", "place-storefront-order", {}, "stable-key"),
  ).rejects.toMatchObject({ status: 503 });
  expect(credentials).toBe(1);
  expect(writes).toBe(1);
  const response = await ownerRequest(
    "commerce-customer-context",
    "/api/portal-auth/verify-email?token=once",
    { method: "GET" },
  );
  expect(response.status).toBe(503);
  expect(credentials).toBe(2);
  expect(writes).toBe(2);
});

it.each([400, 401])("does not replay arbitrary %s responses", async (status: number) => {
  let attempts = 0;
  respond = (_, response) => {
    attempts += 1;
    json(response, status, JSON.stringify({ code: "terminal" }));
  };
  await expect(readRecords("merchandise", "records", {})).rejects.toMatchObject({ status });
  expect(attempts).toBe(1);
});

it("propagates search cancellation through catalog market admission, rather than starting a new owner lifetime", async () => {
  const { POST } = await import("@/app/api/ontos/search/route");
  const { nextRequest } = await import("../support/next-request");
  const started = Promise.withResolvers<null>();
  respond = (_, response) => {
    credentials += 1;
    response.writeHead(200, {
      "content-type": "application/json",
      "x-ontos-gateway-context": JSON.stringify(context),
    });
    response.write("{");
    started.resolve(null);
  };
  const caller = new AbortController();
  const next = nextRequest("http://shop.test/api/ontos/search", {
    headers: { "x-akros-market-locale": "cs" },
  });
  try {
    const pending = next.run(() =>
      POST(
        new Request("http://shop.test/api/ontos/search", {
          body: JSON.stringify({ q: "matice" }),
          headers: { "content-type": "application/json", "x-akros-market-locale": "cs" },
          method: "POST",
          signal: caller.signal,
        }),
      ),
    );
    await started.promise;
    caller.abort();
    const response = await pending;
    expect(response.status).toBe(499);
    expect(await response.json()).toMatchObject({ code: "cancelled" });
    expect(writes).toBe(0);
  } finally {
    await next.close();
  }
});

it("charges one request for concurrent derived reads and queues excess fanout without overload", async () => {
  const request = await network.runtime.runPromise(createOperation());
  let active = 0;
  let peak = 0;
  const full = Promise.withResolvers<null>();
  const releaseBodies = Promise.withResolvers<null>();
  respond = (_, response) => {
    credentials += 1;
    active += 1;
    peak = Math.max(peak, active);
    response.writeHead(200, {
      "content-type": "application/json",
      "x-ontos-gateway-context": JSON.stringify(context),
    });
    response.write('{"ok":');
    if (active === OWNER_WORK_LIMIT) {
      full.resolve(null);
    }
    void releaseBodies.promise.then(() => {
      active -= 1;
      return response.end("true}");
    });
  };
  const reads = Array.from({ length: REQUEST_LIMIT + 1 }, () =>
    readRecords(
      "merchandise",
      "records",
      {},
      { operation: request, signal: new AbortController().signal },
    ),
  );
  try {
    await full.promise;
    expect(credentials).toBe(OWNER_WORK_LIMIT);
    releaseBodies.resolve(null);
    expect(await Promise.all(reads)).toEqual(
      Array.from({ length: REQUEST_LIMIT + 1 }, () => ({ ok: true })),
    );
    expect(peak).toBe(OWNER_WORK_LIMIT);
  } finally {
    releaseBodies.resolve(null);
    request.dispose();
    await Promise.allSettled(reads);
  }
});
