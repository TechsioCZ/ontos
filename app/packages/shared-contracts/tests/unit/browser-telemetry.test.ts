// @rstest-environment happy-dom
import { Context, Effect, Fiber, Metric, Schema, Tracer } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';

import { observeVitals } from '../../src/browser-signals.ts';
import { runBrowserTelemetry, withBrowserTelemetry } from '../../src/browser-telemetry.ts';
import { pinDocumentCompositionRevision } from '../../src/document-composition-revision.ts';
import { makeOperationGateway } from '../../src/operation-gateway.ts';

const revision = 'a'.repeat(64);
const prefix = '/shell-super-app-api/telemetry';
const probe = `${prefix}/enabled`;
const secret = 'private-test-marker';
const spanId = Schema.String.pipe(Schema.brand('BrowserSpanId'));
const traces = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      resourceSpans: Schema.Array(
        Schema.Struct({
          scopeSpans: Schema.Array(
            Schema.Struct({
              spans: Schema.Array(
                Schema.Struct({
                  name: Schema.String,
                  parentSpanId: Schema.optional(spanId),
                  spanId,
                  traceId: Schema.String.pipe(Schema.brand('BrowserTraceId')),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  ),
);

const capture = (status: number) => {
  const calls: Request[] = [];
  const send: typeof fetch = (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    if (new URL(request.url).pathname.endsWith('/auth/gateway-context')) {
      return Promise.resolve(
        Response.json({
          apiBaseUrl: '/shell-super-app-api/module-api/inventory',
          compositionRevision: revision,
          expiresAt: 1_700_000_300,
          token: secret,
        }),
      );
    }
    return Promise.resolve(new Response(null, { status }));
  };
  return { calls, send };
};

const start = (send: typeof fetch) =>
  runBrowserTelemetry.pipe(
    Effect.provideService(FetchHttpClient.Fetch, send),
    Effect.forkScoped,
    Effect.tap(() => Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow))),
  );

const gateway = makeOperationGateway('inventory');
const body = (request: Request) => Effect.tryPromise(() => request.text());

const invoke = (client: HttpClient.HttpClient) =>
  gateway.invoke((authorization) =>
    Effect.gen(function* ownerCall() {
      const parent = yield* Effect.currentSpan;
      yield* client.get(`${location.origin}/owner?search=${secret}`, { headers: { authorization } });
      return parent;
    }),
  );

it.layer(FetchHttpClient.layer, { excludeTestServices: true })((suite) => {
  suite.effect('requires an authenticated 204 before collecting and sends no implicit gateway context', () =>
    Effect.gen(function* denied() {
      const { calls, send } = capture(200);
      yield* pinDocumentCompositionRevision(revision);
      yield* withBrowserTelemetry(Effect.void);
      expect(calls).toHaveLength(0);
      const page = yield* start(send);
      yield* withBrowserTelemetry(invoke(yield* HttpClient.HttpClient)).pipe(
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
      yield* Fiber.interrupt(page);
      expect(calls.map((request) => new URL(request.url).pathname)).toEqual([
        probe,
        '/shell-super-app-api/auth/gateway-context',
        '/owner',
      ]);
      for (const request of calls) {
        expect(request.headers.has('traceparent')).toBe(false);
        expect(request.headers.has('b3')).toBe(false);
      }
    }).pipe(Effect.scoped),
  );

  suite.effect('exports one action per parallel intent and preserves the gateway, HTTP and caller ancestry', () =>
    Effect.gen(function* browser() {
      const { calls, send } = capture(204);
      yield* pinDocumentCompositionRevision(revision);
      const page = yield* start(send);
      yield* start(send);
      const action = withBrowserTelemetry(withBrowserTelemetry(invoke(yield* HttpClient.HttpClient))).pipe(
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
      const results = yield* Effect.all([action, action], { concurrency: 2 });
      expect(results[0].traceId).not.toBe(results[1].traceId);
      const parent = yield* Effect.gen(function* existingParent() {
        const current = yield* Effect.currentSpan;
        yield* action;
        return current;
      }).pipe(Effect.withSpan('caller'));
      const failure = yield* withBrowserTelemetry(Effect.fail(secret)).pipe(Effect.flip);
      expect(failure).toBe(secret);
      const cancelled = yield* withBrowserTelemetry(Effect.never).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(cancelled);
      window.dispatchEvent(new Event('unhandledrejection'));
      window.dispatchEvent(new Event('popstate'));
      yield* Fiber.interrupt(page);

      const telemetry = calls.filter((request) => new URL(request.url).pathname.startsWith(prefix));
      expect(telemetry.filter((request) => new URL(request.url).pathname === probe)).toHaveLength(1);
      for (const request of telemetry) {
        expect(request.method).toBe('POST');
        expect(new URL(request.url).origin).toBe(location.origin);
        expect(request.redirect).toBe('error');
        expect(request.credentials).toBe('same-origin');
        expect(request.headers.has('traceparent')).toBe(false);
        expect(request.headers.has('b3')).toBe(false);
        expect(request.headers.has('authorization')).toBe(false);
        if (new URL(request.url).pathname !== probe) {
          expect(request.headers.get('content-type')).toBe('application/otlp+json');
        }
      }
      const batches = yield* Effect.forEach(telemetry, body, { concurrency: 1 });
      const output = batches.join('');
      expect(output).not.toContain(secret);
      expect(output).not.toContain(location.origin);
      expect(output).toContain('browser.errors');
      expect(output).toContain('browser.navigation');
      expect(output).toContain('interrupted');
      expect(output).toContain('failure');
      expect(output.match(/ontos\.ui\.completed/gu)).toHaveLength(5);
      const trace = yield* traces(batches.find((batch) => batch.includes('resourceSpans')));
      const spans = trace.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
      const actions = spans.filter((span) => span.name === 'ui.action');
      expect(actions).toHaveLength(5);
      expect(actions.some((span) => span.parentSpanId === parent.spanId && span.traceId === parent.traceId)).toBe(true);
      const gateways = spans.filter((span) => span.name === 'OperationGateway.invoke');
      expect(gateways).toHaveLength(3);
      const headers = calls.map((request) => request.headers.get('traceparent'));
      for (const call of gateways) {
        expect(actions.some((span) => span.spanId === call.parentSpanId && span.traceId === call.traceId)).toBe(true);
        const clients = spans.filter((span) => span.name === 'http.client' && span.parentSpanId === call.spanId);
        expect(clients).toHaveLength(2);
        for (const client of clients) {
          expect(headers).toContain(`00-${call.traceId}-${client.spanId}-01`);
        }
      }
    }).pipe(Effect.scoped),
  );

  suite.effect('covers an admitted background gateway load without manufacturing a user action', () =>
    Effect.gen(function* backgroundLoad() {
      const { calls, send } = capture(204);
      yield* pinDocumentCompositionRevision(revision);
      const page = yield* start(send);
      const invocation = yield* invoke(yield* HttpClient.HttpClient).pipe(
        Effect.provideService(FetchHttpClient.Fetch, send),
        Effect.updateContext((context: Context.Context<never>) => Context.omit(Tracer.ParentSpan)(context)),
      );
      yield* Fiber.interrupt(page);
      const business = calls.filter((request) => !new URL(request.url).pathname.startsWith(prefix));
      expect(business).toHaveLength(2);
      for (const request of business) {
        expect(request.headers.get('traceparent')).toContain(invocation.traceId);
      }
      const batches = yield* Effect.forEach(
        calls.filter((request) => request.url.endsWith('/v1/traces')),
        body,
      );
      expect(batches.join('')).toContain('OperationGateway.invoke');
      expect(batches.join('')).not.toContain('ui.action');
    }).pipe(Effect.scoped),
  );
});

it.live('rechecks admission on back-forward cache restore and detaches the old listeners', () =>
  Effect.gen(function* restore() {
    const { calls, send } = capture(204);
    const page = yield* start(send);
    window.dispatchEvent(new Event('pagehide'));
    yield* Effect.yieldNow;
    window.dispatchEvent(new Event('unhandledrejection'));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    yield* Effect.yieldNow;
    yield* withBrowserTelemetry(Effect.void);
    window.dispatchEvent(new Event('unhandledrejection'));
    yield* Fiber.interrupt(page);
    const paths = calls.map((request) => new URL(request.url).pathname);
    expect(paths.filter((path) => path === probe)).toHaveLength(2);
    const batches = yield* Effect.forEach(calls, body, { concurrency: 1 });
    const output = batches.join('');
    expect(output).toContain('restore');
    expect(output.match(/browser\.errors/gu)).toHaveLength(1);
    expect(output.match(/ui\.action/gu)).toHaveLength(1);
  }).pipe(Effect.scoped),
);

it.effect('bounds shutdown even if the exporter never gets a response', () =>
  Effect.gen(function* stalled() {
    const pending = Promise.withResolvers<Response>();
    const signals: AbortSignal[] = [];
    const send: typeof fetch = (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === probe) {
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      signals.push(request.signal);
      return pending.promise;
    };
    const page = yield* start(send);
    expect(yield* withBrowserTelemetry(Effect.succeed(42))).toBe(42);
    const shutdown = yield* Fiber.interrupt(page).pipe(Effect.forkChild);
    yield* TestClock.adjust('1200 millis');
    expect(shutdown.pollUnsafe()).toBeDefined();
    expect(signals).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    pending.resolve(new Response(null, { status: 204 }));
  }).pipe(Effect.scoped),
);

it.effect('records bounded Web Vitals once, grouping interactions and excluding input-related shifts', () =>
  Effect.gen(function* vitals() {
    const entries = new Map<string, (entry: Pick<PerformanceEntry, 'startTime'>) => void>();
    const finish = observeVitals(
      false,
      () => 50,
      (type, record) => {
        entries.set(type, record);
        return () => {
          entries.delete(type);
        };
      },
    );
    const emit = (type: string, fields: Record<string, number | boolean>) => {
      const entry = { name: secret, startTime: 0, ...fields };
      entries.get(type)?.(entry);
    };
    emit('navigation', { responseStart: 120 });
    emit('largest-contentful-paint', { startTime: 1400 });
    emit('largest-contentful-paint', { startTime: Number.POSITIVE_INFINITY });
    emit('layout-shift', { hadRecentInput: false, startTime: 100, value: 0.125 });
    emit('layout-shift', { hadRecentInput: false, startTime: 500, value: 0.25 });
    emit('layout-shift', { hadRecentInput: true, startTime: 600, value: 1 });
    emit('layout-shift', { hadRecentInput: false, startTime: 2100, value: 0.125 });
    emit('event', { duration: 420, interactionId: 1 });
    emit('event', { duration: 400, interactionId: 1 });
    emit('event', { duration: 100, interactionId: 2 });
    emit('event', { duration: 700, interactionId: 0 });
    yield* finish;
    yield* finish;
    const points = yield* Metric.snapshot;
    expect(entries.size).toBe(0);
    expect(points).toHaveLength(4);
    for (const [id, sum] of Object.entries({
      'browser.cls': 0.375,
      'browser.inp': 0.1,
      'browser.lcp': 1.4,
      'browser.ttfb': 0.12,
    })) {
      expect(points.find((point) => point.id === id)?.state).toMatchObject({ count: 1, sum });
    }
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
);

it.layer(FetchHttpClient.layer, { excludeTestServices: true })((suite) => {
  suite.effect('skips cross-origin propagation and respects explicit headers inside an action', () =>
    Effect.gen(function* boundaries() {
      const { calls, send } = capture(204);
      const page = yield* start(send);
      const explicit = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
      yield* Effect.gen(function* requests() {
        const client = yield* HttpClient.HttpClient;
        yield* client.get('https://outside.example.test/other');
        yield* client.get(`${location.origin}/manual`, { headers: { traceparent: explicit } });
      }).pipe(withBrowserTelemetry, Effect.provideService(FetchHttpClient.Fetch, send));
      yield* Fiber.interrupt(page);
      const outside = calls.find((request) => new URL(request.url).pathname === '/other');
      expect(outside?.headers.has('traceparent')).toBe(false);
      expect(outside?.headers.has('b3')).toBe(false);
      const manual = calls.find((request) => new URL(request.url).pathname === '/manual');
      expect(manual?.headers.get('traceparent')).toBe(explicit);
      expect(manual?.headers.has('b3')).toBe(false);
    }).pipe(Effect.scoped),
  );
});
