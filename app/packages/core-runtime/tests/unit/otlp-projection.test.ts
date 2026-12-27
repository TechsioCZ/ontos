import { Context, Effect, Layer, Logger, Metric, Predicate, Schema, Tracer } from 'effect';
import { HttpBody } from 'effect/http';
import { OtlpLogger, OtlpMetrics, OtlpResource, OtlpSerialization, OtlpTracer } from 'effect/observability';
import { expect, it } from 'effect-rstest';

import { projectOtlp, safeOtlpSerialization } from '../../src/observability/otlp-projection.ts';

const canary = 'private-canary';
const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
const spanId = '00f067aa0ba902b7';
const parentSpanId = '00f067aa0ba902b8';
const startTimeUnixNano = '1730000000000000000';
const timeUnixNano = '1730000000100000000';
const field = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const resource = OtlpResource.make({
  attributes: { 'deployment.environment.name': 'stage', 'host.name': canary, 'service.namespace': canary },
  serviceName: 'shell-super-app',
  serviceVersion: '123abcd',
});
const scope = { attributes: [field('ontos.outcome', canary)], name: canary, version: canary };
const serializer = Layer.build(safeOtlpSerialization).pipe(
  Effect.map(Context.get(OtlpSerialization.OtlpSerialization)),
  Effect.scoped,
);
const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const wire = (body: HttpBody.HttpBody) => {
  expect(body).toBeInstanceOf(HttpBody.Uint8Array);
  if (!Predicate.isTagged(body, 'Uint8Array')) {
    return null;
  }
  expect(body.contentType).toBe('application/json');
  const text = new TextDecoder().decode(body.body);
  expect(text).not.toContain(canary);
  expect(text).not.toMatch(
    /SELECT|Bearer|exception\.|stacktrace|schemaUrl|traceState|url\.full|db\.query\.text|cookie|bytesValue|kvlistValue|exemplars/u,
  );
  return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(text);
};

it.effect(
  'projects native URL and SQL spans, preserving parentage, status code, timing and safe links on the wire',
  () =>
    Effect.gen(function* inspectSpans() {
      const encode = yield* serializer;
      const attributes = [
        field('db.query.text', `SELECT '${canary}'`),
        field('db.system.name', 'postgresql'),
        field('effect.sql.method', 'execute'),
        field('ontos.outcome', canary),
        field('http.request.method', 'GET'),
        field('url.full', `https://example.test/?q=${canary}`),
        field('http.route', `/customer/${canary}`),
        { key: 'ontos.db.calls', value: { intValue: '1234567890123456789' } },
        { key: 'ontos.retry.count', value: { doubleValue: Number.POSITIVE_INFINITY } },
      ];
      const db = {
        attributes,
        droppedAttributesCount: 0,
        droppedEventsCount: 0,
        droppedLinksCount: 0,
        endTimeUnixNano: timeUnixNano,
        events: ['exception', canary, 'ontos.job.completed'].map((name) => ({
          attributes: [field('exception.message', canary)],
          droppedAttributesCount: 0,
          name,
          timeUnixNano,
        })),
        flags: 1,
        kind: 3,
        links: [{ attributes, droppedAttributesCount: 0, spanId: parentSpanId, traceId, traceState: canary }],
        name: canary,
        parentSpanId,
        spanId,
        startTimeUnixNano,
        status: { code: 2, message: canary } as const,
        traceId,
        traceState: canary,
      };
      const http = {
        ...db,
        kind: 2,
        name: `GET /customer/${canary}`,
        parentSpanId: '0123456789abcdef',
        spanId: parentSpanId,
      };
      const body = encode.traces({
        resourceSpans: [{ resource, schemaUrl: canary, scopeSpans: [{ schemaUrl: canary, scope, spans: [http, db] }] }],
      });
      expect(wire(body)).toMatchObject({
        resourceSpans: [
          {
            resource: {
              attributes: [
                field('deployment.environment.name', 'stage'),
                field('service.name', 'shell-super-app'),
                field('service.version', '123abcd'),
              ],
            },
            scopeSpans: [
              {
                scope: { name: 'effect' },
                spans: [
                  { attributes: [field('http.request.method', 'GET')], kind: 2, name: 'http.server' },
                  {
                    attributes: [field('db.system.name', 'postgresql'), field('effect.sql.method', 'execute')],
                    endTimeUnixNano: timeUnixNano,
                    events: [{ attributes: [], name: 'ontos.job.completed', timeUnixNano }],
                    flags: 1,
                    kind: 3,
                    links: [{ spanId: parentSpanId, traceId }],
                    name: 'postgres',
                    parentSpanId,
                    spanId,
                    startTimeUnixNano,
                    status: { code: 2 },
                    traceId,
                  },
                ],
              },
            ],
          },
        ],
      });
    }),
);

it.effect('keeps a native correlated completion and drops free text, nested annotations, and exception details', () =>
  Effect.gen(function* inspectLogs() {
    const encode = yield* serializer;
    const spans: OtlpTracer.OtlpSpan[] = [];
    const logRecords: OtlpLogger.LogRecord[] = [];
    const tracer = OtlpTracer.makeWith({
      onEnd: (ended) => {
        spans.push(ended);
      },
    });
    const capture = Logger.map(OtlpLogger.format(), (record) => logRecords.push(record));
    yield* Effect.logInfo('ontos.request.completed').pipe(
      Effect.annotateLogs({
        cookie: canary,
        'http.request.method': { secret: canary },
        'ontos.duration_ms': 47.2,
        'ontos.operation': canary,
        'ontos.outcome': 'success',
        'ontos.schema.version': 1,
      }),
      Effect.andThen(Effect.logInfo({ nested: [canary] })),
      Effect.andThen(Effect.logError(`Bearer ${canary}`)),
      Effect.andThen(Effect.die(canary)),
      Effect.withSpan('http.server', { kind: 'server' }),
      Effect.exit,
      Effect.provideService(Tracer.Tracer, tracer),
      Effect.provideService(Logger.CurrentLoggers, new Set([capture])),
    );
    const [ended] = spans;
    expect(ended?.traceId).toHaveLength(32);
    expect(wire(encode.traces({ resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] }))).toMatchObject({
      resourceSpans: [{ scopeSpans: [{ spans: [{ status: { code: 2 } }] }] }],
    });
    expect(wire(encode.logs({ resourceLogs: [{ resource, scopeLogs: [{ logRecords, scope }] }] }))).toMatchObject({
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  attributes: expect.arrayContaining([
                    field('ontos.outcome', 'success'),
                    { key: 'ontos.duration_ms', value: { doubleValue: 47.2 } },
                    { key: 'ontos.schema.version', value: { intValue: 1 } },
                  ]),
                  body: { stringValue: 'ontos.request.completed' },
                  severityNumber: 9,
                  severityText: 'INFO',
                  spanId: ended?.spanId,
                  traceId: ended?.traceId,
                },
              ],
            },
          ],
        },
      ],
    });
  }),
);

it.effect(
  'preserves actual Effect sums, gauges and histogram seconds while stripping labels, units and exemplars',
  () =>
    Effect.gen(function* inspectMetrics() {
      const encode = yield* serializer;
      const labels = { 'http.request.method': 'POST', 'ontos.outcome': canary, traceId, unit: canary };
      const duration = Metric.histogram('http.server.request.duration', {
        boundaries: Metric.boundariesFromIterable([0.01, 0.1]),
        description: canary,
      });
      yield* duration.pipe(Metric.withAttributes(labels), Metric.update(0.047));
      yield* Metric.counter('http.server.request.count', { incremental: true }).pipe(
        Metric.withAttributes(labels),
        Metric.update(4),
      );
      yield* Metric.update(Metric.gauge('http.server.active_requests'), 2);
      yield* Metric.update(Metric.counter(canary), 3);
      const metrics = yield* OtlpMetrics.snapshot({ startTime: 0n });
      const bytes = encode.metrics({ resourceMetrics: [{ resource, scopeMetrics: [{ metrics, scope }] }] });
      const projected = wire(bytes);
      expect(json(projected)).not.toContain(traceId);
      expect(projected).toMatchObject({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    histogram: {
                      aggregationTemporality: 2,
                      dataPoints: [
                        {
                          attributes: [field('http.request.method', 'POST')],
                          bucketCounts: [0, 1, 0],
                          count: 1,
                          explicitBounds: [0.01, 0.1],
                          max: 0.047,
                          min: 0.047,
                          sum: 0.047,
                        },
                      ],
                    },
                    name: 'http.server.request.duration',
                    unit: 's',
                  },
                  {
                    name: 'http.server.request.count',
                    sum: { aggregationTemporality: 2, dataPoints: [{ asDouble: 4 }], isMonotonic: true },
                  },
                  { gauge: { dataPoints: [{ asDouble: 2 }] }, name: 'http.server.active_requests' },
                ],
              },
            ],
          },
        ],
      });
    }).pipe(Effect.provideService(Metric.MetricRegistry, new Map())),
);

it.effect('serializes only registered database dimensions and isolates browser-originated metrics', () =>
  Effect.gen(function* inspectDatabaseCounter() {
    const encode = yield* serializer;
    const method = field('effect.sql.method', 'execute');
    const nested = { key: 'secret', value: { arrayValue: { values: [{ stringValue: canary }] } } };
    const point = {
      asInt: '4',
      attributes: [method, field('db.operation.name', canary), nested],
      exemplars: [{ asDouble: 1, filteredAttributes: [nested], spanId, timeUnixNano, traceId }],
      timeUnixNano,
    };
    const database: OtlpMetrics.OtlpMetric = {
      description: canary,
      name: 'db.client.operation.count',
      sum: { aggregationTemporality: 2, dataPoints: [point], isMonotonic: true },
      unit: canary,
    };
    const scopeMetrics = [{ metrics: [database], scope }];
    const native = wire(encode.metrics({ resourceMetrics: [{ resource, scopeMetrics }] }));
    const sum = {
      aggregationTemporality: 2,
      dataPoints: [{ asInt: '4', attributes: [method], timeUnixNano }],
      isMonotonic: true,
    };
    expect(native).toMatchObject({
      resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: database.name, sum, unit: '{operation}' }] }] }],
    });
    const page = OtlpResource.make({ serviceName: 'browser' });
    expect(wire(encode.metrics({ resourceMetrics: [{ resource: page, scopeMetrics }] }))).toEqual({
      resourceMetrics: [],
    });
  }),
);

const ui = {
  endTimeUnixNano: timeUnixNano,
  kind: 1,
  name: 'ui.action',
  parentSpanId,
  spanId,
  startTimeUnixNano,
  traceId,
};
const traces = (...spans: readonly unknown[]) => ({ resourceSpans: [{ resource, scopeSpans: [{ scope, spans }] }] });
const logs = (...logRecords: readonly unknown[]) => ({
  resourceLogs: [{ resource, scopeLogs: [{ logRecords, scope }] }],
});
const metrics = (...series: readonly unknown[]) => ({
  resourceMetrics: [{ resource, scopeMetrics: [{ metrics: series, scope }] }],
});

it.effect(
  'rebuilds browser records at each trust boundary, with a fixed identity and no server events or nested values',
  () =>
    Effect.sync(() => {
      const fields = [
        { key: 'ontos.duration_ms', value: { kvlistValue: { values: [field('secret', canary)] } } },
        { key: 'ontos.schema.version', value: { bytesValue: canary, intValue: 1 } },
        field('ontos.outcome', 'success'),
        field('ontos.outcome', 'failure'),
        field('ontos.operation', 'demo.crm.api.records'),
        field('__proto__', canary),
      ];
      const record = {
        attributes: fields,
        body: { arrayValue: { values: [{ stringValue: canary }] }, stringValue: 'ontos.ui.completed' },
        severityText: canary,
        spanId,
        timeUnixNano,
        traceId,
      };
      const browserLog = projectOtlp(
        'logs',
        logs(record, { ...record, body: { stringValue: 'ontos.request.completed' } }),
      );
      const browserTrace = projectOtlp(
        'traces',
        traces(
          {
            ...ui,
            attributes: fields,
            links: [{ spanId, traceId }],
            status: { code: 1, message: canary },
            toJSON: () => canary,
          },
          { ...ui, name: 'postgres' },
        ),
        'browser',
      );
      for (const result of [browserTrace, browserLog]) {
        const text = json(result);
        expect(text).toContain('"browser"');
        expect(text).not.toMatch(
          /shell-super-app|private-canary|postgres|request.completed|demo.crm|success|failure|links":\[\{|stage|123abcd/u,
        );
      }
      expect(browserLog).toMatchObject({
        resourceLogs: [
          { scopeLogs: [{ logRecords: [{ body: { stringValue: 'ontos.ui.completed' }, spanId, traceId }] }] },
        ],
      });
      expect(projectOtlp('traces', browserTrace)).toEqual(browserTrace);
      expect(browserTrace).toMatchObject({ resourceSpans: [{ scopeSpans: [{ spans: [ui] }] }] });
      expect(projectOtlp('traces', traces(ui), 'invalid.name')).toEqual({ resourceSpans: [] });
    }),
);

it.effect('rejects hostile shapes, invalid trace context, reversed times and oversized batches without throwing', () =>
  Effect.sync(() => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const payload of [
      revoked.proxy,
      undefined,
      null,
      1n,
      canary,
      { resourceSpans: 'bad' },
      traces(null, {}, [ui]),
      traces(...Array.from({ length: 33 }, () => ui)),
    ]) {
      expect(projectOtlp('traces', payload)).toEqual({ resourceSpans: [] });
    }
    for (const bad of [
      { traceId: '0'.repeat(32) },
      { spanId: '0'.repeat(16) },
      { parentSpanId: spanId },
      { kind: 6 },
      { startTimeUnixNano: '0' },
      { endTimeUnixNano: '1' },
      { endTimeUnixNano: '9'.repeat(1000) },
      { name: 'constructor' },
    ]) {
      expect(projectOtlp('traces', traces({ ...ui, ...bad }))).toEqual({ resourceSpans: [] });
    }
    expect(projectOtlp('logs', logs({ body: { stringValue: 'ontos.ui.completed' }, spanId, timeUnixNano }))).toEqual({
      resourceLogs: [],
    });
  }),
);

it.effect(
  'validates browser aggregates and removes exemplars, ambiguous values, malformed buckets and server metrics',
  () =>
    Effect.sync(() => {
      const attributes = [field('ontos.ui.error', 'script'), field('key', canary)];
      const sample = {
        asInt: '2',
        attributes,
        exemplars: [{ filteredAttributes: [field('foo', canary)], traceId }],
        timeUnixNano,
      };
      const sum = {
        aggregationTemporality: 1,
        dataPoints: [sample, { ...sample, asDouble: 1 }, { ...sample, asInt: canary }],
        isMonotonic: true,
      };
      const point = { bucketCounts: ['1', '1'], count: '2', explicitBounds: [0.5], sum: 1, timeUnixNano };
      const histogram = {
        aggregationTemporality: 2,
        dataPoints: [
          point,
          { ...point, sum: Infinity },
          { ...point, count: 4 },
          { ...point, explicitBounds: [canary] },
          { ...point, bucketCounts: [1, 0, 1], explicitBounds: [2, 1] },
        ],
      };
      const result = projectOtlp(
        'metrics',
        metrics(
          { description: canary, name: 'browser.errors', sum, unit: canary },
          { histogram, name: 'browser.lcp' },
          { name: 'browser.lcp', sum },
          { name: 'ontos.job.attempts', sum },
        ),
      );
      expect(json(result)).not.toMatch(/private-canary|exemplars|traceId|ontos.job/u);
      expect(result).toMatchObject({
        resourceMetrics: [
          {
            scopeMetrics: [
              {
                metrics: [
                  {
                    name: 'browser.errors',
                    sum: {
                      aggregationTemporality: 1,
                      dataPoints: [{ asInt: '2', attributes: [field('ontos.ui.error', 'script')] }],
                      isMonotonic: true,
                    },
                  },
                  { histogram: { dataPoints: [point] }, name: 'browser.lcp', unit: 's' },
                ],
              },
            ],
          },
        ],
      });
      expect(projectOtlp('metrics', result)).toEqual(result);
    }),
);

it.effect('reports valid rejected counts without copying collector error text into exporter diagnostics', () =>
  Effect.gen(function* inspectAck() {
    const encode = yield* serializer;
    const ack = (text: string) => encode.partialSuccess?.(new TextEncoder().encode(text));
    for (const key of ['rejectedSpans', 'rejectedDataPoints', 'rejectedLogRecords']) {
      expect(ack(json({ partialSuccess: { errorMessage: canary, [key]: '3' } }))).toEqual({
        message: '',
        rejected: 3,
      });
    }
    for (const malformed of [
      canary,
      '{}',
      '{"partialSuccess":{"rejectedSpans":-1}}',
      '{"partialSuccess":{"rejectedSpans":"Infinity"}}',
    ]) {
      expect(ack(malformed)).toEqual({ message: '', rejected: 0 });
    }
  }),
);
