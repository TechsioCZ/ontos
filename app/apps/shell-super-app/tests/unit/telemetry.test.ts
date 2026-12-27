// @rstest-environment node
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { AccessDecisionGate } from '@app/core-runtime/access/enforcement';
import { requestTelemetryMiddleware } from '@app/core-runtime/observability/request-telemetry';
import { Clock, ConfigProvider, Context, Effect, Fiber, Latch, Layer, Logger, Metric, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpMiddleware, HttpRouter } from 'effect/http';
import { TestClock } from 'effect/testing';

import { AuthenticationService } from '../../api/auth/service.ts';
import { TelemetryTransportLive } from '../../api/telemetry.ts';
import { isTelemetryRequest } from '../../server/telemetry-route.ts';
import { makeShellTestAccessGate } from '../support/access-decision-double.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

const origin = 'https://shell.example.test';
const config = {
  BETTER_AUTH_URL: origin,
  ONTOS_MAPLE_ENDPOINT: 'https://collector.example.test/ingest',
  ONTOS_MAPLE_INGEST_KEY: 'test-key',
};
const principalId = '30000000-0000-4000-8000-000000000001';
const tenantId = '40000000-0000-4000-8000-000000000001';
const authentication = makeAuthenticationServiceDouble({
  resolveTenantContext: (headers) => {
    const cookie = headers.get('cookie');
    if (cookie !== 'session=test' && cookie !== 'session=second') {
      return Effect.succeed({ setCookieHeaders: [], state: 'anonymous' as const });
    }
    return Effect.succeed({
      identity: { displayName: 'Test', email: 'user@example.test', principalId, tenantId },
      principal: Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: '10000000-0000-4000-8000-000000000001',
        authContextRef: cookie === 'session=test' ? 'better-auth-session:one' : 'better-auth-session:two',
        authMethod: 'session',
        principalId,
        tenantId,
      }),
      setCookieHeaders: ['session=refreshed'],
      state: 'authenticated' as const,
    });
  },
});

const setup = Effect.fn('TelemetryTest.setup')(function* setup(
  options: { internalOrigin?: string; settings?: Record<string, string>; status?: number } = {},
) {
  yield* TestClock.setTime(1_800_000_000_000);
  const clock = yield* Clock.Clock;
  const calls: Request[] = [];
  const registry = Context.make(Metric.MetricRegistry, new Map());
  const messages: unknown[] = [];
  const logger = Logger.make((entry) => {
    messages.push(entry.message);
  });
  const collector: typeof globalThis.fetch = (input, init) => {
    if (ArrayBuffer.isView(init?.body) && new TextDecoder().decode(init.body) === '{}') {
      return Promise.resolve(Response.json({}));
    }
    calls.push(new Request(input, init));
    return Promise.resolve(
      new Response(options.status === undefined ? '{}' : 'collector-private-text', {
        headers: { location: 'https://untrusted.example.test', 'set-cookie': 'upstream=cookie' },
        status: options.status ?? 200,
      }),
    );
  };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        TelemetryTransportLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(AccessDecisionGate, makeShellTestAccessGate({ defaultAnswer: 'allowed' })),
              Layer.succeed(AuthenticationService, authentication),
            ),
          ),
          Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.settings ?? {}))),
          Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, collector)),
          Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
          Layer.merge(requestTelemetryMiddleware),
          Layer.merge(Layer.succeed(HttpMiddleware.TracerDisabledWhen, isTelemetryRequest)),
          Layer.merge(Layer.succeedContext(registry)),
          Layer.merge(Logger.layer([logger])),
        ),
      ),
    ),
    (runtime) => Effect.promise(runtime.dispose),
  );
  const send = (path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
    Effect.promise(async () => {
      const requestHeaders = new Headers({
        authorization: 'Bearer from-browser',
        cookie: 'session=test',
        origin,
        'x-forwarded-host': 'untrusted.example.test',
        ...headers,
      });
      if (body !== undefined && !requestHeaders.has('content-type')) {
        requestHeaders.set('content-type', 'application/otlp+json');
      }
      const init: RequestInit & { duplex: 'half' } = {
        body: body ?? null,
        duplex: 'half',
        headers: requestHeaders,
        method: 'POST',
      };
      const response = await server.handler(new Request(`${options.internalOrigin ?? origin}/telemetry/${path}`, init));
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('location')).toBeNull();
      expect(await response.text()).toBe('');
      return response.status;
    });
  return { calls, messages, registry, send };
});

const trace = (now: string) => ({
  attributes: [{ key: 'http.url', value: { stringValue: 'private-url' } }],
  endTimeUnixNano: now,
  events: [{ name: 'ontos.ui.completed', timeUnixNano: now }],
  kind: 1,
  name: 'ui.action',
  spanId: '00f067aa0ba902b7',
  startTimeUnixNano: now,
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
});
const traces = (...spans: ReturnType<typeof trace>[]) =>
  JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'spoofed-service' } }] },
        scopeSpans: [{ scope: { name: 'private-scope' }, spans }],
      },
    ],
  });
const logs = (timeUnixNano: string) =>
  JSON.stringify({
    resourceLogs: [{ scopeLogs: [{ logRecords: [{ body: { stringValue: 'ontos.ui.completed' }, timeUnixNano }] }] }],
  });
const metrics = (timeUnixNano: string, count = 1) =>
  JSON.stringify({
    resourceMetrics: [
      {
        scopeMetrics: [
          {
            metrics: [
              {
                name: 'browser.errors',
                sum: {
                  aggregationTemporality: 1,
                  dataPoints: Array.from({ length: count }, () => ({ asDouble: 1, timeUnixNano })),
                  isMonotonic: true,
                },
              },
            ],
          },
        ],
      },
    ],
  });

it.effect('requires an authenticated same-origin request for the handshake and intake even without settings', () =>
  Effect.gen(function* checkAdmission() {
    const { calls, send } = yield* setup();
    expect(yield* send('enabled')).toBe(204);
    expect(yield* send('enabled', '{}')).toBe(400);
    expect(yield* send('enabled', undefined, { cookie: 'session=expired' })).toBe(401);
    expect(yield* send('v1/logs', '{}', { cookie: '' })).toBe(401);
    expect(yield* send('enabled', undefined, { origin: '' })).toBe(403);
    expect(yield* send('v1/traces', '{}', { origin: 'https://untrusted.example.test' })).toBe(403);
    expect(yield* send('v1/traces', '{}', { 'sec-fetch-site': 'cross-site' })).toBe(403);
    expect(yield* send('v1/traces?target=elsewhere', '{}')).toBe(400);
    expect(yield* send('v1/traces', '{}', { 'content-type': 'text/plain' })).toBe(415);
    expect(yield* send('v1/traces', '{}', { 'content-encoding': 'gzip' })).toBe(415);
    expect(calls).toHaveLength(0);
  }),
);

it.effect('compares browser origin with the public Shell address across TLS termination', () =>
  Effect.gen(function* verifyProxy() {
    const internalOrigin = 'http://127.0.0.1:3020';
    const { send } = yield* setup({ internalOrigin, settings: config });
    expect(yield* send('enabled')).toBe(204);
    expect(yield* send('enabled', undefined, { origin: internalOrigin })).toBe(403);
    expect(
      yield* send('enabled', undefined, {
        origin: 'https://untrusted.example.test',
        'x-forwarded-host': 'untrusted.example.test',
        'x-forwarded-proto': 'https',
      }),
    ).toBe(403);
  }),
);

it.effect('rejects invalid IDs, times, names, partial records and oversize batches before export', () =>
  Effect.gen(function* checkRecords() {
    const { calls, send } = yield* setup();
    const now = String(yield* Clock.currentTimeNanos);
    const valid = trace(now);
    expect(yield* send('v1/traces', '{')).toBe(400);
    expect(yield* send('v1/traces', traces(valid, { ...valid, traceId: '0'.repeat(32) }))).toBe(400);
    expect(yield* send('v1/traces', traces({ ...valid, spanId: 'bad' }))).toBe(400);
    expect(yield* send('v1/traces', traces({ ...valid, name: 'http.server' }))).toBe(400);
    expect(yield* send('v1/traces', traces(trace('10000000')))).toBe(400);
    expect(yield* send('v1/traces', traces({ ...valid, events: trace('1').events }))).toBe(400);
    expect(yield* send('v1/logs', logs('9999999999999999999'))).toBe(400);
    expect(yield* send('v1/metrics', metrics(now, 33))).toBe(400);
    expect(yield* send('v1/logs', '{}', { 'content-length': '7' })).toBe(400);
    expect(yield* send('v1/logs', '{}', { 'content-length': '32769' })).toBe(413);
    expect(calls).toHaveLength(0);
  }),
);

it.effect('bounds streamed bytes and concurrent readers and releases capacity after timeout', () =>
  Effect.gen(function* checkReader() {
    const { calls, send } = yield* setup();
    let cancelled = 0;
    const cancel = () => {
      cancelled += 1;
    };
    const endless = new ReadableStream<Uint8Array>({
      cancel,
      pull: (controller) => controller.enqueue(new Uint8Array(1024)),
    });
    expect(yield* send('v1/logs', endless)).toBe(413);
    const pending = yield* Effect.forEach(Array.from({ length: 16 }), () =>
      Effect.gen(function* occupyReader() {
        const reading = yield* Latch.make();
        const stalled = new ReadableStream<Uint8Array>(
          {
            cancel,
            pull: () => {
              reading.openUnsafe();
            },
          },
          { highWaterMark: 0 },
        );
        const fiber = yield* Effect.forkChild(send('v1/logs', stalled));
        yield* reading.await;
        return fiber;
      }),
    );
    expect(yield* send('enabled', undefined, { cookie: 'session=second' })).toBe(429);
    yield* TestClock.adjust('3 seconds');
    for (const fiber of pending) {
      expect(yield* Fiber.join(fiber)).toBe(408);
    }
    expect(cancelled).toBe(17);
    expect(yield* send('enabled')).toBe(204);
    expect(calls).toHaveLength(0);
  }),
);

it.effect('forwards all three browser signals to loopback without settings or credentials', () =>
  Effect.gen(function* checkDefaultForwarding() {
    const { calls, send } = yield* setup();
    const now = String(yield* Clock.currentTimeNanos);
    expect(yield* send('enabled')).toBe(204);
    expect(yield* send('v1/traces', traces(trace(now)))).toBe(204);
    expect(yield* send('v1/logs', logs(now))).toBe(204);
    expect(yield* send('v1/metrics', metrics(now))).toBe(204);
    expect(calls.map((request) => request.url)).toEqual(
      ['traces', 'logs', 'metrics'].map((signal) => `http://127.0.0.1:4318/v1/${signal}`),
    );
    for (const request of calls) {
      expect(request.headers.has('authorization')).toBe(false);
      expect(request.headers.has('cookie')).toBe(false);
      expect(request.credentials).toBe('omit');
      expect(request.redirect).toBe('error');
    }
  }),
);

it.effect('projects each signal and sends only the server credential to its fixed collector path', () =>
  Effect.gen(function* checkForwarding() {
    const { calls, messages, registry, send } = yield* setup({ settings: config });
    const now = String(yield* Clock.currentTimeNanos);
    expect(yield* send('enabled')).toBe(204);
    expect(yield* send('v1/traces', traces(trace(now)))).toBe(204);
    expect(yield* send('v1/logs', logs(now), { 'content-type': 'application/otlp+json; charset=UTF-8' })).toBe(204);
    expect(yield* send('v1/metrics', metrics(now))).toBe(204);
    expect(messages).toEqual([]);
    expect(Metric.snapshotUnsafe(registry).filter(({ id }) => id.startsWith('http.server.'))).toEqual([]);
    expect(calls.map((request) => request.url)).toEqual(
      ['traces', 'logs', 'metrics'].map((signal) => `${config.ONTOS_MAPLE_ENDPOINT}/v1/${signal}`),
    );
    for (const request of calls) {
      expect(request.method).toBe('POST');
      expect(request.headers.get('authorization')).toBe('Bearer test-key');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(request.headers.has('cookie')).toBe(false);
      expect(request.headers.has('x-forwarded-host')).toBe(false);
      expect(request.headers.has('traceparent')).toBe(false);
      expect(request.redirect).toBe('error');
      expect(request.credentials).toBe('omit');
      const body = yield* Effect.promise(() => request.text());
      expect(body).toContain('"browser"');
      expect(body).toContain(now);
      expect(body).not.toMatch(/spoofed-service|private-|test-key|session=/u);
    }
  }),
);

it.effect('bounds batches per verified session and never returns a collector redirect or error body', () =>
  Effect.gen(function* checkQuota() {
    const { calls, send } = yield* setup({ status: 307 });
    const body = logs(String(yield* Clock.currentTimeNanos));
    for (let index = 0; index < 30; index += 1) {
      expect(yield* send('v1/logs', body)).toBe(503);
    }
    expect(yield* send('v1/logs', body)).toBe(429);
    expect(yield* send('v1/logs', body, { cookie: 'session=second' })).toBe(503);
    yield* TestClock.adjust('1 minute');
    expect(yield* send('v1/logs', body)).toBe(503);
    expect(calls).toHaveLength(32);
  }),
);
