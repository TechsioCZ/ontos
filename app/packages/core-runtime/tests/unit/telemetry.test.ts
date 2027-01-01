import { ConfigProvider, Effect, Fiber, Layer, Logger, Metric, Option, Redacted, References, Tracer } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { OtlpTracer } from 'effect/observability';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import {
  developmentCollectorMode,
  makeTelemetryLive,
  operationTracer,
  postTelemetry,
  telemetryConfig,
} from '../../src/observability/telemetry.ts';

it.effect('omits empty helpers before export without orphaning SQL, requests or failed operations', () =>
  Effect.gen(function* internalTelemetry() {
    const spans: OtlpTracer.OtlpSpan[] = [];
    const tracer = operationTracer(
      OtlpTracer.makeWith({
        onEnd: (span) => {
          spans.push(span);
        },
      }),
    );
    const helper = Effect.fn('private.helper')(function* helperEffect() {
      yield* Effect.void.pipe(
        Effect.withSpan('query', { attributes: { 'db.system.name': 'postgresql' }, kind: 'client' }),
      );
      yield* Effect.void.pipe(Effect.withSpan('fetch', { kind: 'client' }));
      yield* Effect.void.pipe(Effect.withSpan('read'));
      yield* Effect.void.pipe(Effect.withSpan('annotated', { attributes: { 'ontos.db.calls': 1 } }));
      yield* Effect.fail('controlled').pipe(Effect.withSpan('failed'), Effect.flip);
    });
    yield* helper().pipe(
      Effect.withSpan('validation', { attributes: { private: 'discarded' } }),
      Effect.withSpan('worker.job', { root: true }),
      Effect.provideService(Tracer.Tracer, tracer),
    );
    expect(spans.map(({ name }) => name)).toEqual(['query', 'fetch', 'read', 'annotated', 'failed', 'worker.job']);
    expect(spans.find(({ name }) => name === 'failed')?.status.code).toBe(2);
    const root = spans.at(-1);
    for (const child of spans.slice(0, -1)) {
      expect(child.parentSpanId).toBe(root?.spanId);
      expect(child.traceId).toBe(root?.traceId);
    }
  }),
);

const endpoint = 'https://collector.example.test/ingest';
const settings = {
  ONTOS_MAPLE_ENDPOINT: `${endpoint}/`,
  ONTOS_MAPLE_INGEST_KEY: 'synthetic-key',
  OTEL_DEPLOYMENT_ENVIRONMENT: 'test',
  OTEL_RESOURCE_ATTRIBUTES: 'service.name=impostor,secret=canary%',
  OTEL_SERVICE_VERSION: '0123abcd',
};
const configured = (values: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromUnknown(values, { preserveEmptyStrings: true }),
  );

// Close each simulated service before checking the final requests sent by its exporters.
const withRuntime =
  (layer: Layer.Layer<never>) =>
  <A>(program: Effect.Effect<A>) =>
    Layer.build(layer).pipe(
      Effect.flatMap((context) => program.pipe(Effect.provideContext(context))),
      Effect.scoped,
    );

const capture = () => {
  const calls: { body: string; headers: Headers; redirect: RequestRedirect | undefined; url: string }[] = [];
  const send: typeof globalThis.fetch = (input, init) => {
    const body = ArrayBuffer.isView(init?.body) ? new TextDecoder().decode(init.body) : '';
    if (body === '{}') {
      return Promise.resolve(Response.json({}));
    }
    calls.push({
      body,
      headers: new Headers(init?.headers),
      redirect: init?.redirect,
      url: new Request(input).url,
    });
    return Promise.resolve(new Response('{}'));
  };
  return { calls, send };
};

it.live('the worker exporter keeps job and SQL spans but sends no anonymous spans for a successful empty probe', () =>
  Effect.gen(function* idleTrace() {
    const { calls, send } = capture();
    const probe = Effect.void.pipe(
      Effect.withSpan('query', { attributes: { 'db.system.name': 'postgresql' }, kind: 'client' }),
      Effect.withSpan('claimNext'),
      Effect.withSpan('worker.job', { root: true }),
    );
    yield* probe.pipe(
      withRuntime(makeTelemetryLive('outbox-worker-host')),
      configured(settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    const body = calls.find(({ url }) => url.endsWith('/v1/traces'))?.body;
    expect(body).toContain('"name":"worker.job"');
    expect(body).toContain('"name":"postgres"');
    expect(body).not.toContain('"name":"operation"');
  }),
);

it.live('distinguishes quoting, tenant serialization and reported ERP outcomes without exporting data', () =>
  Effect.gen(function* checkoutBoundaries() {
    const { calls, send } = capture();
    const probe = Effect.gen(function* checkoutProbe() {
      yield* Effect.void.pipe(Effect.withSpan('BulkImportQueue.waitPermit'));
      yield* Effect.void.pipe(Effect.withSpan('BulkImportQueue.waitAdvisory'));
      yield* Effect.void.pipe(Effect.withSpan('ModuleStateGate.recheckWrite'));
      yield* Effect.void.pipe(
        Effect.withSpan('QuoteSnapshot.loadQuoteSnapshot'),
        Effect.withSpan('Merchandise.quoteOrder'),
      );
      for (const outcome of ['rejected', 'imported', 'private-canary']) {
        yield* Effect.void.pipe(
          Effect.withSpan('SymmyDemoOrders.erpImport', {
            attributes: { 'ontos.erp.outcome': outcome, reason: 'private-canary' },
          }),
        );
      }
    });
    yield* probe.pipe(
      Effect.withSpan('action', { root: true }),
      withRuntime(makeTelemetryLive('merchandise')),
      configured(settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    const body = calls.find(({ url }) => url.endsWith('/v1/traces'))?.body;
    for (const name of [
      'BulkImportQueue.waitPermit',
      'BulkImportQueue.waitAdvisory',
      'ModuleStateGate.recheckWrite',
      'Merchandise.quoteOrder',
      'QuoteSnapshot.loadQuoteSnapshot',
      'SymmyDemoOrders.erpImport',
    ]) {
      expect(body).toContain(`"name":"${name}"`);
    }
    expect(body).toContain('"stringValue":"rejected"');
    expect(body).toContain('"stringValue":"imported"');
    expect(body).not.toContain('private-canary');
  }),
);

const request = Metric.counter('http.server.request.count');
const record = Effect.gen(function* recordRequest() {
  yield* Metric.update(request, 1);
  yield* Effect.logInfo('ontos.request.completed').pipe(Effect.annotateLogs('private', 'canary'));
  return 'business result';
}).pipe(Effect.withSpan('http.server', { attributes: { 'db.query.text': 'canary' } }));

it.live('exports all signals without settings and routes a project credential to the managed gateway', () =>
  Effect.gen(function* defaults() {
    for (const [values, destination, authorization] of [
      [{}, 'http://127.0.0.1:4318', null],
      [{ ONTOS_MAPLE_INGEST_KEY: 'synthetic-key' }, 'https://maple-2629-8080.prg1.zerops.app', 'Bearer synthetic-key'],
    ] as const) {
      const { calls, send } = capture();
      yield* record.pipe(
        withRuntime(makeTelemetryLive('shell')),
        configured(values),
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
      expect(calls.map(({ url }) => url).toSorted()).toEqual(
        ['logs', 'metrics', 'traces'].map((signal) => `${destination}/v1/${signal}`),
      );
      for (const { body, headers } of calls) {
        expect(headers.get('authorization')).toBe(authorization);
        expect(body).not.toMatch(/canary|synthetic-key/u);
      }
    }
  }),
);

it.effect('keeps unsafe overrides on loopback without credentials and rejects invalid service names', () =>
  Effect.gen(function* safeDefaults() {
    const { calls, send } = capture();
    for (const values of [
      { ONTOS_MAPLE_ENDPOINT: endpoint },
      { ...settings, ONTOS_MAPLE_ENDPOINT: 'http://localhost:4318', OTEL_DEPLOYMENT_ENVIRONMENT: 'production' },
      { ...settings, ONTOS_MAPLE_INGEST_KEY: 'key\r\ncanary' },
      ...[
        '',
        '   ',
        'http://insecure.test',
        'http://localhost.example.test',
        'https://user:pass@example.test',
        'https://example.test?query',
        'https://example.test#hash',
        'file:///local',
      ].map((value) => ({ ...settings, ONTOS_MAPLE_ENDPOINT: value })),
    ]) {
      expect(yield* telemetryConfig.pipe(configured(values))).toEqual({ endpoint: 'http://127.0.0.1:4318' });
    }
    yield* record.pipe(
      withRuntime(makeTelemetryLive('bad.name')),
      configured(settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    expect(calls).toHaveLength(0);
    const local = yield* telemetryConfig.pipe(
      configured({ ...settings, ONTOS_MAPLE_ENDPOINT: 'http://127.0.0.1:4318/' }),
    );
    expect(local.endpoint).toBe('http://127.0.0.1:4318');
    expect(Redacted.isRedacted(local.key)).toBe(true);
  }),
);

it.live('reuses one exporter through provideMerge and flushes all three projected signals on scope close', () =>
  Effect.gen(function* nativeShutdown() {
    const { calls, send } = capture();
    const lines: string[] = [];
    const local = Logger.layer([Logger.make((entry) => lines.push(String(entry.message)))]);
    const telemetry = makeTelemetryLive('shell-super-app').pipe(Layer.provideMerge(local));
    const app = Layer.effectDiscard(record).pipe(Layer.provideMerge(telemetry));
    const result = yield* Effect.gen(function* handler() {
      expect(yield* Effect.serviceOption(HttpClient.HttpClient)).toEqual(Option.none());
      expect((yield* telemetryConfig).endpoint).toBe(endpoint);
      return yield* record;
    }).pipe(
      withRuntime(Layer.merge(app, telemetry)),
      configured(settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
      Effect.provideService(FetchHttpClient.RequestInit, { headers: { cookie: 'canary' }, redirect: 'follow' }),
    );
    expect(result).toBe('business result');
    expect(lines).toEqual(['ontos.request.completed', 'ontos.request.completed']);
    expect(calls.map(({ url }) => url).toSorted()).toEqual(
      ['logs', 'metrics', 'traces'].map((signal) => `${endpoint}/v1/${signal}`),
    );
    for (const { body, headers, redirect } of calls) {
      expect(redirect).toBe('error');
      expect(headers.get('authorization')).toBe('Bearer synthetic-key');
      expect(headers.get('content-type')).toBe('application/json');
      for (const name of ['cookie', 'content-encoding', 'traceparent', 'b3']) {
        expect(headers.has(name)).toBe(false);
      }
      expect(body).toContain('shell-super-app');
      expect(body).toContain('0123abcd');
      expect(body).not.toMatch(/canary|impostor|synthetic-key/u);
    }
    expect(calls.find(({ url }) => url.endsWith('/logs'))?.body.match(/ontos\.request\.completed/gu)).toHaveLength(2);
    expect(calls.find(({ url }) => url.endsWith('/traces'))?.body.match(/http\.server/gu)).toHaveLength(2);
    expect(calls.find(({ url }) => url.endsWith('/metrics'))?.body).toContain('http.server.request.count');
  }),
);

it.live('isolates metrics across two service scopes and the surrounding registry', () =>
  Effect.gen(function* isolatedRegistries() {
    const { calls, send } = capture();
    const run = (name: string, value: number) =>
      Metric.update(request, value).pipe(
        Effect.andThen(Metric.value(request)),
        withRuntime(makeTelemetryLive(name)),
        configured(settings),
        Effect.provideService(FetchHttpClient.Fetch, send),
      );
    const [first, second] = yield* Effect.all([run('first', 17), run('second', 42)], { concurrency: 2 });
    expect(first.count).toBe(17);
    expect(second.count).toBe(42);
    expect((yield* Metric.value(request)).count).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls.find(({ body }) => body.includes('first'))?.body).toMatch(/"as(?:Int|Double)":"?17/u);
    expect(calls.find(({ body }) => body.includes('second'))?.body).toMatch(/"as(?:Int|Double)":"?42/u);
  }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
);

const browserTrace = {
  resourceSpans: [
    {
      scopeSpans: [
        {
          spans: [
            {
              attributes: [{ key: 'secret', value: { stringValue: 'canary' } }],
              endTimeUnixNano: '1730000001000000000',
              kind: 1,
              name: 'ui.action',
              spanId: '0123456789abcdef',
              startTimeUnixNano: '1730000000000000000',
              traceId: '0123456789abcdef0123456789abcdef',
            },
          ],
        },
      ],
    },
  ],
};

it.effect('checks all local OTLP routes only when the runtime selects loopback', () =>
  Effect.gen(function* checkDevelopmentCollector() {
    const urls: string[] = [];
    const collector: typeof globalThis.fetch = (input) => {
      urls.push(new Request(input).url);
      return Promise.resolve(Response.json({}));
    };
    const mode = developmentCollectorMode.pipe(Effect.provideService(FetchHttpClient.Fetch, collector));
    expect(yield* mode.pipe(configured(settings))).toBe('configured');
    expect(urls).toHaveLength(0);
    for (const values of [{}, { ...settings, ONTOS_MAPLE_ENDPOINT: '' }, { ONTOS_MAPLE_INGEST_KEY: 'bad key' }]) {
      urls.length = 0;
      expect(yield* mode.pipe(configured(values))).toBe('reuse');
      expect(urls.toSorted()).toEqual(
        ['logs', 'metrics', 'traces'].map((signal) => `http://127.0.0.1:4318/v1/${signal}`),
      );
    }
  }),
);

it.effect('never sends projected records to a health-only listener', () =>
  Effect.gen(function* checkUnrelatedListener() {
    const requests: Request[] = [];
    const listener: typeof globalThis.fetch = (input, init) => {
      requests.push(new Request(input, init));
      return Promise.resolve(new Response('OK'));
    };
    const useListener = Effect.provideService(FetchHttpClient.Fetch, listener);
    expect(yield* developmentCollectorMode.pipe(configured({}), useListener)).toBe('local');
    expect(yield* postTelemetry('traces', browserTrace).pipe(configured({}), useListener)).toBe(false);
    expect(requests).toHaveLength(4);
    for (const probe of requests) {
      expect(probe.headers.has('authorization')).toBe(false);
      expect(probe.headers.has('traceparent')).toBe(false);
      expect(probe.redirect).toBe('error');
      expect(yield* Effect.promise(() => probe.text())).toBe('{}');
    }
  }),
);

it.effect('reprojects browser data and fails closed on redirects, HTTP errors or invalid acknowledgements', () =>
  Effect.gen(function* intake() {
    const { calls, send } = capture();
    const post = postTelemetry('traces', browserTrace).pipe(configured(settings), Effect.withSpan('intake'));
    expect(yield* post.pipe(Effect.provideService(FetchHttpClient.Fetch, send))).toBe(true);
    expect(
      yield* postTelemetry('traces', browserTrace).pipe(
        configured({}),
        Effect.provideService(FetchHttpClient.Fetch, send),
      ),
    ).toBe(true);
    expect(calls[1]?.url).toBe('http://127.0.0.1:4318/v1/traces');
    expect(calls[1]?.headers.has('authorization')).toBe(false);
    expect(
      yield* postTelemetry('traces', {}).pipe(configured(settings), Effect.provideService(FetchHttpClient.Fetch, send)),
    ).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body).toContain('browser');
    expect(calls[0]?.body).not.toContain('canary');
    expect(calls[0]?.headers.has('traceparent')).toBe(false);
    expect(calls[0]?.redirect).toBe('error');
    for (const response of [
      Response.redirect('https://other.example.test/', 307),
      new Response('canary', { status: 401 }),
      new Response('canary', { status: 503 }),
      new Response('not json'),
      new Response('{"error":"canary"}'),
      new Response(`${' '.repeat(65_536)}{}`),
      new Response('{"partialSuccess":{"rejectedSpans":"1","errorMessage":"canary"}}'),
    ]) {
      expect(yield* post.pipe(Effect.provideService(FetchHttpClient.Fetch, () => Promise.resolve(response)))).toBe(
        false,
      );
    }
  }),
);

it.effect('accepts a slow collector acknowledgement after two seconds without retrying the browser batch', () =>
  Effect.gen(function* slowAcknowledgement() {
    const reply = Promise.withResolvers<Response>();
    let sends = 0;
    const task = yield* postTelemetry('traces', browserTrace).pipe(
      configured({ ONTOS_MAPLE_INGEST_KEY: 'synthetic-key' }),
      Effect.provideService(FetchHttpClient.Fetch, () => {
        sends += 1;
        return reply.promise;
      }),
      Effect.forkChild,
    );
    yield* TestClock.adjust('3 seconds');
    expect(sends).toBe(1);
    expect(task.pollUnsafe()).toBeUndefined();
    reply.resolve(new Response('{}'));
    expect(yield* Fiber.join(task)).toBe(true);
    expect(sends).toBe(1);
  }),
);

it.effect('bounds pending logs, counts overflow and interrupts a stalled exporter during shutdown', () =>
  Effect.gen(function* pressure() {
    yield* TestClock.setTime(1_730_000_000_000);
    const pending = Promise.withResolvers<Response>();
    const signals: AbortSignal[] = [];
    const send: typeof globalThis.fetch = (_input, init) => {
      if (init?.signal !== undefined && init.signal !== null) {
        signals.push(init.signal);
      }
      return pending.promise;
    };
    const telemetry = makeTelemetryLive('worker').pipe(Layer.provideMerge(Logger.layer([])));
    const task = Effect.gen(function* burst() {
      yield* Effect.replicateEffect(Effect.logInfo('ontos.request.completed'), 1300, { concurrency: 1, discard: true });
      const dropped = yield* Metric.value(Metric.counter('ontos.telemetry.dropped', { incremental: true }));
      expect(dropped.count).toBe(20);
      return 'finished';
    }).pipe(
      withRuntime(telemetry),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
      configured(settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    const fiber = yield* task.pipe(Effect.forkChild);
    yield* TestClock.adjust('6 seconds');
    expect(yield* Fiber.join(fiber)).toBe('finished');
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  }),
);

it.effect('counts a rejected batch locally, avoids retry storms and recovers after the native cooldown', () =>
  Effect.gen(function* recovery() {
    yield* TestClock.setTime(1_730_000_000_000);
    const lines: string[] = [];
    let attempts = 0;
    const send: typeof globalThis.fetch = (input) => {
      if (new Request(input).url.endsWith('/logs')) {
        attempts += 1;
        if (attempts === 1) {
          return Promise.resolve(new Response('canary', { headers: { 'Retry-After': '86400' }, status: 429 }));
        }
      }
      return Promise.resolve(new Response('{}'));
    };
    const local = Logger.layer([Logger.make((entry) => lines.push(String(entry.message)))]);
    const telemetry = makeTelemetryLive('shell').pipe(Layer.provideMerge(local));
    yield* Effect.gen(function* recover() {
      yield* Effect.logInfo('ontos.request.completed');
      yield* TestClock.adjust('3 seconds');
      expect(attempts).toBe(1);
      const failures = yield* Metric.value(Metric.counter('ontos.telemetry.export.failures', { incremental: true }));
      expect(failures.count).toBe(1);
      yield* TestClock.adjust('60 seconds');
      yield* Effect.logInfo('ontos.request.completed');
    }).pipe(
      withRuntime(telemetry),
      Effect.provideService(References.MinimumLogLevel, 'Info'),
      configured(settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    expect(attempts).toBe(2);
    expect(lines).toEqual(['ontos.request.completed', 'ontos.request.completed']);
  }),
);
