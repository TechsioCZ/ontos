import { sql } from 'drizzle-orm';
import { ConfigProvider, Context, Effect, Layer, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { OtlpResource, OtlpSerialization } from 'effect/observability';

import { defineScopedRoutine, scopedRoutineInvokerFromTransaction } from '../../src/db/scoped-routine.ts';
import { projectOtlp, safeOtlpSerialization } from '../../src/observability/otlp-projection.ts';
import { makeTelemetryLive } from '../../src/observability/telemetry.ts';
import { makeTestDatabase } from '../support/database.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const attributeKey = 'db.stored_procedure.name';

const SpanSchema = Schema.Struct({
  attributes: Schema.Array(
    Schema.Struct({ key: Schema.String, value: Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) }) }),
  ),
  name: Schema.String,
});
const Traces = Schema.Struct({
  resourceSpans: Schema.Array(
    Schema.Struct({ scopeSpans: Schema.Array(Schema.Struct({ spans: Schema.Array(SpanSchema) })) }),
  ),
});
const decodeTraces = Schema.decodeUnknownSync(Schema.fromJsonString(Traces));

type TestDatabase = Effect.Success<ReturnType<typeof makeTestDatabase>>;

/** Runs statements through Drizzle, the driver's spans and the real exporter, and reads what left the process. */
const exported = <Failure>(run: (db: TestDatabase) => Effect.Effect<unknown, Failure>) =>
  Effect.gen(function* exportStatements() {
    const traces: string[] = [];
    const statements: string[] = [];
    const send: typeof globalThis.fetch = (input, init) => {
      const { url } = new Request(input);
      if (url.endsWith('/v1/traces') && ArrayBuffer.isView(init?.body)) {
        traces.push(new TextDecoder().decode(init.body));
      }
      return Promise.resolve(new Response('{}'));
    };
    const settings = ConfigProvider.fromUnknown({
      ONTOS_MAPLE_ENDPOINT: 'https://collector.example.test',
      ONTOS_MAPLE_INGEST_KEY: 'private-key',
      OTEL_DEPLOYMENT_ENVIRONMENT: 'test',
    });
    const db = yield* makeTestDatabase((text) => {
      statements.push(text);
      return Effect.succeed([]);
    });
    yield* Layer.build(makeTelemetryLive('test-db')).pipe(
      Effect.flatMap((context) => run(db).pipe(Effect.provideContext(context))),
      Effect.scoped,
      Effect.provideService(ConfigProvider.ConfigProvider, settings),
      Effect.provideService(FetchHttpClient.Fetch, send),
    );
    const routines = traces
      .flatMap((text) => decodeTraces(text).resourceSpans)
      .flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans))
      .filter(({ name }) => name === 'postgres')
      .map(({ attributes }) => attributes.find(({ key }) => key === attributeKey)?.value.stringValue ?? null);
    return { json: traces.join(''), routines, statements };
  });

it.live('names the routine an inline Core statement calls, without its text or arguments', () =>
  Effect.gen(function* inlineRoutine() {
    const { json, routines, statements } = yield* exported((db) =>
      db.execute(
        sql`select c.entry_id from core.search_structured_candidates(${tenantId}::uuid, ${'private-scope'}, ${'private-query'}) c`,
      ),
    );
    expect(statements).toHaveLength(1);
    expect(routines).toStrictEqual(['core.search_structured_candidates']);
    expect(json).not.toMatch(/private-|entry_id|db\.query\.text/u);
    expect(json).not.toContain(tenantId);
  }),
);

it.live('names a routine declared by its owner through the real scoped invoker', () =>
  Effect.gen(function* declaredRoutine() {
    const routine = defineScopedRoutine({
      name: 'read_declared_probe',
      ownerModuleKey: 'test.owner',
      parameters: [
        { source: 'tenantId', type: 'uuid' },
        { source: 'input', type: 'text' },
      ] as const,
      resultSchema: Schema.Struct({ allowed: Schema.Boolean }),
      routineKey: 'test.owner.read-declared-probe',
      schema: 'probe_owner',
    });
    const { json, routines, statements } = yield* exported((db) =>
      scopedRoutineInvokerFromTransaction((statement) => db.execute(statement), {
        tenantId,
      }).invoke(routine, ['private-argument']),
    );
    expect(statements[0]).toContain('"probe_owner"."read_declared_probe"(');
    expect(routines).toStrictEqual(['probe_owner.read_declared_probe']);
    expect(json).not.toContain('private-');
    expect(json).not.toContain(tenantId);
  }),
);

it.live('keeps unknown routines, literals, comments, identifiers and binds out of the label', () =>
  Effect.gen(function* untrustedText() {
    const name = 'core.search_structured_candidates';
    const bind = `${name}(`;
    const hostile = [
      sql.raw(`select * from private_schema.private_routine('private-argument')`),
      sql.raw(`select '${name}('`),
      sql.raw(`select $$ string ${name}( $$`),
      sql.raw(`select $tag$ string ${name}( $tag$`),
      sql.raw(`select E'escaped\\' ${name}('`),
      sql.raw(`select 1 /* nested /* comment */ ${name}( */`),
      sql.raw(`select 'it''s ${name}('`),
      sql.raw(`select 1 -- ${name}(`),
      sql.raw(`select 1 /* ${name}( */`),
      sql.raw(`select 1 as "x ${name}("`),
      sql.raw(`select my${name}(1)`),
      sql.raw(`select other.${name}(1)`),
      sql.raw(`select ${name}_private(1)`),
      sql.raw(`select * from ${name}`),
      sql.raw(`select '${'x'.repeat(40_000)} ${name}('`),
      sql`select ${bind}::text`,
    ];
    const { json, routines, statements } = yield* exported((db) =>
      Effect.forEach(hostile, (statement) => db.execute(statement), { discard: true }),
    );
    expect(statements).toHaveLength(hostile.length);
    expect(routines).toStrictEqual(hostile.map(() => null));
    expect(json).not.toMatch(/private_|private-|search_structured/u);
  }),
);

it.live('ignores a routine label a caller puts on a span itself', () =>
  Effect.gen(function* callerLabel() {
    const { json } = yield* exported(() =>
      Effect.void.pipe(
        Effect.withSpan('postgres', {
          attributes: { [attributeKey]: 'private.label', 'db.system.name': 'postgresql' },
          kind: 'client',
        }),
      ),
    );
    expect(json).toContain('"name":"postgres"');
    expect(json).not.toContain('private');
    expect(json).not.toContain(attributeKey);
  }),
);

const payload = (value: OtlpResource.AnyValue, name = 'postgres') => ({
  resourceSpans: [
    {
      resource: OtlpResource.make({ serviceName: 'test-db' }),
      scopeSpans: [
        {
          scope: { name: 'effect' },
          spans: [
            {
              attributes: [
                { key: 'db.system.name', value: { stringValue: 'postgresql' } },
                { key: attributeKey, value },
              ],
              droppedAttributesCount: 0,
              droppedEventsCount: 0,
              droppedLinksCount: 0,
              endTimeUnixNano: '1730000000100000000',
              events: [],
              kind: 3,
              links: [],
              name,
              parentSpanId: '0123456789abcdef',
              spanId: '00f067aa0ba902b7',
              startTimeUnixNano: '1730000000000000000',
              status: { code: 1 } as const,
              traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
            },
          ],
        },
      ],
    },
  ],
});

it.effect('admits only known names on database spans, never from a browser', () =>
  Effect.gen(function* projection() {
    const encode = yield* Layer.build(safeOtlpSerialization).pipe(
      Effect.map(Context.get(OtlpSerialization.OtlpSerialization)),
    );
    const native = (value: OtlpResource.AnyValue) => {
      const body = encode.traces(payload(value));
      return Predicate.isTagged(body, 'Uint8Array') ? new TextDecoder().decode(body.body) : '';
    };
    const known = { stringValue: 'trust.establish_gateway_scope' };
    expect(native(known)).toContain(known.stringValue);
    for (const value of [
      { stringValue: 'private.routine' },
      { stringValue: 'trust.establish_gateway_scope(private)' },
      { stringValue: 'constructor' },
      { intValue: 1 },
      { ...known, bytesValue: new Uint8Array([1]) },
    ]) {
      const text = native(value);
      expect(text).toContain('"name":"postgres"');
      expect(text).not.toContain(attributeKey);
    }
    expect(projectOtlp('traces', payload(known))).toEqual({ resourceSpans: [] });
    const page = yield* Schema.decodeUnknownEffect(Traces)(projectOtlp('traces', payload(known, 'ui.action')));
    expect(page.resourceSpans[0]?.scopeSpans[0]?.spans).toStrictEqual([{ attributes: [], name: 'ui.action' }]);
  }),
);
