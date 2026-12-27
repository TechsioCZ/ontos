import {
  Cause,
  ConfigProvider,
  Context,
  Effect,
  Layer,
  Logger,
  Metric,
  References,
  Schema,
  Stream,
  Tracer,
} from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpMiddleware, HttpRouter, HttpServerResponse } from 'effect/http';

import { observeOperation } from '../../src/actions/operation-telemetry.ts';
import { databaseTracer } from '../../src/db/database-telemetry.ts';
import { requestTelemetryMiddleware } from '../../src/observability/request-telemetry.ts';

const fixture = (settings: Record<string, string> = {}) => {
  const events: { readonly outcome: unknown; readonly serialized: string; readonly status: unknown }[] = [];
  const metricContext = Context.make(Metric.MetricRegistry, new Map());
  const metrics = () => Metric.snapshotUnsafe(metricContext);
  const capture = Logger.make((entry) => {
    if (Array.isArray(entry.message) && entry.message.includes('ontos.request.completed')) {
      const annotations = entry.fiber.getRef(References.CurrentLogAnnotations);
      events.push({
        outcome: annotations['ontos.outcome'],
        serialized: JSON.stringify(annotations),
        status: annotations['http.response.status_code'],
      });
    }
  });
  const config = ConfigProvider.layer(ConfigProvider.fromUnknown(settings));
  const statement = Effect.yieldNow.pipe(
    Effect.withSpan('private database target', {
      attributes: { 'db.system.name': 'postgresql', 'effect.sql.method': 'execute' },
      kind: 'client',
    }),
  );
  const read = observeOperation(
    { isCoreFailure: () => false, key: 'test.people.read', kind: 'read', module: 'test.people' },
    () => Effect.all([statement, statement], { concurrency: 2 }).pipe(Effect.as(HttpServerResponse.empty())),
  );
  const handler = HttpRouter.toWebHandler(
    Layer.mergeAll(
      requestTelemetryMiddleware,
      Layer.succeed(Tracer.Tracer, databaseTracer(Tracer.nativeTracer, new Map())),
      HttpRouter.add('GET', '/people/:id', read),
      HttpRouter.add(
        'GET',
        '/ok',
        Effect.succeed(HttpServerResponse.text('original body')).pipe(Effect.annotateLogs('raw', 'secret')),
      ),
      Layer.succeed(HttpMiddleware.TracerDisabledWhen, (request) => request.url === '/telemetry/enabled'),
      HttpRouter.add('POST', '/telemetry/enabled', HttpServerResponse.empty({ status: 204 })),
      HttpRouter.add('GET', '/denied', HttpServerResponse.empty({ status: 403 })),
      HttpRouter.add('GET', '/failure', Effect.fail('secret failure')),
      HttpRouter.add('GET', '/defect', Effect.die('secret defect')),
      HttpRouter.add('GET', '/interrupt', Effect.interrupt),
      HttpRouter.add(
        'GET',
        '/mixed',
        Effect.failCause(
          Cause.fail('secret failure').pipe(
            Cause.combine(Cause.die('secret defect')),
            Cause.combine(Cause.interrupt()),
          ),
        ),
      ),
      HttpRouter.add('GET', '/stream', HttpServerResponse.stream(Stream.make(new Uint8Array([65])))),
      HttpRouter.add('GET', '/pending-stream', Effect.never.pipe(Stream.fromEffect, HttpServerResponse.stream)),
      config,
      Layer.succeedContext(metricContext),
      Layer.succeed(Metric.CurrentMetricAttributes, { private: 'private' }),
      Logger.layer([capture]),
    ),
  );
  return { ...handler, events, metrics };
};

describe('request telemetry middleware', () => {
  it.effect('records one safe completion per response or cause without exporter settings', () =>
    Effect.gen(function* recordCompletions() {
      const { dispose, events, handler, metrics } = fixture();
      const send = (path: string) => Effect.promise(() => handler(new Request(`https://example.invalid${path}`)));
      try {
        const response = yield* send('/ok?secret=private');
        expect(yield* Effect.promise(() => response.text())).toBe('original body');
        const denied = yield* send('/denied');
        expect(denied.status).toBe(403);
        yield* send('/failure');
        yield* send('/defect');
        yield* send('/interrupt');
        yield* send('/mixed');
        const mixed = events.at(-1);
        expect(mixed?.serialized).toContain('"ontos.cause.failures":1');
        expect(mixed?.serialized).toContain('"ontos.cause.defects":1');
        expect(mixed?.serialized).toContain('"ontos.cause.interruptions":1');
        const missing = yield* send('/no-route');
        expect(missing.status).toBe(404);
        expect(events.map((event) => event.outcome)).toEqual([
          'success',
          'client_error',
          'failure',
          'defect',
          'interrupted',
          'defect',
          'failure',
        ]);
        expect(events.at(-1)?.status).toBe(404);
        expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(events)).not.toMatch(
          /secret|private|no-route/u,
        );
        const snapshot = metrics();
        expect(yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(snapshot)).not.toMatch(
          /secret|private|no-route/u,
        );
        expect(snapshot.filter(({ id }) => id === 'http.server.request.count')).toHaveLength(6);
        expect(snapshot.filter(({ id }) => id === 'http.server.request.duration')).toHaveLength(6);
        expect(snapshot.filter(({ id }) => id === 'http.server.active_requests')).toMatchObject([
          { state: { value: 0 } },
        ]);
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
  );

  it.effect('keeps parallel SQL calls, governed operations and the route template local to each request', () =>
    Effect.gen(function* verifySummaries() {
      const { dispose, events, handler } = fixture();
      try {
        yield* Effect.forEach(
          ['/people/private-person?search=secret', '/denied'],
          (path) => Effect.promise(() => handler(new Request(`https://example.invalid${path}`))),
          { concurrency: 2 },
        );
        expect(events).toHaveLength(2);
        const read = events.find((entry) => entry.status === 204)?.serialized;
        const denied = events.find((entry) => entry.status === 403)?.serialized;
        expect(read).toContain('"http.route":"/people/:id"');
        expect(read).toContain('"ontos.operation":"test.people.read"');
        expect(read).toContain('"ontos.operation.outcome":"success"');
        expect(read).toContain('"ontos.db.calls":2');
        expect(read).not.toMatch(/secret|private/u);
        expect(denied).toContain('"ontos.db.calls":0');
        expect(denied).toContain('"ontos.operation.count":0');
        expect(denied).not.toContain('test.people');
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
  );

  it.effect('preserves the streamed body and reports completion once', () =>
    Effect.gen(function* readStream() {
      const { dispose, events, handler } = fixture();
      try {
        const response = yield* Effect.promise(() => handler(new Request('https://example.invalid/stream')));
        expect(yield* Effect.promise(() => response.text())).toBe('A');
        expect(events).toHaveLength(1);
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
  );

  it.effect('reports a canceled body as interrupted after sending its status', () =>
    Effect.gen(function* cancelStream() {
      const { dispose, events, handler } = fixture();
      try {
        const response = yield* Effect.promise(() => handler(new Request('https://example.invalid/pending-stream')));
        expect(events).toHaveLength(0);
        const { body } = response;
        if (body !== null) {
          yield* Effect.promise(() => body.cancel());
        }
        expect(events).toMatchObject([{ outcome: 'interrupted', status: 200 }]);
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
  );

  it.effect('respects the router tracing exclusion for telemetry intake', () =>
    Effect.gen(function* skipIntake() {
      const { dispose, events, handler, metrics } = fixture();
      try {
        const response = yield* Effect.promise(() =>
          handler(new Request('https://example.invalid/telemetry/enabled', { method: 'POST' })),
        );
        expect(response.status).toBe(204);
        expect(events).toHaveLength(0);
        expect(metrics()).toHaveLength(0);
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
  );

  it.effect('isolates request observation from invalid exporter settings', () =>
    Effect.gen(function* recordWithoutExporter() {
      const { dispose, events, handler, metrics } = fixture({ ONTOS_MAPLE_ENDPOINT: 'invalid' });
      try {
        const response = yield* Effect.promise(() => handler(new Request('https://example.invalid/ok')));
        expect(response.status).toBe(200);
        expect(events).toMatchObject([{ outcome: 'success', status: 200 }]);
        expect(metrics().filter(({ id }) => id === 'http.server.request.count')).toHaveLength(1);
      } finally {
        yield* Effect.promise(dispose);
      }
    }),
  );
});
