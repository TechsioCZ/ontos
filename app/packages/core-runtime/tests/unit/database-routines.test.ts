import { sql } from 'drizzle-orm';
import { ConfigProvider, Context, Effect, Layer, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { OtlpResource, OtlpSerialization } from 'effect/observability';

import { defineScopedRoutine, scopedRoutineInvokerFromTransaction } from '../../src/db/scoped-routine.ts';
import { describeStatement } from '../../src/observability/database-routines.ts';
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

const payload = (value: OtlpResource.AnyValue, name = 'postgres', key = attributeKey) => ({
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
                { key, value },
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

it('names the phase of each statement shape from a closed vocabulary', () => {
  const phases = [
    [`select set_config('ontos.tenant_id', $1, true) as tenant_id`, 'select', 'scope'],
    ['select coalesce(trust.current_tenant_id()::text, $1) as tenant_id', 'select', 'scope'],
    ['select tenant_id from trust.establish_gateway_scope($1)', 'select', 'scope'],
    [
      `select set_config('ontos.tenant_id', $1, true), case when true then pg_advisory_xact_lock_shared($2) end`,
      'select',
      'scope_lock',
    ],
    ['select pg_advisory_xact_lock(hashtextextended($1, 0))', 'select', 'advisory_lock'],
    ['select pg_try_advisory_lock(hashtextextended($1, 0))', 'select', 'advisory_lock'],
    ['select "id" from "core"."principals" where "id" = $1 for update', 'select', 'row_lock'],
    ['select "id" from "owner"."heads" for no key update skip locked', 'select', 'row_lock'],
    [
      'select trust.lock_access_scope_fence("tenant_id", "scope_id") as state from "core"."access_scopes" where "tenant_id" = $1',
      'select',
      'routine_lock',
    ],
    ['select "id" from "core"."principals" where "id" = $1', 'select', 'authorization'],
    ['select exists(select 1 from "core"."access_assignments")', 'select', 'authorization'],
    ['insert into "core"."action_invocations" ("id") values ($1)', 'insert', 'invocation'],
    ['update "core"."action_invocations" set "status" = $1', 'update', 'invocation'],
    ['insert into "core"."audit_events" ("id") values ($1)', 'insert', 'evidence'],
    ['select (select count(*) from "owner"."rows") from (values (1)) as quote_snapshot(value)', 'select', 'snapshot'],
    ['select * from core.search_structured_candidates($1)', 'select', 'routine'],
    ['select a is distinct from b, (select 1) from "owner"."rows"', 'select', 'state_read'],
    ['with picked as (select 1) select * from picked', 'with', 'state_read'],
    ['with gone as (delete from "owner"."rows" returning 1) select * from gone', 'with', 'state_write'],
    ['DELETE FROM "owner"."rows"', 'delete', 'state_write'],
    // The scan limit cuts this one in the middle of a bind.
    [`insert into "owner"."rows12" values ${'($1),'.repeat(8000)}($1)`, 'insert', 'state_write'],
  ] as const;
  for (const [text, operation, phase] of phases) {
    expect(describeStatement(text), text.slice(0, 120)).toMatchObject({ operation, phase });
  }
});

it('leaves out the phase of a statement it cannot prove', () => {
  const unclear = [
    'select 1',
    'select * from private_schema.private_routine($1)',
    'select private_schema.private_routine($1)',
    `select set_config('statement_timeout', $1, true)`,
    `select 'pg_advisory_xact_lock(', 'for update', 'from core.principals'`,
    'select other.pg_advisory_xact_lock(1)',
    'select pg_advisory_unlock(1)',
    'select (1',
    `select "id" from "owner"."rows" where "id" in (${'$1,'.repeat(12_000)}$1) for update`,
    'select 1 from "owner"."rows"; delete from "owner"."rows"',
    'select 1 from "owner"."rows" -- for update',
    'select 1 from "owner"."rows" /* for update */',
    'set local transaction_read_only to on',
    'private_verb "owner"."rows"',
    '',
  ];
  for (const text of unclear) {
    expect(describeStatement(text).phase, text.slice(0, 120)).toBeUndefined();
  }
  expect(describeStatement('select 1 from a; delete from b').operation).toBeUndefined();
  expect(describeStatement('private_verb a').operation).toBeUndefined();
});

it.live('exports operation and phase labels without tables, settings, aliases or arguments', () =>
  Effect.gen(function* exportedLabels() {
    const { json, statements } = yield* exported((db) =>
      Effect.forEach(
        [
          sql`select set_config('ontos.tenant_id', ${tenantId}, true) as private_alias`,
          sql`select private_column from core.principals where private_column = ${'private-argument'} for update`,
          sql`update private_schema.private_table set private_column = 'private-literal'`,
        ],
        (statement) => db.execute(statement),
        { discard: true },
      ),
    );
    expect(statements).toHaveLength(3);
    for (const label of ['"scope"', '"row_lock"', '"state_write"', '"select"', '"update"']) {
      expect(json).toContain(`{"stringValue":${label}}`);
    }
    expect(json).not.toMatch(/private[_-]|principals|set_config|tenant_id|ontos_scope/u);
    expect(json).not.toContain(tenantId);
  }),
);

it.effect('the exporter rejects labels outside the operation, phase and connection vocabularies', () =>
  Effect.gen(function* rejectedLabels() {
    const encode = yield* Layer.build(safeOtlpSerialization).pipe(
      Effect.map(Context.get(OtlpSerialization.OtlpSerialization)),
    );
    const native = (key: string, value: OtlpResource.AnyValue) => {
      const body = encode.traces(payload(value, 'postgres', key));
      return Predicate.isTagged(body, 'Uint8Array') ? new TextDecoder().decode(body.body) : '';
    };
    for (const [key, known] of [
      ['ontos.db.operation', 'select'],
      ['ontos.db.phase', 'commit'],
      ['ontos.db.connection', 'pool'],
    ] as const) {
      expect(native(key, { stringValue: known })).toContain(`{"key":"${key}","value":{"stringValue":"${known}"}}`);
      for (const value of [{ stringValue: 'private' }, { stringValue: `${known} private` }, { intValue: 1 }]) {
        const text = native(key, value);
        expect(text).toContain('"name":"postgres"');
        expect(text).not.toContain(key);
      }
    }
  }),
);
