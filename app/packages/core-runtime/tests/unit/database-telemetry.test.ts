import { sql } from 'drizzle-orm';
import { Cause, ConfigProvider, Context, Effect, Exit, Layer, Metric, Redacted, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { TestClock } from 'effect/testing';
import { OtlpTracer } from 'effect/observability';
import { Statement } from 'effect/sql';
import { ConnectionError, SqlError } from 'effect/sql/SqlError';

import { databaseTracer } from '../../src/db/database-telemetry.ts';
import { withPostgresSessionAdvisoryLock } from '../../src/db/session-advisory-lock.ts';
import { makeTelemetryLive } from '../../src/observability/telemetry.ts';
import { makeTestDatabase } from '../support/database.ts';
import { serveScriptedPostgres } from '../support/native-postgres-wire.ts';

const recording = (ratio = 1) => {
  const spans: OtlpTracer.OtlpSpan[] = [];
  const registry: Metric.MetricRegistry = new Map();
  const delegate = OtlpTracer.makeWith({
    onEnd: (span) => {
      spans.push(span);
    },
    sampler: { ratio },
  });
  const tracer = databaseTracer(delegate, registry);
  const metrics = () => Metric.snapshotUnsafe(Context.make(Metric.MetricRegistry, registry));
  const count = (id: string, outcome?: string) =>
    metrics()
      .filter(
        (metric) => metric.id === id && (outcome === undefined || metric.attributes?.['ontos.outcome'] === outcome),
      )
      .reduce((sum, { state }) => sum + ('count' in state ? Number(state.count) : 0), 0);
  return { count, metrics, spans, tracer };
};

it.effect('counts executed Drizzle statements, stream and batch once and keeps transaction controls separate', () =>
  Effect.gen(function* verifyAttempts() {
    const { count, spans, tracer } = recording();
    const calls: string[] = [];
    const db = yield* makeTestDatabase((text) => {
      calls.push(text);
      return Effect.succeed([{ value: 1 }, { value: 2 }]);
    });
    const client = db.$client;
    const prepared = client.unsafe('select 1');
    expect(calls).toHaveLength(0);
    yield* db
      .transaction((tx) =>
        Effect.gen(function* executeStatements() {
          yield* tx.execute(sql`select ${'private-bind'}`);
          yield* client.batch([prepared, prepared]);
          yield* client.batch([]);
          yield* Stream.runDrain(prepared.stream);
        }),
      )
      .pipe(Effect.withTracer(tracer), Effect.provideService(Statement.SpanPropagationEnabled, true));

    expect(calls).toHaveLength(6);
    expect(calls[0]).toBe('BEGIN');
    expect(calls.at(-1)).toBe('COMMIT');
    const transaction = spans.find((span) => span.name === 'sql.transaction');
    expect(transaction).toBeDefined();
    const attempts = spans.filter((span) => span.kind === 3);
    expect(attempts).toHaveLength(5);
    for (const attempt of attempts) {
      expect(attempt.parentSpanId).toBe(transaction?.spanId);
      expect(attempt.traceId).toBe(transaction?.traceId);
    }
    expect(count('db.client.operation.count')).toBe(3);
    expect(count('db.client.operation.duration')).toBe(3);
    expect(count('db.client.transaction.count')).toBe(1);
    expect(count('db.client.transaction.duration')).toBe(1);
    expect(count('db.client.transaction.control.count')).toBe(2);
    expect(count('db.client.transaction.control.duration')).toBe(2);
  }),
);

it.live('keeps rollback and typed failure while removing query, bind and driver details from serialized spans', () =>
  Effect.gen(function* verifyRedaction() {
    const payloads: string[] = [];
    const send: typeof globalThis.fetch = (_, init) => {
      if (ArrayBuffer.isView(init?.body)) {
        payloads.push(new TextDecoder().decode(init.body));
      }
      return Promise.resolve(new Response('{}'));
    };
    const settings = ConfigProvider.fromUnknown({
      ONTOS_MAPLE_ENDPOINT: 'https://collector.example.test',
      ONTOS_MAPLE_INGEST_KEY: 'private-key',
      OTEL_DEPLOYMENT_ENVIRONMENT: 'test',
    });
    const failure = new SqlError({ reason: new ConnectionError({ cause: 'private-cause', message: 'private-error' }) });
    const calls: string[] = [];
    const db = yield* makeTestDatabase((text) => {
      calls.push(text);
      return text.startsWith('select') ? Effect.fail(failure) : Effect.succeed([]);
    });
    const { $client: client } = db;
    const operation = client.withTransaction(client.unsafe("select 'private-sql', $1", ['private-bind']));
    const result = yield* Layer.build(makeTelemetryLive('test-db')).pipe(
      Effect.flatMap((context) => operation.pipe(Effect.provideContext(context), Effect.flip)),
      Effect.scoped,
      Effect.provideService(ConfigProvider.ConfigProvider, settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    expect(result).toBe(failure);
    expect(calls.at(-1)).toBe('ROLLBACK');
    const json = payloads.join('');
    expect(json).toContain('db.client.operation.count');
    expect(json).toContain('db.client.transaction.duration');
    expect(json).toContain('db.client.transaction.control.count');
    expect(json).toContain('db.client.connection.wait_time');
    expect(json).toContain('"name":"postgres"');
    expect(json).toContain('sql.transaction');
    expect(json).toContain('ROLLBACK');
    expect(json).not.toContain('private-');
    expect(json).not.toContain('db.query.text');
    expect(json).not.toContain('exception.');
  }),
);

it.effect('a retried savepoint counts both attempts without changing the enclosing transaction', () =>
  Effect.gen(function* verifyRetry() {
    const { count, metrics, spans, tracer } = recording();
    const failure = new SqlError({ reason: new ConnectionError({ cause: 'synthetic refusal' }) });
    let attempts = 0;
    const db = yield* makeTestDatabase((text) => {
      if (text.startsWith('select')) {
        attempts += 1;
        if (attempts === 1) {
          return TestClock.adjust('25 millis').pipe(Effect.andThen(Effect.fail(failure)));
        }
      }
      return Effect.succeed([]);
    });
    const { $client: client } = db;
    const nested = client.withTransaction(client.unsafe('select 1')).pipe(Effect.retry({ times: 1 }));
    yield* client.withTransaction(nested).pipe(Effect.withTracer(tracer));
    expect(attempts).toBe(2);
    expect(count('db.client.operation.count')).toBe(attempts);
    expect(count('db.client.operation.count', 'failure')).toBe(1);
    const failed = metrics().find(
      (metric) => metric.id === 'db.client.operation.duration' && metric.attributes?.['ontos.outcome'] === 'failure',
    );
    expect(failed?.state).toMatchObject({ count: 1, sum: 0.025 });
    expect(count('db.client.transaction.count', 'success')).toBe(2);
    expect(count('db.client.transaction.count', 'failure')).toBe(1);
    const controls = spans.flatMap((span) =>
      span.attributes.filter(({ key }) => key === 'db.operation.name').map(({ value }) => value.stringValue),
    );
    expect(controls).toStrictEqual([
      'BEGIN',
      'SAVEPOINT',
      'ROLLBACK TO SAVEPOINT',
      'RELEASE SAVEPOINT',
      'SAVEPOINT',
      'RELEASE SAVEPOINT',
      'COMMIT',
    ]);
    expect(count('db.client.transaction.control.count')).toBe(controls.length);
  }),
);

it.effect('unsampled attempts preserve interruption, roll back and ignore untrusted tags', () =>
  Effect.gen(function* verifyInterruption() {
    const { count, metrics, spans, tracer } = recording(0);
    const calls: string[] = [];
    const db = yield* makeTestDatabase((text) => {
      calls.push(text);
      return text.startsWith('select') ? Effect.interrupt : Effect.succeed([]);
    });
    const { $client: client } = db;
    const result = yield* Effect.gen(function* runInterrupted() {
      yield* Effect.void.pipe(
        Effect.withSpan('postgres', {
          attributes: { 'db.system.name': 'postgresql', 'effect.sql.method': 'private-tag' },
          kind: 'client',
        }),
      );
      return yield* Effect.exit(client.withTransaction(client.unsafe('select 1')));
    }).pipe(Effect.withTracer(tracer), Effect.provideService(Metric.CurrentMetricAttributes, { user: 'private-id' }));
    expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
    expect(calls).toStrictEqual(['BEGIN', 'select 1', 'ROLLBACK']);
    expect(spans).toHaveLength(0);
    expect(count('db.client.operation.count', 'interrupted')).toBe(1);
    expect(count('db.client.transaction.count', 'interrupted')).toBe(1);
    expect(count('db.client.operation.count')).toBe(1);
    for (const metric of metrics()) {
      expect(metric.attributes).not.toHaveProperty('user');
      expect(Object.values(metric.attributes ?? {})).not.toContain('private-tag');
    }
  }),
);

it.effect('a private reserved session traces exactly the lock and finalizer unlock even on interruption', () =>
  Effect.gen(function* verifyLock() {
    const { count, spans, tracer } = recording();
    const calls: string[] = [];
    const port = yield* serveScriptedPostgres(({ sql: text }) =>
      Effect.sync(() => {
        calls.push(text);
        return { columns: [{ name: 'ok', oid: 16 }], command: 'SELECT 1', rows: [[true]] };
      }),
    );
    const connection = Redacted.make(`postgresql://runtime:secret@127.0.0.1:${port}/ontos`);
    const exit = yield* withPostgresSessionAdvisoryLock(connection, 'private-lock-key', Effect.interrupt).pipe(
      Effect.withTracer(tracer),
      Effect.exit,
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toContain('pg_try_advisory_lock');
    expect(calls[1]).toContain('pg_advisory_unlock');
    expect(count('db.client.operation.count', 'success')).toBe(2);
    const statements = spans.filter((span) => span.name === 'postgres');
    expect(statements).toHaveLength(2);
    for (const span of statements) {
      expect(span.attributes.map(({ key }) => key).toSorted()).toStrictEqual(['db.system.name', 'effect.sql.method']);
    }
  }),
);

const value = (span: OtlpTracer.OtlpSpan, key: string) =>
  span.attributes.find((attribute) => attribute.key === key)?.value.stringValue;

it.effect('tells a pool checkout from a borrowed connection and labels controls apart from statements', () =>
  Effect.gen(function* verifyLifecycle() {
    const { spans, tracer } = recording();
    const calls: string[] = [];
    const db = yield* makeTestDatabase((text) => {
      calls.push(text);
      return Effect.succeed([]);
    });
    const { $client: client } = db;
    const read = client.unsafe('select id from core.principals');
    const nested = client.withTransaction(read.pipe(Effect.withSpan('owner.step')));
    yield* read.pipe(
      Effect.andThen(client.withTransaction(nested)),
      Effect.withTracer(tracer),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
    const labels = spans
      .filter((span) => span.kind === 3)
      .map((span) => [value(span, 'ontos.db.phase'), value(span, 'ontos.db.connection')]);
    expect(labels).toStrictEqual([
      ['authorization', 'pool'],
      ['begin', undefined],
      ['savepoint', undefined],
      ['authorization', 'transaction'],
      ['savepoint', undefined],
      ['commit', undefined],
    ]);
    const transactions = spans.filter((span) => span.name === 'sql.transaction');
    // The savepoint ends first and checks nothing out.
    expect(transactions.map((span) => value(span, 'ontos.db.connection'))).toStrictEqual([undefined, 'pool']);
    // Labels come from the driver's own spans: no statement was added.
    expect(calls).toHaveLength(6);
  }),
);

it.effect('ignores derived labels a caller sets, even when their values are known', () =>
  Effect.gen(function* verifyForgedLabels() {
    const { spans, tracer } = recording();
    yield* Effect.void.pipe(
      Effect.withSpan('postgres', {
        attributes: {
          'db.stored_procedure.name': 'trust.establish_gateway_scope',
          'db.system.name': 'postgresql',
          'effect.sql.method': 'execute',
          'ontos.db.connection': 'pool',
          'ontos.db.operation': 'select',
          'ontos.db.phase': 'commit',
        },
        kind: 'client',
      }),
      Effect.withTracer(tracer),
    );
    expect(spans[0]?.attributes.map(({ key }) => key).toSorted()).toStrictEqual([
      'db.system.name',
      'effect.sql.method',
    ]);
  }),
);
