import { it as clockTest } from "effect-rstest";
import { Effect, Fiber, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { spawn } from "node:child_process";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, rstest } from "@rstest/core";
import {
  createOperation,
  OntosError,
  portalRoute,
  retryRead,
  storefrontAction,
  storefrontRead,
} from "@/ontos/gateway";
import type { OperationOptions } from "@/ontos/gateway";
import { storefrontRuntime } from "@/ontos/runtime";
import { serveHttp } from "../support/http";
import {
  ownerAnswer,
  OWNER_DOUBLE_PATH,
  STOREFRONT_API_PATH,
  relayedRequest,
  stubStorefrontClient,
  TEST_ACCESS_TOKEN,
  TOKEN_PATH,
  tokenAnswer,
} from "../support/owner-relay";
import { nextRequest } from "../support/next-request";

const storefront = fileURLToPath(new NodeURL("../../", import.meta.url));
const deferred = () => Promise.withResolvers<null>();
const RenderMessage = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("checkpoint"), value: Schema.Json }),
  Schema.Struct({
    kind: Schema.Literal("result"),
    renderKeys: Schema.Array(Schema.String),
    value: Schema.optionalKey(Schema.Json),
  }),
  Schema.Struct({ kind: Schema.Literal("error"), message: Schema.String }),
]);
interface RenderResult {
  readonly renderKeys: readonly string[];
  readonly value: Schema.Json | undefined;
}
interface OptionalValue {
  readonly value?: string;
}
// Node's react-server condition selects the real server cache. Next's RSC renderer
// installs the dispatcher; request stores alone and ordinary SSR do not do that.
// Only application TypeScript is bundled. React, Effect and Next remain native dependencies.
const render = async (
  operation: string,
  checkpoint: (value: Schema.Json) => void | Promise<void> = () => {},
  renderCount = 1,
): Promise<RenderResult> => {
  const bundle = await build({
    bundle: true,
    external: ["react", "react-dom", "next/*", "effect", "effect/*"],
    format: "cjs",
    platform: "node",
    stdin: {
      contents: `
        import 'next/dist/server/node-environment-baseline';
        import * as gateway from './src/ontos/gateway';
        import { renderOperation } from './src/ontos/render-operation';
        import * as React from 'react';
        import { randomUUID } from 'node:crypto';
        import { renderToReadableStream } from 'next/dist/compiled/react-server-dom-webpack/server.node';
        import { nextRequest } from './tests/support/next-request';
        const read = (query = {}) => gateway.storefrontRead('/currency-aware/merchandise/records', query);
        const cached = React.cache(randomUUID);
        const checkpoint = (value) => new Promise(resolve => {
          process.once('message', resolve);
          process.send({kind: 'checkpoint', value});
        });
        async function renderOne() {
          const request = nextRequest();
          return request.run(async () => {
            let result;
            let operation;
            async function Probe() {
              operation = renderOperation();
              if (operation !== renderOperation()) throw new Error("Render lifetime was acquired twice");
              const renderKey = cached();
              if (renderKey !== cached()) throw new Error('Missing real RSC cache dispatcher');
              result = { value: await (async () => { ${operation} })(), renderKey };
              return 'gateway render complete';
            }
            try {
              const stream = await renderToReadableStream(React.createElement(Probe), {}, {
                onError(error) { throw error; }
              });
              const payload = await new Response(stream).text();
              if (!payload.includes('gateway render complete')) throw new Error(payload);
              return result;
            } finally {
              await request.close();
              if (operation && !operation.signal.aborted) throw new Error("Next after left the acquired scope open");
            }
          });
        }
        Promise.all(Array.from({length: ${renderCount}}, renderOne)).then(results => {
          process.send({kind: 'result',
            value: ${renderCount} === 1 ? results[0].value : results.map(result => result.value),
            renderKeys: results.map(result => result.renderKey)
          });
        }).catch(error => {
          process.send({kind: 'error', message: String(error?.stack ?? error)});
        }).finally(() => process.disconnect());
      `,
      resolveDir: storefront,
    },
    write: false,
    // Same Next-owned empty marker as the existing Rstest configuration.
    alias: {
      "next/navigation": "next/dist/client/components/navigation.react-server.js",
      "server-only": fileURLToPath(
        new NodeURL("../../node_modules/next/dist/compiled/server-only/empty.js", import.meta.url),
      ),
    },
  });
  const [output] = bundle.outputFiles;
  if (output === undefined) {
    throw new Error("Missing RSC entry bundle");
  }
  const child = spawn(process.execPath, ["--conditions=react-server", "--input-type=commonjs"], {
    cwd: storefront,
    env: process.env,
    signal: AbortSignal.timeout(10_000),
    stdio: ["pipe", "ignore", "pipe", "ipc"],
  });
  const { stderr: errors, stdin } = child;
  if (!errors || !stdin) {
    throw new Error("RSC process pipes were not created");
  }
  let stderr = "";
  errors.on("data", (chunk) => {
    stderr += String(chunk);
  });
  try {
    const result = Promise.withResolvers<RenderResult>();
    child.on("error", result.reject);
    child.on("exit", (code) => {
      result.reject(new Error(`RSC exited (${code}): ${stderr}`));
    });
    const handleMessage = async (message: typeof RenderMessage.Type) => {
      try {
        switch (message.kind) {
          case "checkpoint": {
            await checkpoint(message.value);
            child.send({ kind: "continue" });
            break;
          }
          case "result": {
            result.resolve({ renderKeys: message.renderKeys, value: message.value });
            break;
          }
          case "error": {
            result.reject(new Error(message.message));
            break;
          }
          default: {
            const unexpected: never = message;
            result.reject(new Error("Unexpected render message", { cause: unexpected }));
          }
        }
      } catch (error) {
        result.reject(new Error("Render checkpoint failed", { cause: error }));
      }
    };
    child.on("message", (input) => {
      const message = Schema.decodeUnknownOption(RenderMessage)(input);
      if (Option.isSome(message)) {
        void handleMessage(message.value);
      }
    });
    stdin.on("error", result.reject);
    stdin.end(output.text);
    return await result.promise;
  } finally {
    child.kill();
  }
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let context: ReturnType<typeof nextRequest>;
let relayed = 0;
let responses: Response[];
let actionFailure: Response | null;
let always: (() => Response | Promise<Response>) | null;
let blockedTree: ReturnType<typeof deferred> | null;
let pendingRenders: ReturnType<typeof deferred> | null;

/** A scripted owner answer (relay form) is the governed route's answer: its body with the owner's status. */
const routeAnswer = (response: Response) => {
  const status = response.headers.get("ontos-owner-status");
  return status === null
    ? response
    : new Response(response.body, {
        headers: { "content-type": "application/json" },
        status: Number(status),
      });
};

/** The owner request behind a relay request or a governed route: its body and, for the records read, its name. */
const ownerOf = async (request: Request) => {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith(STOREFRONT_API_PATH)) {
    return await relayedRequest(request);
  }
  const text = await request.text();
  return {
    body:
      text === "" ? undefined : Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(text),
    readName: pathname.endsWith("/currency-aware/merchandise/records") ? "records" : undefined,
  };
};

/** The edge as the storefront meets it: a relay request (portal) or a governed route, answered as scripted. */
const edge = async (request: Request): Promise<Response> => {
  if (always !== null) {
    return await always();
  }
  const queued = responses.shift();
  if (queued !== undefined) {
    return queued;
  }
  const owner = await ownerOf(request);
  relayed += 1;
  if (owner.readName !== undefined) {
    if (relayed === 2) {
      pendingRenders?.resolve(null);
    }
    await pendingRenders?.promise;
    if (Schema.is(Schema.Struct({ tree: Schema.Literal(true) }))(owner.body)) {
      await blockedTree?.promise;
    }
    return ownerAnswer({ n: relayed, query: owner.body ?? null });
  }
  if (actionFailure !== null) {
    return actionFailure;
  }
  return ownerAnswer({ n: relayed, query: owner.body ?? null });
};

const openEdge = async () => {
  relayed = 0;
  responses = [];
  actionFailure = null;
  always = null;
  blockedTree = null;
  pendingRenders = null;
  network = await serveHttp(async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    return pathname.startsWith(STOREFRONT_API_PATH)
      ? routeAnswer(await edge(request))
      : await edge(request);
  });
  stubStorefrontClient();
  rstest.stubEnv("ONTOS_SHELL_URL", network.origin);
  rstest.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
  context = nextRequest();
};
const closeEdge = async () => {
  blockedTree?.resolve(null);
  pendingRenders?.resolve(null);
  await context.close();
  await network.close();
  rstest.unstubAllEnvs();
};
const read = (query: Schema.JsonObject = {}, options: OperationOptions = {}) =>
  context.run(() => storefrontRead("/currency-aware/merchandise/records", query, options));
const action = async (payload: Schema.JsonObject, idempotencyKey: string) =>
  await context.run(() => storefrontAction("/currency-aware/orders", payload, idempotencyKey));
/** The requests that reached the edge relay; the token request is the Shell's, not an owner's. */
const relays = () =>
  network.requests.filter(({ url }) => {
    const { pathname } = new URL(url);
    return pathname === OWNER_DOUBLE_PATH || pathname.startsWith(STOREFRONT_API_PATH);
  });
const relayAt = (index: number) => {
  const request = relays()[index];
  if (request === undefined) {
    throw new Error(`Missing relayed request ${index}`);
  }
  return request;
};
const portal = {
  body: null,
  cookie: null,
  idempotencyKey: null,
  method: "GET",
  origin: "https://akros.test",
  path: "/portal-account",
} as const;

const refusal = async (pending: Promise<Schema.Json>): Promise<OntosError> => {
  try {
    await pending;
  } catch (error) {
    if (OntosError.is(error)) {
      return error;
    }
    throw new Error("Expected a gateway refusal", { cause: error });
  }
  throw new Error("Expected the gateway to refuse the request");
};

const retryableProblem = {
  retryable: true,
  type: "https://ontos.dev/problems/gateway-unavailable",
};

clockTest.effect(
  "ends a 50ms total operation during 400ms backoff without starting another request",
  () =>
    Effect.gen(function* readBackoff() {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const operation = yield* createOperation({ timeoutMs: 50 });
      let attempts = 0;
      const attempt = Effect.suspend(() => {
        attempts += 1;
        return Effect.fail(
          new OntosError("Unavailable", 503, undefined, undefined, retryableProblem),
        );
      });
      try {
        const result = yield* Effect.forkChild(Effect.flip(retryRead(operation, attempt)));
        yield* TestClock.adjust("49 millis");
        expect(clock.stateUnsafe().sleeps.map(([at]) => at)).toEqual([50, 400]);
        expect(result.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(result.pollUnsafe()).toBeDefined();
        expect(yield* Fiber.join(result)).toMatchObject({ kind: "deadline" });
        expect(clock.stateUnsafe().sleeps).toHaveLength(0);
        expect(attempts).toBe(1);
      } finally {
        operation.dispose();
      }
    }),
);

describe("OntOS owner requests through the Storefront API edge", () => {
  beforeEach(openEdge);
  afterEach(closeEdge);

  it("keeps JSON.stringify omission and array-null behavior in the relayed body", async () => {
    const optional: OptionalValue = {};
    await context.run(() =>
      storefrontRead("/currency-aware/merchandise/records", {
        items: [optional.value, { omitted: optional.value }],
        nested: { omitted: optional.value, retained: "yes" },
        optional: optional.value,
      }),
    );
    await network.idle();
    expect(await relayAt(0).json()).toEqual({ items: [null, {}], nested: { retained: "yes" } });
  });
  it.each([null, true, 0, "opaque", [], { extra: [1, null, true] }])(
    "returns the owner's JSON answer %j unchanged",
    async (body: Schema.Json) => {
      responses.push(ownerAnswer(body));
      expect(await read()).toEqual(body);
      actionFailure = ownerAnswer(body);
      expect(await action({}, "opaque-action")).toEqual(body);
    },
  );
  it("keeps a malformed successful owner answer as SyntaxError", async () => {
    responses.push(
      new Response("{", {
        headers: { "ontos-owner-set-cookies": "[]", "ontos-owner-status": "200" },
      }),
    );
    await expect(read()).rejects.toBeInstanceOf(SyntaxError);
  });
  it("keeps malformed edge refusals as terminal OntosError with their status", async () => {
    responses.push(new Response("{", { status: 503 }));
    const failure = await refusal(read());
    expect(failure).toMatchObject({ name: "OntosError", status: 503 });
    expect(failure.body).toBeUndefined();
    expect(failure.code).toBeUndefined();
    await network.idle();
    expect(relays()).toHaveLength(1);
  });
  it("relays one read with the storefront's access token and Channel", async () => {
    expect(await read({ slug: "fresh-product" })).toEqual({
      n: 1,
      query: { slug: "fresh-product" },
    });
    await network.idle();
    const request = relayAt(0);
    expect(request.url).toBe(
      `${network.origin}${STOREFRONT_API_PATH}/currency-aware/merchandise/records`,
    );
    expect(request.headers.get("authorization")).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
    expect(request.headers.get("ontos-channel")).toBe("B2C");
    expect(request.headers.get("x-api-key")).toBeNull();
    expect(request.headers.get("origin")).toBeNull();
  });
  it("takes the access token once and keeps it for later requests", async () => {
    await read({ product: "one" });
    await read({ product: "two" });
    await action({}, "one");
    await network.idle();
    expect(relays()).toHaveLength(3);
    expect(
      network.requests.filter((request) => request.url.endsWith(TOKEN_PATH)).length,
    ).toBeLessThanOrEqual(1);
  });
  it("takes a fresh token once when the edge refuses the held one", async () => {
    responses.push(Response.json({ code: "STOREFRONT_AUTHENTICATION_FAILED" }, { status: 401 }));
    expect(await read({ again: true })).toEqual({ n: 1, query: { again: true } });
    await network.idle();
    expect(relays()).toHaveLength(2);
  });
  it("starts cold owner reads in parallel without waiting for another read's dispatch", async () => {
    blockedTree = deferred();
    try {
      const result = await render(
        `
        const tree = read({ tree: true });
        const featured = await read({ featured: true });
        await checkpoint(featured);
        return await tree;
      `,
        (featured) => {
          try {
            expect(featured).toMatchObject({ query: { featured: true } });
          } finally {
            blockedTree?.resolve(null);
          }
        },
      );
      expect(result.value).toMatchObject({ query: { tree: true } });
    } finally {
      blockedTree.resolve(null);
    }
  });
  it("shares one acquired request admission across 33 parallel owner calls in a native render", async () => {
    const result = await render(
      `return await Promise.all(Array.from({ length: 33 }, (_, index) => read({ index })));`,
    );
    expect(result.value).toEqual(
      Array.from({ length: 33 }, (_, index) => ({ n: expect.any(Number), query: { index } })),
    );
    await network.idle();
    expect(relays()).toHaveLength(33);
  });
  it("asks once for the layout and account page, but asks again in each native render", async () => {
    let reads = 0;
    always = () => {
      reads += 1;
      const id = `customer-${reads}`;
      return Response.json({
        account: { email: "customer@example.test", id, name: id, partyId: id, tenantId: "tenant" },
        state: "authenticated",
      });
    };
    const renders = await render(
      `
      request.request.headers.set("cookie", "commerce-portal.session_token=fixture");
      const { requireCustomerAccount } = await import("./src/ontos/account");
      const { readSessionCompany } = await import("./src/ontos/session-company");
      const [company, account] = await Promise.all([readSessionCompany(), requireCustomerAccount()]);
      if (company !== null) throw new Error("Unexpected company");
      return account.id;
      `,
      () => {},
      2,
    );
    expect(reads).toBe(2);
    expect(renders.value).toEqual(expect.arrayContaining(["customer-1", "customer-2"]));
  });
  it("keeps renders apart", async () => {
    pendingRenders = deferred();
    const renders = await render("return await read();", () => {}, 2);
    await network.idle();
    expect(relays()).toHaveLength(2);
    expect(renders.renderKeys).toHaveLength(2);
    expect(renders.renderKeys[0]).not.toBe(renders.renderKeys[1]);
  });
  it("relays an Action once with its idempotency key", async () => {
    await action({ command: {} }, "one");
    await network.idle();
    const request = relayAt(0);
    expect(request.url).toBe(`${network.origin}${STOREFRONT_API_PATH}/currency-aware/orders`);
    expect(request.headers.get("idempotency-key")).toBe("one");
    expect(await request.json()).toEqual({ command: {} });
  });
  // Only the edge's refusal of the access token itself is tried again; an ended customer session is final.
  it.each([
    [400, "terminal"],
    [401, "CUSTOMER_SESSION_INVALID"],
    [401, "CUSTOMER_SESSION_REQUIRED"],
    [403, "forbidden"],
    [409, "assertion_rejected"],
  ] as const)(
    "preserves the owner's HTTP %s refusal and code without replaying the read",
    async (status, code) => {
      responses.push(ownerAnswer({ code, detail: "owner denied" }, { status }));
      expect(await refusal(read())).toMatchObject({ code, status });
      await network.idle();
      expect(relays()).toHaveLength(1);
    },
  );
  it("recovers within the allowed read-admission attempts during a deploy handoff", async () => {
    for (let index = 0; index < 2; index += 1) {
      responses.push(ownerAnswer(retryableProblem, { status: 503 }));
    }
    expect(await read({ slug: "during-deploy" })).toMatchObject({
      query: { slug: "during-deploy" },
    });
    await network.idle();
    expect(relays()).toHaveLength(3);
  });
  it.each<Schema.Json>([retryableProblem, { code: "read_handler_unavailable" }])(
    "stops after three explicitly recoverable read-admission refusals (%j)",
    async (body: Schema.Json) => {
      always = () => ownerAnswer(body, { status: 503 });
      await expect(read()).rejects.toMatchObject({ status: 503 });
      await network.idle();
      expect(relays()).toHaveLength(3);
    },
  );
  it.each([502, 503])(
    "does not infer retry authority from HTTP %s alone",
    async (status: number) => {
      always = () => ownerAnswer({}, { status });
      await expect(read()).rejects.toMatchObject({ status });
      await network.idle();
      expect(relays()).toHaveLength(1);
    },
  );
  clockTest.effect("does not replay a read when the caller's deadline expires at the edge", () =>
    Effect.gen(function* callerDeadline() {
      const clock = yield* TestClock.testClockWith(Effect.succeed);
      const operation = yield* createOperation({ timeoutMs: 50 });
      always = async () => {
        await storefrontRuntime.runPromise(clock.adjust("50 millis"));
        return ownerAnswer(retryableProblem, { status: 503 });
      };
      try {
        yield* Effect.promise(() =>
          expect(read({}, { operation })).rejects.toMatchObject({ kind: "deadline" }),
        );
      } finally {
        operation.dispose();
      }
      yield* Effect.promise(() => network.idle());
      expect(relays()).toHaveLength(1);
    }),
  );
  it("never retries an Action after a refusal", async () => {
    actionFailure = ownerAnswer({ code: "assertion_rejected" }, { status: 403 });
    await expect(action({}, "once")).rejects.toMatchObject({
      status: 403,
    });
    await network.idle();
    expect(relays()).toHaveLength(1);
  });
  it("sends a portal route with the shopper's cookie and origin and answers the realm's cookies as its own", async () => {
    responses.push(
      Response.json(
        { state: "anonymous" },
        {
          headers: {
            "ontos-portal-set-cookies": JSON.stringify(["commerce-portal.session=x; Path=/"]),
          },
        },
      ),
    );
    const response = await context.run(() =>
      portalRoute({ ...portal, cookie: "commerce-portal.session=old" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual(["commerce-portal.session=x; Path=/"]);
    expect(await response.json()).toEqual({ state: "anonymous" });
    await network.idle();
    const request = network.requests.find(
      (sent) =>
        new URL(sent.url).pathname === "/commerce-storefront-api-api/storefront/v1/portal-account",
    );
    expect(request?.method).toBe("GET");
    expect(request?.headers.get("ontos-customer-session")).toBe("commerce-portal.session=old");
    expect(request?.headers.get("origin")).toBe("https://akros.test");
    expect(request?.headers.get("idempotency-key")).toBeNull();
  });
});
