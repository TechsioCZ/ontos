import { createOperation } from "@ontos/storefront-runtime";
import type { Operation } from "@ontos/storefront-runtime";
import { describe, expect } from "@rstest/core";
import { Effect, Fiber, Logger, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { it } from "effect-rstest";
import { readStorefront } from "../src/ontos/gateway";
import {
  STOREFRONT_API_PATH,
  TEST_ACCESS_TOKEN,
  storefrontClient,
  tokenAnswer,
  TOKEN_PATH,
} from "./support/owner-relay";

const config = {
  ...storefrontClient,
  appId: "n1-storefront",
  legalEntityId: "71000000-0000-4000-8000-000000000099",
  shellUrl: "https://shell.example",
  tenantId: "70000000-0000-4000-8000-000000000099",
};

/** The edge as N1 meets it: every governed read answered as `answer` does, recorded in `calls`. */
const edgeFetch =
  (answer: () => Response, calls: Request[]): typeof globalThis.fetch =>
  async (url, init) => {
    const request = new Request(url, init);
    if (new URL(request.url).pathname === TOKEN_PATH) {
      return tokenAnswer();
    }
    calls.push(request.clone());
    return answer();
  };

const scenario = (
  statuses: readonly number[],
  {
    operation,
    problem,
    validContract = true,
  }: { operation?: Operation; problem?: unknown; validContract?: boolean } = {},
) => {
  const calls: Request[] = [];
  const fetch = edgeFetch(() => {
    const index = calls.length - 1;
    const status = statuses[index] ?? statuses.at(-1) ?? 503;
    const unavailable =
      status === 503
        ? { retryable: true, type: "https://ontos.dev/problems/gateway-unavailable" }
        : {};
    const refusal =
      status === 409
        ? { reloadRequired: true, type: "https://ontos.dev/problems/gateway-reload-required" }
        : unavailable;
    return Response.json(
      status === 200 && validContract ? { message: "real owner result" } : (problem ?? refusal),
      {
        headers: {
          "server-timing":
            status === 200 ? `gateway;dur=${String(index + 1)}, owner;dur=7` : "gateway;dur=2",
        },
        status,
      },
    );
  }, calls);
  const program = readStorefront(
    config,
    "/catalog-reads/market-catalog",
    { at: "2026-11-03T00:00:00Z" },
    Schema.Struct({ message: Schema.String }),
    { operation },
  ).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
  );
  return { calls, program };
};

describe("governed read recovery", () => {
  it.effect(
    "keeps token exchange at Shell and sends governed reads to the configured Storefront API",
    () => {
      const calls: Request[] = [];
      const requests: Request[] = [];
      const relay = edgeFetch(() => Response.json({ message: "edge owner result" }), calls);
      const fetch: typeof globalThis.fetch = (url, init) => {
        requests.push(new Request(url, init));
        return relay(url, init);
      };
      return Effect.gen(function* separateEdgeRead() {
        const result = yield* readStorefront(
          {
            ...config,
            clientId: "separate-edge-read-client",
            storefrontApiUrl: "http://127.0.0.1:4134",
          },
          "/catalog-reads/market-catalog",
          { at: "2026-01-01" },
          Schema.Struct({ message: Schema.String }),
        );
        expect(result).toEqual({ message: "edge owner result" });
        expect(calls.map((request) => request.url)).toEqual([
          `http://127.0.0.1:4134${STOREFRONT_API_PATH}/catalog-reads/market-catalog`,
        ]);
        expect(requests.map((request) => request.url)).toEqual([
          `https://shell.example${TOKEN_PATH}`,
          `http://127.0.0.1:4134${STOREFRONT_API_PATH}/catalog-reads/market-catalog`,
        ]);
        expect(requests[0]?.headers.get("authorization")).toMatch(/^Basic /u);
        expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    },
  );
  it.effect.each([409, 503])(
    "reissues the combined read after declared read admission HTTP %s",
    (status) =>
      Effect.gen(function* recoverTransientRead() {
        const owner = scenario([status, 200]);
        const fiber = yield* Effect.forkChild(owner.program);
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(fiber)).toEqual({ message: "real owner result" });
        expect(owner.calls).toHaveLength(2);
        expect(new Set(owner.calls.map((call) => call.headers.get("x-correlation-id"))).size).toBe(
          2,
        );
        for (const call of owner.calls) {
          expect(call.url).toBe(
            `https://shell.example${STOREFRONT_API_PATH}/catalog-reads/market-catalog`,
          );
          expect(call.headers.get("authorization")).toBe(`Bearer ${TEST_ACCESS_TOKEN}`);
          expect(call.headers.get("x-api-key")).toBeNull();
        }
        const [read] = owner.calls;
        expect(yield* Effect.promise(async () => await read?.json())).toEqual({
          at: "2026-11-03T00:00:00Z",
        });
      }),
  );

  it.effect("stops after three unavailable responses and preserves the failure", () =>
    Effect.gen(function* stopUnavailableRead() {
      const owner = scenario([503]);
      const fiber = yield* Effect.forkChild(Effect.flip(owner.program));
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);
      expect(failure).toMatchObject({ reason: "response", status: 503 });
      expect(owner.calls).toHaveLength(3);
    }),
  );

  it.effect.each([400, 401, 403, 500, 502])(
    "does not retry definite or unrelated HTTP %s",
    (status) =>
      Effect.gen(function* preserveDefiniteFailure() {
        const owner = scenario([status]);
        const failure = yield* Effect.flip(owner.program);
        expect(failure.status).toBe(status);
        expect(owner.calls).toHaveLength(1);
      }),
  );

  it.effect.each([400, 401, 409])("does not replay assertion_rejected at HTTP %s", (status) =>
    Effect.gen(function* terminalAssertionRejection() {
      const owner = scenario([status, 200], { problem: { code: "assertion_rejected" } });
      const failure = yield* Effect.flip(owner.program);
      expect(failure.status).toBe(status);
      expect(owner.calls).toHaveLength(1);
    }),
  );

  it.effect.each([409, 503])(
    "does not infer admission retry authority from empty HTTP %s",
    (status) =>
      Effect.gen(function* terminalStatusOnlyFailure() {
        const owner = scenario([status, 200], { problem: {} });
        const failure = yield* Effect.flip(owner.program);
        expect(failure.status).toBe(status);
        expect(owner.calls).toHaveLength(1);
      }),
  );

  it.effect("bounds declared read_handler_unavailable recovery to three fresh attempts", () =>
    Effect.gen(function* boundedReadHandlerRecovery() {
      const owner = scenario([503], { problem: { code: "read_handler_unavailable" } });
      const fiber = yield* Effect.forkChild(Effect.flip(owner.program));
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toMatchObject({ reason: "response", status: 503 });
      expect(owner.calls).toHaveLength(3);
      expect(
        new Set(owner.calls.map((request) => request.headers.get("x-correlation-id"))).size,
      ).toBe(3);
    }),
  );

  it.effect(
    "ends a 50ms total operation during 400ms backoff without another network attempt",
    () =>
      Effect.gen(function* boundedBackoffBudget() {
        const operation = yield* createOperation({ timeoutMs: 50 });
        const owner = scenario([503, 200], { operation });
        try {
          const pending = yield* Effect.forkChild(Effect.flip(owner.program));
          yield* TestClock.adjust("50 millis");
          expect(yield* Fiber.join(pending)).toMatchObject({
            reason: "deadline",
          });
          expect(owner.calls).toHaveLength(1);
        } finally {
          operation.dispose();
        }
      }),
  );

  it.effect("does not hide a successful response with an invalid owner contract", () =>
    Effect.gen(function* preserveInvalidContract() {
      const owner = scenario([200], { validContract: false });
      const failure = yield* Effect.flip(owner.program);
      expect(failure.reason).toBe("contract");
      expect(owner.calls).toHaveLength(1);
    }),
  );
});

/** A connection that never answers, like a stalled balancer connection; only the read's own deadline ends it. */
const stalled = async () => await Promise.withResolvers<Response>().promise;

type CapturedReadLog = ReturnType<typeof Logger.formatStructured.log>;
const collectReadLogs = (logs: CapturedReadLog[]) =>
  Logger.layer([
    Logger.make((options) => {
      logs.push(Logger.formatStructured.log(options));
    }),
  ]);

describe("governed read timing log", () => {
  it.effect(
    "logs one Info line per attempt with its correlation id and the gateway Server-Timing",
    () =>
      Effect.gen(function* logsEveryAttempt() {
        const owner = scenario([503, 200]);
        const logs: CapturedReadLog[] = [];
        const fiber = yield* Effect.forkChild(
          owner.program.pipe(Effect.provide(collectReadLogs(logs))),
        );
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
        expect(logs).toHaveLength(2);
        expect(logs.map((log) => [log.message, log.level])).toEqual([
          ["N1 gateway read", "INFO"],
          ["N1 gateway read", "INFO"],
        ]);
        expect(logs.map((log) => log.annotations)).toEqual(
          owner.calls.map((call, index) => ({
            attempt: index + 1,
            correlationId: call.headers.get("x-correlation-id"),
            durationMs: 0,
            route: "/catalog-reads/market-catalog",
            serverTiming: index === 0 ? "gateway;dur=2" : "gateway;dur=2, owner;dur=7",
            status: index === 0 ? 503 : 200,
          })),
        );
        const text = JSON.stringify(logs);
        for (const value of [
          config.clientSecret,
          config.legalEntityId,
          "2026-11-03T00:00:00Z",
          "real owner result",
        ]) {
          expect(text).not.toContain(value);
        }
      }),
  );

  it.effect("logs a stalled connection once, with its measured duration and no Server-Timing", () =>
    Effect.gen(function* logsStalledRead() {
      const logs: CapturedReadLog[] = [];
      const started = Promise.withResolvers<null>();
      const operation = yield* createOperation({ timeoutMs: 50 });
      const fiber = yield* Effect.forkChild(
        readStorefront(
          config,
          "/merchandise/records",
          { at: "2026-11-03T00:00:00Z" },
          Schema.Struct({ message: Schema.String }),
          { operation },
        ).pipe(
          Effect.flip,
          Effect.provide(FetchHttpClient.layer),
          Effect.provideService(FetchHttpClient.Fetch, () => {
            started.resolve(null);
            return stalled();
          }),
          Effect.provide(collectReadLogs(logs)),
          Effect.ensuring(Effect.sync(() => operation.dispose())),
        ),
      );
      yield* Effect.promise(() => started.promise);
      yield* TestClock.adjust("10 seconds");
      const failure = yield* Fiber.join(fiber);
      expect(failure.reason).toBe("deadline");
      expect(logs).toHaveLength(1);
      expect(logs[0]?.annotations).toMatchObject({
        attempt: 1,
        durationMs: 50,
        route: "/merchandise/records",
        serverTiming: "none",
        status: "transport",
      });
    }),
  );
});
