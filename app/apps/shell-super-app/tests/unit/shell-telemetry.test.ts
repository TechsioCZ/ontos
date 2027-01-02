// @rstest-environment node
import { Deferred, Effect, Exit, Fiber, Layer, ManagedRuntime, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { withRelayParent } from '../../api/relay-parent.ts';
import shellServer, { shellAliasRoutes, withoutPrebufferedTokenBody } from '../../server/modern.server.ts';
import { isTelemetryRequest } from '../../server/telemetry-route.ts';
import { registerShellRuntime } from '../../src/runtime/shell-server-runtime.ts';

const prefix = '/shell-super-app-api';
const origin = 'https://shell.invalid';
const first = '11111111111111111111111111111111';
const second = '22222222222222222222222222222222';
const spanId = '1234567890abcdef';

it.effect('the detached relay restores only this Fetch call’s valid W3C parent', () =>
  Effect.gen(function* relayParent() {
    const runtime = yield* Effect.acquireRelease(
      Effect.sync(() => ManagedRuntime.make(Layer.empty)),
      (owner) => owner.disposeEffect,
    );
    const inspect = withRelayParent(() =>
      Effect.option(Effect.currentParentSpan).pipe(
        Effect.map(
          (parent) =>
            new Response(
              Option.isSome(parent)
                ? `${parent.value.traceId}/${parent.value.spanId}/${String(parent.value.sampled)}`
                : 'none',
            ),
        ),
      ),
    );
    const request = new Request(origin, { headers: { traceparent: `00-${first}-${spanId}-01` } });
    const attempts = [
      inspect(request),
      inspect(request, { headers: { Traceparent: `00-${second}-${spanId}-00` } }),
      inspect(request, { headers: { traceparent: `00-${first}-0000000000000000-01` } }),
      inspect(request, { headers: { b3: `${first}-${spanId}-1` } }),
    ];
    const parents = yield* Effect.forEach(
      attempts,
      (attempt) =>
        Effect.promise(async () => {
          const response = await runtime.runPromise(attempt);
          return await response.text();
        }),
      { concurrency: 'unbounded' },
    );
    expect(parents).toEqual([`${first}/${spanId}/true`, `${second}/${spanId}/false`, 'none', 'none']);
  }),
);

it('keeps browser intake out of HTTP tracing and the framework JSON pre-reader', () => {
  for (const path of ['/telemetry/enabled', '/telemetry/v1/traces', '//TELEMETRY/v1/%6cogs']) {
    expect(isTelemetryRequest({ url: path })).toBe(true);
    expect(isTelemetryRequest({ url: prefix + path })).toBe(true);
    const url = origin + prefix + path;
    const unsafe = new Request(url, {
      body: '{}',
      headers: { 'content-type': 'Application/Json; charset=utf-8' },
      method: 'POST',
    });
    const stripped = withoutPrebufferedTokenBody(unsafe, prefix);
    expect(stripped.body).toBeNull();
    expect(unsafe.bodyUsed).toBe(false);
    const bounded = new Request(url, {
      body: '{}',
      headers: { 'content-type': 'application/otlp+json' },
      method: 'POST',
    });
    expect(withoutPrebufferedTokenBody(bounded, prefix)).toBe(bounded);
  }
  expect(isTelemetryRequest({ url: '/module-api/telemetry/v1/logs' })).toBe(false);
});

const context = (raw: Request) => ({
  req: { method: raw.method, path: new URL(raw.url).pathname, raw, url: raw.url },
  res: new Response(null),
});

it.effect('root aliases dispatch once to mounted BFF routes and never re-enter alias handling', () =>
  Effect.gen(function* aliasDispatch() {
    const calls: Request[] = [];
    const { metadata, rootRoute } = shellAliasRoutes({
      handle: (request: Request) => {
        calls.push(request);
        return new Response('{}');
      },
    });
    const mcp = new Request(`${origin}/mcp`, {
      body: '{}',
      headers: { traceparent: `00-${first}-${spanId}-01` },
      method: 'POST',
    });
    const discovered = new Request(`${origin}/.well-known/openid-configuration`);
    expect(Option.isSome(yield* rootRoute(context(mcp), Effect.void))).toBe(true);
    expect(Option.isSome(yield* metadata(context(discovered), Effect.void))).toBe(true);
    expect(calls.map((request) => request.url)).toEqual([
      `${origin}${prefix}/mcp`,
      `${origin}${prefix}/oauth/.well-known/openid-configuration`,
    ]);
    expect(calls[0]?.headers.get('traceparent')).toBe(`00-${first}-${spanId}-01`);
    for (const call of calls) {
      expect(Option.isNone(yield* rootRoute(context(call), Effect.void))).toBe(true);
      expect(Option.isNone(yield* metadata(context(call), Effect.void))).toBe(true);
    }
    expect(calls).toHaveLength(2);
  }),
);

it.effect('Modern shutdown releases just the middleware runtime registered by that server', () =>
  Effect.gen(function* serverShutdown() {
    const disposers = new Set<() => void | Promise<void>>();
    const runtime = registerShellRuntime({
      onDispose: (dispose) => {
        disposers.add(dispose);
        return () => {
          disposers.delete(dispose);
        };
      },
    });
    const running = yield* Deferred.make<boolean>();
    const pending = runtime.runFork(Deferred.succeed(running, true).pipe(Effect.andThen(Effect.never)));
    yield* Deferred.await(running);
    expect(disposers.size).toBe(1);
    for (const dispose of disposers) {
      yield* Effect.promise(async () => {
        await dispose();
      });
    }
    expect(Exit.hasInterrupts(yield* Fiber.await(pending))).toBe(true);
  }),
);

it.effect('only a caller disconnect turns a rejected middleware interruption into a closed request', () =>
  Effect.sync(() => {
    const controller = new AbortController();
    const raw = new Request(origin, { signal: controller.signal });
    const exchange = { req: { method: 'GET', path: '/', raw }, res: new Response() };
    const failure = new Error('All fibers interrupted without error');
    expect(shellServer.onError(failure, exchange)).toBeUndefined();
    controller.abort();
    expect(shellServer.onError(failure, exchange)?.status).toBe(499);
    expect(shellServer.onError(new Error('unrelated'), exchange)).toBeUndefined();
  }),
);
