import { Option, Schema } from "effect";
// @vitest-environment node
import { spawn } from "node:child_process";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callAction,
  createOperation,
  OntosError,
  ownerRequest,
  readRecords,
} from "@/ontos/gateway";
import type { OperationOptions } from "@/ontos/gateway";
import { storefrontRuntime } from "@/ontos/runtime";
import { serveHttp } from "../support/http";
import { nextRequest } from "../support/next-request";

const storefront = fileURLToPath(new NodeURL("../../", import.meta.url));
const json = (
  status: number,
  body: Schema.Json | Readonly<Record<string, Schema.Json | undefined>>,
  headers: Record<string, string> = {},
) => Response.json(body, { headers, status });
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
        const read = (query = {}) => gateway.readRecords('merchandise', 'records', query);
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
    // Same Next-owned empty marker as the existing Vitest configuration.
    alias: {
      "server-only": fileURLToPath(
        new NodeURL("../../node_modules/next/dist/compiled/server-only/empty.js", import.meta.url),
      ),
    },
  });
  const [output] = bundle.outputFiles;
  if (output === undefined) {
    throw new Error("Missing RSC entry bundle");
  }
  const child = spawn(
    process.execPath,
    ["--conditions=react-server", "--input-type=commonjs", "-e", output.text],
    {
      cwd: storefront,
      env: process.env,
      signal: AbortSignal.timeout(10_000),
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  const { stderr: errors } = child;
  if (!errors) {
    throw new Error("RSC process stderr pipe was not created");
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
    return await result.promise;
  } finally {
    child.kill();
  }
};

let network: Awaited<ReturnType<typeof serveHttp>>;
let context: ReturnType<typeof nextRequest>;
let minted = 0;
let revision = "a".repeat(64);
let redeemed: Set<string>;
let responses: Response[];
let actionFailure: Response | null;
let always: (() => Response) | null;
let blockedTree: ReturnType<typeof deferred> | null;
let pendingRenders: ReturnType<typeof deferred> | null;

beforeEach(async () => {
  minted = 0;
  redeemed = new Set();
  responses = [];
  actionFailure = null;
  always = null;
  blockedTree = null;
  pendingRenders = null;
  revision = "a".repeat(64);
  network = await serveHttp(async (request) => {
    if (always !== null) {
      return always();
    }
    const queued = responses.shift();
    if (queued !== undefined) {
      return queued;
    }
    const path = new URL(request.url).pathname;
    if (
      path.endsWith("/auth/api-key/gateway-context") ||
      path.endsWith("/auth/api-key/gateway-read")
    ) {
      minted += 1;
      const body = Option.getOrThrow(
        Schema.decodeUnknownOption(
          Schema.Struct({
            audience: Schema.String,
            query: Schema.optionalKey(Schema.Json),
          }),
        )(await request.json()),
      );
      const assertion = {
        apiBaseUrl: `/shell-super-app-api/module-api/${body.audience}/r${minted}/${body.audience}-api`,
        compositionRevision: revision,
        expiresAt: Math.floor(Date.now() / 1000) + 300,
        token: `t${minted}`,
      };
      if (path.endsWith("gateway-read")) {
        redeemed.add(`Bearer ${assertion.token}`);
        if (minted === 2) {
          pendingRenders?.resolve(null);
        }
        await pendingRenders?.promise;
        if (Schema.is(Schema.Struct({ tree: Schema.Literal(true) }))(body.query)) {
          await blockedTree?.promise;
        }
        return json(
          200,
          { ok: `Bearer ${assertion.token}`, query: body.query },
          { "x-ontos-gateway-context": JSON.stringify(assertion) },
        );
      }
      return json(200, assertion);
    }
    if (actionFailure !== null) {
      return actionFailure;
    }
    const authorization = request.headers.get("authorization");
    if (authorization === null || redeemed.has(authorization)) {
      return json(401, { code: "gateway_assertion_replay" });
    }
    redeemed.add(authorization);
    return json(200, { ok: authorization, query: await request.json() });
  });
  vi.stubEnv("ONTOS_AKROS_STOREFRONT_API_KEY", "key");
  vi.stubEnv("ONTOS_SHELL_URL", network.origin);
  vi.stubEnv("ONTOS_STOREFRONT_LEGAL_ENTITY_ID", "71000000-0000-4000-8000-000000000024");
  context = nextRequest();
});
afterEach(async () => {
  blockedTree?.resolve(null);
  pendingRenders?.resolve(null);
  await context.close();
  await network.close();
  vi.unstubAllEnvs();
});
const read = (query: Schema.JsonObject = {}, options: OperationOptions = {}) =>
  context.run(() => readRecords("merchandise", "records", query, options));
const action = async (
  vertical: string,
  actionSlug: string,
  payload: Schema.JsonObject,
  idempotencyKey: string,
) => await context.run(() => callAction(vertical, actionSlug, payload, idempotencyKey));
const requestAt = (index: number) => {
  const request = network.requests[index];
  if (request === undefined) {
    throw new Error(`Missing HTTP request ${index}`);
  }
  return request;
};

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

describe("OntOS gateway assertions", () => {
  it("keeps JSON.stringify omission and array-null behavior without adding company identity", async () => {
    const optional: OptionalValue = {};
    await context.run(() =>
      readRecords(
        "merchandise",
        "records",
        {
          items: [optional.value, { omitted: optional.value }],
          nested: { omitted: optional.value, retained: "yes" },
          optional: optional.value,
        },
        { company: false },
      ),
    );
    await network.idle();
    expect(await requestAt(0).json()).toEqual({
      audience: "merchandise",
      query: { items: [null, {}], nested: { retained: "yes" } },
      readName: "records",
    });
  });
  it.each([
    "null",
    "true",
    "0",
    '"opaque"',
    "[]",
    '{"extra":[1,null,true]}',
    "1e400",
    '{"overflow":1e400}',
  ])("preserves the full native JSON response for %s", async (text: string) => {
    const assertion = {
      apiBaseUrl: "/shell-super-app-api/module-api/merchandise",
      compositionRevision: revision,
      expiresAt: 99,
      token: "opaque-assertion",
    };
    responses.push(
      new Response(text, {
        headers: {
          "content-type": "application/json",
          "x-ontos-gateway-context": JSON.stringify(assertion),
        },
      }),
    );
    expect(await read()).toEqual(JSON.parse(text));
    actionFailure = new Response(text, { headers: { "content-type": "application/json" } });
    expect(await action("merchandise", "order", {}, "opaque-action")).toEqual(JSON.parse(text));
  });
  it("keeps malformed successful JSON as SyntaxError for reads and native owner responses", async () => {
    responses.push(new Response("{", { headers: { "content-type": "application/json" } }));
    await expect(read()).rejects.toBeInstanceOf(SyntaxError);
    actionFailure = new Response("{", { headers: { "content-type": "application/json" } });
    await expect(
      ownerRequest("merchandise", "/api/portal-auth/customer-account", {}),
    ).rejects.toBeInstanceOf(SyntaxError);
  });
  it("keeps malformed HTTP refusals as terminal OntosError with their status", async () => {
    responses.push(new Response("{", { status: 503 }));
    const failure = await refusal(read());
    expect(failure).toMatchObject({ name: "OntosError", status: 503 });
    expect(failure.body).toBeUndefined();
    expect(failure.code).toBeUndefined();
    expect(failure.detail).toBeUndefined();
    await network.idle();
    expect(network.requests).toHaveLength(1);
  });
  it("does not infer retry authority from a refusal containing nonfinite JSON numbers", async () => {
    responses.push(
      new Response(
        '{"type":"https://ontos.dev/problems/gateway-unavailable","retryable":true,"extra":1e400}',
        { status: 503 },
      ),
    );
    expect(await refusal(read())).toMatchObject({ status: 503 });
    await network.idle();
    expect(network.requests).toHaveLength(1);
  });
  it("keeps independent refusal fields when a different field is malformed", async () => {
    responses.push(json(403, { code: 123, detail: "owner denied" }));
    const failure = await refusal(read());
    expect(failure).toMatchObject({ detail: "owner denied", status: 403 });
    expect(failure.code).toBeUndefined();
  });
  it("authenticates and reads in one Shell request, without a publisher or a separate mint", async () => {
    expect(await read({ slug: "fresh-product" })).toEqual({
      ok: "Bearer t1",
      query: { slug: "fresh-product" },
    });
    await network.idle();
    expect(network.requests).toHaveLength(1);
    const request = requestAt(0);
    expect(request.url).toBe(`${network.origin}/shell-super-app-api/auth/api-key/gateway-read`);
    expect(await request.json()).toEqual({
      audience: "merchandise",
      legalEntityId: "71000000-0000-4000-8000-000000000024",
      query: { slug: "fresh-product" },
      readName: "records",
    });
    expect(request.headers.get("x-api-key")).toBe("key");
    expect(request.headers.get("authorization")).toBeNull();
  });
  it("authenticates every read without replaying the combined read's redeemed assertion", async () => {
    await read({ product: "one" });
    expect(await read({ product: "two" })).toEqual({ ok: "Bearer t2", query: { product: "two" } });
    await network.idle();
    expect(minted).toBe(2);
    const request = requestAt(1);
    expect(request.url).toBe(`${network.origin}/shell-super-app-api/auth/api-key/gateway-read`);
    expect(request.headers.get("x-api-key")).toBe("key");
    expect(request.headers.get("authorization")).toBeNull();
    expect(network.requests).toHaveLength(2);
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
          // Completed featured HTTP response signals arrival while tree stays blocked.
          try {
            expect(featured).toEqual({ ok: "Bearer t2", query: { featured: true } });
            expect(minted).toBe(2);
            expect(network.requests).toHaveLength(2);
            expect(network.requests.every((request) => request.url.endsWith("gateway-read"))).toBe(
              true,
            );
          } finally {
            blockedTree?.resolve(null);
          }
        },
      );
      expect(result.value).toEqual({ ok: "Bearer t1", query: { tree: true } });
    } finally {
      blockedTree.resolve(null);
    }
  });
  it("shares one acquired request admission across 33 parallel owner calls in a native render", async () => {
    const result = await render(
      `return await Promise.all(Array.from({ length: 33 }, (_, index) => read({ index })));`,
    );
    expect(result.value).toEqual(
      Array.from({ length: 33 }, (_, index) => ({
        ok: expect.stringMatching(/^Bearer t\d+$/u),
        query: { index },
      })),
    );
    await network.idle();
    expect(network.requests).toHaveLength(33);
  });
  it("never shares pending issuance between renders", async () => {
    pendingRenders = deferred();
    const renders = await render("return await read();", () => {}, 2);
    await network.idle();
    expect(minted).toBe(2);
    expect(network.requests).toHaveLength(2);
    expect(renders.renderKeys).toHaveLength(2);
    expect(renders.renderKeys[0]).not.toBe(renders.renderKeys[1]);
  });
  it("keeps different audiences separate within a render", async () => {
    await render(
      `return await Promise.all([read(), gateway.readRecords('pricing', 'records', {})]);`,
    );
    await network.idle();
    expect(minted).toBe(2);
  });
  it("binds action issuance to the Shell's active revision with no client revision", async () => {
    await action("merchandise", "order", {}, "one");
    await network.idle();
    expect(await requestAt(0).json()).toEqual({
      audience: "merchandise",
      legalEntityId: "71000000-0000-4000-8000-000000000024",
    });
    expect(requestAt(1).headers.get("idempotency-key")).toBe("one");
  });
  it("does not share a failed mint with another action in the same render", async () => {
    responses.push(json(503, { code: "gateway_unavailable" }));
    await render(
      `
      const results = await Promise.allSettled([
        gateway.callAction('merchandise', 'order', {}, 'one'),
        gateway.callAction('merchandise', 'order', {}, 'two'),
      ]);
      await checkpoint(results.map(result => result.status));
      await gateway.callAction('merchandise', 'order', {}, 'retry');
    `,
      async (statuses) => {
        // Whichever concurrent mint arrives first takes the failing answer: one rejects, the other succeeds.
        expect([
          ["rejected", "fulfilled"],
          ["fulfilled", "rejected"],
        ]).toContainEqual(statuses);
        await network.idle();
        expect(network.requests).toHaveLength(3);
      },
    );
    await network.idle();
    expect(network.requests).toHaveLength(5);
  });
  it.each([400, 401, 409])(
    "does not replay an arbitrary assertion rejection (HTTP %s)",
    async (status: number) => {
      responses.push(json(status, { code: "assertion_rejected" }));
      await expect(read()).rejects.toMatchObject({ code: "assertion_rejected", status });
      await network.idle();
      expect(network.requests).toHaveLength(1);
      expect(minted).toBe(0);
    },
  );
  it("reissues the combined read for an explicit release change, never replaying an assertion", async () => {
    revision = "b".repeat(64);
    responses.push(
      json(409, {
        reloadRequired: true,
        type: "https://ontos.dev/problems/gateway-reload-required",
      }),
    );
    expect(await read()).toEqual({ ok: "Bearer t1", query: {} });
    expect(await read()).toEqual({ ok: "Bearer t2", query: {} });
    await network.idle();
    expect(network.requests).toHaveLength(3);
    expect(minted).toBe(2);
    expect(redeemed).toEqual(new Set(["Bearer t1", "Bearer t2"]));
    const attempts = network.requests.slice(0, 2);
    expect(new Set(attempts.map((request) => request.headers.get("x-correlation-id"))).size).toBe(
      2,
    );
    for (const request of attempts) {
      expect(request.url).toContain("/auth/api-key/gateway-read");
      expect(request.headers.get("authorization")).toBeNull();
      expect(request.headers.get("x-api-key")).toBe("key");
    }
  });
  it("recovers within the allowed read-admission attempts during a deploy handoff", async () => {
    for (let index = 0; index < 2; index += 1) {
      responses.push(
        json(503, {
          retryable: true,
          type: "https://ontos.dev/problems/gateway-unavailable",
        }),
      );
    }
    expect(await read({ slug: "during-deploy" })).toMatchObject({
      query: { slug: "during-deploy" },
    });
    await network.idle();
    expect(network.requests).toHaveLength(3);
    expect(
      new Set(network.requests.map((request) => request.headers.get("x-correlation-id"))).size,
    ).toBe(3);
  });
  it.each([
    { retryable: true, type: "https://ontos.dev/problems/gateway-unavailable" },
    { code: "read_handler_unavailable" },
  ])(
    "stops after three explicitly recoverable read-admission refusals (%j)",
    async (body: Parameters<typeof json>[1]) => {
      always = () => json(503, body);
      await expect(read()).rejects.toMatchObject({ status: 503 });
      await network.idle();
      expect(network.requests).toHaveLength(3);
      expect(
        new Set(network.requests.map((request) => request.headers.get("x-correlation-id"))).size,
      ).toBe(3);
    },
  );
  it.each([502, 503])(
    "does not infer retry authority from HTTP %s alone",
    async (status: number) => {
      always = () => json(status, {});
      await expect(read()).rejects.toMatchObject({ status });
      await network.idle();
      expect(network.requests).toHaveLength(1);
    },
  );
  it("ends a 50ms total operation during 400ms backoff without starting another credential request", async () => {
    always = () =>
      json(503, {
        retryable: true,
        type: "https://ontos.dev/problems/gateway-unavailable",
      });
    const operation = await storefrontRuntime.runPromise(createOperation({ timeoutMs: 50 }));
    try {
      await expect(read({}, { operation })).rejects.toMatchObject({ kind: "deadline" });
      await network.idle();
      expect(network.requests).toHaveLength(1);
    } finally {
      operation.dispose();
    }
  });
  it("does not retry forbidden reads or serve an earlier result", async () => {
    await read();
    responses.push(json(403, { code: "forbidden" }));
    await expect(read()).rejects.toMatchObject({ status: 403 });
    await network.idle();
    expect(network.requests).toHaveLength(2);
  });
  it("mints a fresh action assertion after the cart product read", async () => {
    await read({ productIds: ["real-product"] });
    const payload = { command: { _tag: "PlaceStorefrontOrder", dryRun: true } };
    expect(await action("merchandise", "apply-command", payload, "quote-one")).toEqual({
      ok: "Bearer t2",
      query: payload,
    });
    await network.idle();
    expect(minted).toBe(2);
    expect(network.requests).toHaveLength(3);
    expect(requestAt(1).url).toContain("/auth/api-key/gateway-context");
  });
  it("never lends an action assertion to sequential or concurrent actions or a later read", async () => {
    const result = await render(
      `
      await gateway.callAction('merchandise', 'apply-command', { first: true }, 'first');
      const actions = await Promise.all([
        gateway.callAction('merchandise', 'apply-command', { second: true }, 'second'),
        gateway.callAction('merchandise', 'apply-command', { third: true }, 'third'),
      ]);
      await checkpoint(actions);
      return await read();
    `,
      (actions) => {
        // Each concurrent action mints its own assertion; which of the two mints first is not ordered.
        expect([
          [
            { ok: "Bearer t2", query: { second: true } },
            { ok: "Bearer t3", query: { third: true } },
          ],
          [
            { ok: "Bearer t3", query: { second: true } },
            { ok: "Bearer t2", query: { third: true } },
          ],
        ]).toContainEqual(actions);
      },
    );
    expect(result.value).toEqual({ ok: "Bearer t4", query: {} });
    await network.idle();
    const calls = network.requests.filter((request) =>
      request.url.endsWith("/actions/apply-command"),
    );
    // The two concurrent actions reach the owner in either order; only the sequential one is ordered.
    const keys = calls.map((request) => request.headers.get("idempotency-key"));
    expect(keys[0]).toBe("first");
    expect(
      keys.slice(1).toSorted((left, right) => (left ?? "").localeCompare(right ?? "")),
    ).toEqual(["second", "third"]);
    expect(keys).toHaveLength(3);
    expect(minted).toBe(4);
  });
  it("never retries an action after an authentication rejection", async () => {
    actionFailure = json(401, { code: "assertion_rejected" });
    await expect(action("merchandise", "apply-command", {}, "once")).rejects.toMatchObject({
      status: 401,
    });
    await network.idle();
    expect(network.requests).toHaveLength(2);
  });
  it("fails closed on a successful combined response without assertion metadata", async () => {
    always = () => json(200, { stale: "must not be returned" });
    await expect(read()).rejects.toMatchObject({ code: "gateway_context_malformed", status: 502 });
  });
  it("rejects path traversal before sending credentials", async () => {
    await expect(
      context.run(() => readRecords("merchandise", "../actions/order", {})),
    ).rejects.toThrow("Invalid path segment");
    await network.idle();
    expect(network.requests).toHaveLength(0);
  });
});
