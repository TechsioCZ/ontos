import { ScopedRoutineInvocationError, loadDatabaseConnectionPair } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Effect, Layer, Option, Predicate, Redacted, Schema, Stream, Result, Exit } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { normalizeStorefrontHost } from '@app/storefront-registry-contracts/storefront-host';
import { expect, it } from 'effect-rstest';
import type { Server, Socket } from 'node:net';
import { handleStorefrontApplicationHosts } from '../../src/api/storefront-application-hosts.read.ts';
import { storefrontApplicationHostsPersistence } from '../../src/persistence/storefront-application-hosts-persistence.ts';

class HostSetupFailed extends Schema.TaggedError<HostSetupFailed>()('HostSetupFailed', {
  reason: Schema.String,
}) {}

const fixture = Effect.fn('storefront-registry.Host.fixture')(function* fixture() {
  const sourceConnections = yield* loadDatabaseConnectionPair();
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'implementation-1417-storefront-client-binding',
    sourceConnections,
  });
  const child = yield* ChildProcess.make(
    'mise',
    ['exec', '--', 'pnpm', '--filter', '@app/storefront-registry', 'db:migrate'],
    {
      cwd: new URL('../../../../', import.meta.url).pathname,
      env: {
        APP_ENV_PATH: '/dev/null',
        DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
        DATABASE_URL: isolated.connections.runtime.connectionString,
      },
      extendEnv: true,
      stderr: 'pipe',
      stdout: 'pipe',
    },
  );
  const [code] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
    concurrency: 3,
  });
  if (code !== 0) {
    return yield* new HostSetupFailed({ reason: 'The isolated owner migration failed' });
  }
  const admin = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.admin.connectionString) });
  const runtime = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.runtime.connectionString) });
  return { admin, runtime, runtimeUrl: isolated.connections.runtime.connectionString };
});

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '99999999-9999-4999-8999-999999999999';
const operatorId = '22222222-2222-4222-8222-222222222222';
const clientId = '33333333-3333-4333-8333-333333333333';
const otherClientId = '44444444-4444-4444-8444-444444444444';
const entityId = '55555555-5555-4555-8555-555555555555';

const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
type RoutinePayload = typeof JsonRecordSchema.Type;
const toJson = Schema.encodeSync(Schema.fromJsonString(JsonRecordSchema));
const decodeAnswer = Schema.decodeUnknownEffect(JsonRecordSchema);
const invocation = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const tenantOf = (index: number) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`;

type Runtime = Effect.Success<ReturnType<typeof fixture>>['runtime'];

const RelayAddressSchema = Schema.Struct({ port: Schema.Number });

/** A TCP relay in front of PostgreSQL, so the database can be taken away from one connection mid-session. */
const openRelay = (target: URL) => {
  const net = process.getBuiltinModule('node:net');
  const sockets = new Set<Socket>();
  const relay = net.createServer((downstream) => {
    const upstream = net.connect(Number(target.port), target.hostname);
    for (const socket of [downstream, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {
        socket.destroy();
      });
      socket.on('close', () => {
        sockets.delete(socket);
      });
    }
    downstream.pipe(upstream);
    upstream.pipe(downstream);
  });
  return { relay, sockets };
};

const listening = (server: Server): Effect.Effect<number> =>
  Effect.callback<number>((resume) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resume(Effect.succeed(Schema.is(RelayAddressSchema)(address) ? address.port : 0));
    });
  });

/** Closes the listener and cuts every open connection: the database is gone for whoever is connected. */
const cutRelay = (server: Server, sockets: ReadonlySet<Socket>): Effect.Effect<boolean> =>
  Effect.callback<boolean>((resume) => {
    server.close(() => {
      resume(Effect.succeed(true));
    });
    for (const socket of sockets) {
      socket.destroy();
    }
  });

const readRoutineRows = (through: Runtime, routineName: string, payload: typeof JsonRecordSchema.Type) =>
  through.withTransaction(
    Effect.gen(function* readRoutine() {
      yield* through.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
      return yield* through.unsafe(`select payload from storefront_registry.${routineName}($1::uuid, $2::jsonb)`, [
        tenantId,
        toJson(payload),
      ]);
    }),
  );

/** The Core scoped transaction, replaced by a thin adapter over a real client; the routine and the mapper stay real. */
const invokerThrough = (through: Runtime): ScopedRoutineInvoker => ({
  invoke: (routine, values) =>
    decodeAnswer(values[0]).pipe(
      Effect.flatMap((payload) => readRoutineRows(through, routine.name, payload)),
      Effect.flatMap((rows) => Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows)),
      Effect.mapError(
        (cause) =>
          new ScopedRoutineInvocationError({
            code: 'scoped_routine_invocation_failed',
            constraint: Option.none(),
            ownerModuleKey: routine.ownerModuleKey,
            postgresCode: Option.none(),
            reason: String(cause),
            routineKey: routine.routineKey,
          }),
      ),
    ),
});

const call = (runtime: Runtime, tenant: string, routine: string, payload: RoutinePayload) =>
  runtime
    .withTransaction(
      Effect.gen(function* callRoutine() {
        yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenant]);
        const rows = yield* runtime.unsafe<{ readonly payload: unknown }>(
          `select (payload - '_tag') || jsonb_build_object('outcome', payload->>'_tag') as payload
             from storefront_registry.${routine}($1::uuid, $2::jsonb)`,
          [tenant, toJson(payload)],
        );
        return yield* decodeAnswer(rows[0]?.payload);
      }),
    )
    .pipe(Effect.orDie);

const context = (index: number) => ({
  actionInvocationId: invocation(index),
  principalId: operatorId,
  recordedAt: '2026-12-10T10:00:00.000Z',
});
const registerApplication = (
  runtime: Runtime,
  index: number,
  storefrontAppId: string,
  tenant = tenantId,
  lifecycle = 'ACTIVE',
) =>
  call(runtime, tenant, 'register_storefront_application', {
    ...context(index),
    allowedChannels: ['B2C'],
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
    lifecycle,
    reason: 'Approve the storefront application.',
    storefrontAppId,
  }).pipe(Effect.map((answer) => Schema.decodeUnknownSync(Schema.String)(answer['storefrontApplicationId'])));
const claim = (
  runtime: Runtime,
  index: number,
  application: { readonly appId: string; readonly id: string },
  host: string,
  options: { readonly expectedRevision?: number; readonly tenant?: string } = {},
) =>
  call(runtime, options.tenant ?? tenantId, 'claim_storefront_host', {
    ...context(index),
    // The observed revision is stated as a number, or not at all.
    expectedRevision: options.expectedRevision ?? null,
    host,
    hostNormalizerVersion: 1,
    reason: 'Approve the shop host.',
    storefrontAppId: application.appId,
    storefrontApplicationId: application.id,
  });
const contenderIndexes = Array.from({ length: 8 }, (_, index) => index);
const registerContender = (runtime: Runtime, index: number) =>
  registerApplication(runtime, 100 + index, `shop-${index}`, tenantOf(index)).pipe(
    Effect.map((id) => ({ appId: `shop-${index}`, id, index })),
  );
interface Contender {
  readonly appId: string;
  readonly id: string;
  readonly index: number;
}
const claimAsContender = (runtime: Runtime, { appId, id, index }: Contender) =>
  claim(runtime, 200 + index, { appId, id }, 'race.example.cz', { tenant: tenantOf(index) });
const claimTogether = (runtime: Runtime, contenders: readonly Contender[]) =>
  Effect.all(
    contenders.map((contender) => claimAsContender(runtime, contender)),
    { concurrency: 'unbounded' },
  );
/** The failure PostgreSQL raises when a command is refused outright, which `call` would turn into a defect. */
const claimRefusedByDatabase = (runtime: Runtime, index: number, host: string) =>
  runtime
    .withTransaction(
      Effect.gen(function* refused() {
        yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
        return yield* runtime.unsafe(
          'select payload from storefront_registry.claim_storefront_host($1::uuid, $2::jsonb)',
          [tenantId, toJson({ ...context(index), host, hostNormalizerVersion: 1, reason: 'r' })],
        );
      }),
    )
    .pipe(Effect.flip);
/** Whether the routine's own host check lets the host through: refused outright, or past the check to its own answers. */
const acceptsInCommand = (runtime: Runtime, index: number, host: string) =>
  claimRefusedByDatabase(runtime, index, host).pipe(
    Effect.map((refused) => {
      expect(refused.reason.cause).toMatchObject({ code: 'P0001' });
      return false;
    }),
    Effect.catch(() => Effect.succeed(true)),
  );
/** Whether the table's own check lets the host in. The insert fails on the foreign key or the check, never both. */
const acceptsInTable = (admin: Runtime, host: string, tenant: string, application: string) =>
  admin
    .unsafe(
      `insert into storefront_registry.storefront_host_reservations
         (host, host_normalizer_version, tenant_id, storefront_application_id, state, current_revision)
       values ($1, 1, $2, $3, 'CURRENT', 1)`,
      [host, tenant, application],
    )
    .pipe(
      Effect.match({
        onFailure: (failure) => {
          expect(failure.reason.cause).toMatchObject({ code: expect.stringMatching(/^(?:23503|23514)$/u) });
          return Predicate.hasProperty(failure.reason.cause, 'code') && failure.reason.cause.code === '23503';
        },
        onSuccess: () => true,
      }),
    );
/** Every row of every host table: what a command that changed nothing must leave as it was. */
const hostTableRows = (admin: Runtime) =>
  admin
    .unsafe<{ readonly rows: string }>(
      `select coalesce(sum((xpath('/row/c/text()', query_to_xml(
         format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text::bigint), 0)::text as rows
         from pg_tables where schemaname = 'storefront_registry' and tablename like 'storefront_host_%'`,
    )
    .pipe(Effect.map(([row]) => Number(row?.rows)));
const release = (runtime: Runtime, index: number, host: string, expectedRevision: number, tenant = tenantId) =>
  call(runtime, tenant, 'release_storefront_host', {
    ...context(index),
    expectedRevision,
    host,
    hostNormalizerVersion: 1,
    reason: 'Retire the shop host.',
  });
const transfer = (
  runtime: Runtime,
  index: number,
  host: string,
  destination: { readonly appId: string; readonly id: string },
  expectedRevision = 2,
  tenant = tenantId,
) =>
  call(runtime, tenant, 'transfer_storefront_host', {
    ...context(index),
    expectedRevision,
    host,
    hostNormalizerVersion: 1,
    reason: 'Give an unused host to another shop.',
    toStorefrontAppId: destination.appId,
    toStorefrontApplicationId: destination.id,
  });
const bind = (runtime: Runtime, index: number, storefrontAppId: string, client: string, tenant = tenantId) =>
  call(runtime, tenant, 'register_storefront_client_binding', {
    ...context(index),
    clientPrincipalId: client,
    reason: 'Enrol the storefront backend.',
    sellingLegalEntityIds: [entityId],
    storefrontAppId,
  });
const hostsOf = (runtime: Runtime, client: string, tenant = tenantId) =>
  call(runtime, tenant, 'read_storefront_application_hosts', { principalId: client });

it.layer(services, { excludeTestServices: true })('Storefront Registry host reservations', (suite) => {
  suite.effect('transfers only an explicitly released unused host and serializes competing transfers', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* transferUnusedHost() {
          const host = 'unused.example.cz';
          const source = { appId: 'source', id: yield* registerApplication(runtime, 1, 'source') };
          const first = { appId: 'first', id: yield* registerApplication(runtime, 2, 'first') };
          const second = { appId: 'second', id: yield* registerApplication(runtime, 3, 'second') };
          const foreign = { appId: 'foreign', id: yield* registerApplication(runtime, 4, 'foreign', otherTenantId) };
          const draft = { appId: 'draft', id: yield* registerApplication(runtime, 5, 'draft', tenantId, 'DRAFT') };
          yield* claim(runtime, 6, source, host);
          expect(yield* transfer(runtime, 7, host, first, 1)).toEqual({ outcome: 'host_already_claimed' });
          yield* release(runtime, 8, host, 1);
          expect(yield* transfer(runtime, 9, host, first, 1)).toEqual({ outcome: 'revision_conflict' });
          expect(yield* transfer(runtime, 10, host, source)).toEqual({ outcome: 'host_already_claimed' });
          expect(yield* transfer(runtime, 11, host, foreign)).toEqual({ outcome: 'application_not_found' });
          expect(yield* transfer(runtime, 12, host, foreign, 2, otherTenantId)).toEqual({ outcome: 'host_not_found' });
          expect(yield* transfer(runtime, 13, host, draft)).toEqual({ outcome: 'application_not_current' });
          expect(yield* transfer(runtime, 14, host, { ...first, appId: second.appId })).toEqual({
            outcome: 'application_identity_mismatch',
          });
          expect(yield* transfer(runtime, 8, host, first)).toEqual({ outcome: 'revision_conflict' });
          const [left, right] = yield* Effect.all(
            [transfer(runtime, 15, host, first), transfer(runtime, 16, host, second)],
            { concurrency: 2 },
          );
          const won = left['outcome'] === 'transferred';
          expect(won ? right : left).toEqual({ outcome: 'revision_conflict' });
          const winner = won ? first : second;
          expect(won ? left : right).toEqual({
            changed: true,
            host,
            outcome: 'transferred',
            revision: 3,
            storefrontApplicationId: winner.id,
          });
          expect(yield* transfer(runtime, won ? 15 : 16, host, winner)).toMatchObject({
            changed: false,
            outcome: 'transferred',
            revision: 3,
          });
          expect(yield* claim(runtime, 17, source, host)).toMatchObject({ outcome: 'host_already_claimed' });
          const history = yield* admin.unsafe(
            'select state, storefront_application_id, revision_number from storefront_registry.storefront_host_revisions where host = $1 order by revision_number',
            [host],
          );
          expect(history).toEqual([
            { revision_number: 1, state: 'CURRENT', storefront_application_id: source.id },
            { revision_number: 2, state: 'RELEASED', storefront_application_id: source.id },
            { revision_number: 3, state: 'CURRENT', storefront_application_id: winner.id },
          ]);
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect(
    'protects historical site scopes and retired address reservations even without a current language route',
    () =>
      fixture().pipe(
        Effect.flatMap(({ admin, runtime }) =>
          Effect.gen(function* transferHistory() {
            const site = 'scope.example.cz';
            const retired = 'retired.example.cz';
            const source = { appId: 'source', id: yield* registerApplication(runtime, 1, 'source') };
            const destination = { appId: 'destination', id: yield* registerApplication(runtime, 2, 'destination') };
            yield* claim(runtime, 3, source, site);
            yield* claim(runtime, 4, source, retired);
            for (const expectedRevision of [1, 2]) {
              const answer = yield* call(runtime, tenantId, 'revise_storefront_application', {
                ...context(5 + expectedRevision),
                allowedChannels: ['B2C'],
                allowedOrigins: [],
                effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
                expectedRevision,
                lifecycle: 'ACTIVE',
                reason: 'Change site scope.',
                routing: {
                  indexable: false,
                  languages: [],
                  siteScopes: expectedRevision === 1 ? [{ host: site, pathPrefix: '/' }] : [],
                },
                storefrontApplicationRef: {
                  moduleId: 'commerce.storefront-registry',
                  resourceId: source.id,
                  resourceType: 'commerce.storefront-registry.storefront-application',
                  tenantId,
                },
              });
              expect(answer).toMatchObject({ outcome: 'revised' });
            }
            // A historical journal row alone must suffice, independent of routing metadata.
            yield* admin.unsafe(
              `insert into storefront_registry.storefront_address_revisions
            (tenant_id, storefront_application_id, revision, host, path, language, target, disposition, action_invocation_id, acting_principal_id, reason)
            values ($1,$2,1,$3,'/old','cs','{}','GONE',$4,$5,'Retired URL')`,
              [tenantId, source.id, retired, invocation(8), operatorId],
            );
            yield* release(runtime, 9, site, 1);
            yield* release(runtime, 10, retired, 1);
            expect(yield* transfer(runtime, 11, site, destination)).toEqual({
              outcome: 'reservation_preservation_unproven',
            });
            expect(yield* transfer(runtime, 12, retired, destination)).toEqual({
              outcome: 'reservation_preservation_unproven',
            });
          }),
        ),
        Effect.scoped,
      ),
  );

  suite.effect('keeps the public grant through language operations, and lets a routed revision state or clear it', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* keepPublicGrant() {
          const id = yield* registerApplication(runtime, 1, 'shop-cz');
          const preferredHost = 'obchod.example.cz';
          yield* claim(runtime, 2, { appId: 'shop-cz', id }, preferredHost);
          const languages = (enabled: boolean) => [
            {
              catalogLocale: 'cs-CZ',
              enabled,
              language: 'cs',
              namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
              preferredHost,
            },
          ];
          const routing = (enabled: boolean) => ({
            defaultLanguage: 'cs',
            indexable: true,
            languages: languages(enabled),
          });
          const operation = (name: string, enabled: boolean) => ({
            defaultLanguage: 'cs',
            language: 'cs',
            languages: languages(enabled),
            operation: name,
          });
          const revise = (expectedRevision: number, change: RoutinePayload) =>
            call(runtime, tenantId, 'revise_storefront_application', {
              ...context(expectedRevision + 2),
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
              expectedRevision,
              lifecycle: 'ACTIVE',
              reason: 'Revise the storefront configuration.',
              ...change,
              storefrontApplicationRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId: id,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
            });
          const granted = call(runtime, tenantId, 'read_current_storefront_application', {
            effectiveAt: '2026-12-10T10:00:00.000Z',
            storefrontAppId: 'shop-cz',
          });
          const steps: readonly (readonly [RoutinePayload, readonly string[]])[] = [
            [{ publicPublicationChannels: ['B2C'] }, ['B2C']],
            [operation('CREATE', false), ['B2C']],
            [operation('ENABLE', true), ['B2C']],
            [operation('DISABLE', false), ['B2C']],
            // A language operation cannot state a grant of its own.
            [{ ...operation('ENABLE', true), publicPublicationChannels: [] }, ['B2C']],
            [{ routing: routing(true) }, []],
            [operation('DISABLE', false), []],
            [{ publicPublicationChannels: ['B2C'], routing: routing(false) }, ['B2C']],
          ];
          for (const [index, [change, publicPublicationChannels]] of steps.entries()) {
            const revision = index + 2;
            expect(yield* revise(index + 1, change)).toMatchObject({ outcome: 'revised', revision });
            expect(yield* granted).toMatchObject({ current: { publicPublicationChannels, revision } });
          }
          const foreign = { publicPublicationChannels: ['B2B'] };
          expect(Exit.isFailure(yield* revise(steps.length + 1, foreign).pipe(Effect.exit))).toBe(true);
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('revises routes atomically with the application and requires a current host to enable them', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* reviseRoutes() {
          const id = yield* registerApplication(runtime, 1, 'shop-cz');
          yield* bind(runtime, 2, 'shop-cz', clientId);
          const preferredHost = 'obchod.example.cz';
          const routing = (enabled: boolean) => ({
            defaultLanguage: 'cs',
            indexable: true,
            languages: [
              {
                catalogLocale: 'cs-CZ',
                enabled,
                language: 'cs',
                namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
                preferredHost,
              },
            ],
          });
          const revise = (index: number, expectedRevision: number, configuration: RoutinePayload = {}) =>
            call(runtime, tenantId, 'revise_storefront_application', {
              ...context(index),
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
              expectedRevision,
              lifecycle: 'ACTIVE',
              reason: 'Revise the storefront configuration.',
              ...configuration,
              storefrontApplicationRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId: id,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
            });
          const operation = (name: string, enabled: boolean) => ({
            defaultLanguage: 'cs',
            language: 'cs',
            languages: routing(enabled).languages,
            operation: name,
          });
          expect(yield* revise(3, 1, { routing: routing(true) })).toEqual({ outcome: 'routing_address_conflict' });
          expect(yield* revise(3, 1, operation('CREATE', true))).toEqual({ outcome: 'routing_address_conflict' });
          expect(yield* revise(3, 1, operation('CREATE', false))).toMatchObject({ outcome: 'revised', revision: 2 });
          expect(yield* revise(4, 2, operation('ENABLE', true))).toEqual({ outcome: 'routing_host_not_current' });
          expect(yield* hostsOf(runtime, clientId)).toMatchObject({ routing: { ...routing(false), indexable: false } });
          yield* claim(runtime, 5, { appId: 'shop-cz', id }, preferredHost);
          expect(yield* revise(6, 2, operation('PREPARE', true))).toEqual({ outcome: 'routing_address_conflict' });
          expect(yield* revise(6, 2, operation('ENABLE', true))).toMatchObject({ outcome: 'revised', revision: 3 });
          expect(yield* revise(6, 2, operation('ENABLE', true))).toMatchObject({ outcome: 'reused', revision: 3 });
          expect(yield* revise(7, 2, operation('DISABLE', false))).toMatchObject({ outcome: 'revision_conflict' });
          expect(yield* revise(8, 3, { routing: routing(true) })).toMatchObject({ outcome: 'revised', revision: 4 });
          expect(yield* hostsOf(runtime, clientId)).toMatchObject({ routing: routing(true) });
          expect(yield* revise(9, 4, { routing: routing(false) })).toEqual({ outcome: 'routing_address_conflict' });
          expect(yield* revise(9, 4, operation('DISABLE', false))).toMatchObject({ outcome: 'revised', revision: 5 });
          expect(yield* hostsOf(runtime, clientId)).toMatchObject({ routing: routing(false) });
          yield* release(runtime, 10, preferredHost, 1);
          const destination = { appId: 'destination', id: yield* registerApplication(runtime, 11, 'destination') };
          expect(yield* transfer(runtime, 12, preferredHost, destination)).toEqual({
            outcome: 'reservation_preservation_unproven',
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('keeps canonical moves and retired alternatives reserved under competing revisions', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* addresses() {
          const id = yield* registerApplication(runtime, 1, 'shop-cz');
          const host = 'obchod.example.cz';
          yield* claim(runtime, 2, { appId: 'shop-cz', id }, host);
          const revisionCommand = (expectedRevision: number, fields: RoutinePayload) =>
            call(runtime, tenantId, 'revise_storefront_application', {
              ...context(100 + expectedRevision),
              expectedRevision,
              reason: 'Change Czech availability.',
              storefrontApplicationRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId: id,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
              ...fields,
            });
          const czech = {
            catalogLocale: 'cs-CZ',
            enabled: false,
            language: 'cs',
            namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
            preferredHost: host,
          };
          const slovak = { ...czech, catalogLocale: 'sk-SK', language: 'sk', urlSegment: 'sk' };
          const create = { defaultLanguage: 'cs', language: 'cs', operation: 'CREATE' };
          expect(yield* revisionCommand(1, { ...create, languages: [czech] })).toMatchObject({ revision: 2 });
          expect(
            yield* revisionCommand(2, { ...create, language: 'sk', languages: [{ ...czech, enabled: true }, slovak] }),
          ).toEqual({ outcome: 'routing_address_conflict' });
          expect(yield* revisionCommand(2, { ...create, language: 'sk', languages: [czech, slovak] })).toMatchObject({
            revision: 3,
          });
          const setLanguages = (
            revision: number,
            operation: 'ENABLE' | 'DISABLE' | 'PREPARE',
            preferredHost = host,
            edit: { language?: string; namespaces?: Record<string, string>; urlSegment?: string } = {},
          ) =>
            revisionCommand(revision, {
              ...create,
              languages: [{ ...czech, enabled: operation !== 'DISABLE', preferredHost, ...edit }, slovak],
              operation,
            });
          const configure = (revision: number, effectiveFrom: string) =>
            revisionCommand(revision, {
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom },
              lifecycle: 'ACTIVE',
              routing: {
                defaultLanguage: 'cs',
                indexable: true,
                languages: [{ ...czech, enabled: true }, slovak],
                siteScopes: [{ host, pathPrefix: '/' }],
                variantParameter: 'vyber',
              },
            });
          expect(yield* setLanguages(3, 'ENABLE')).toMatchObject({ revision: 4 });
          expect(yield* configure(4, '2026-12-01T00:00:00.000Z')).toMatchObject({ revision: 5 });
          const manageReader = (
            index: number,
            purpose: string,
            readerPrincipalId: string,
            expectedRevision: number,
            operation = 'GRANT',
            tenant = tenantId,
          ) =>
            call(runtime, tenant, 'manage_storefront_reader', {
              ...context(index),
              application: { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId: tenant },
              expectedRevision,
              operation,
              purpose,
              readerPrincipalId,
              reason: 'Grant or revoke the registered reader',
            });
          expect(yield* manageReader(710, 'SEARCH', clientId, 0, 'GRANT', otherTenantId)).toEqual({
            outcome: 'conflict',
          });
          expect(yield* manageReader(711, 'SEARCH', clientId, 0)).toMatchObject({ changed: true, revision: 1 });
          expect(yield* manageReader(711, 'SEARCH', clientId, 0)).toMatchObject({ changed: false, revision: 1 });
          expect(yield* manageReader(712, 'PUBLICATION', clientId, 0)).toEqual({ outcome: 'conflict' });
          expect(yield* manageReader(713, 'PUBLICATION', entityId, 0)).toMatchObject({ changed: true, revision: 1 });
          expect(yield* manageReader(714, 'PUBLICATION', entityId, 0, 'REVOKE')).toEqual({ outcome: 'conflict' });
          const change = (
            index: number,
            expectedRevision: number,
            path: string,
            disposition: string,
            resourceId = entityId,
            addressHost = host,
            language = 'cs',
          ) =>
            call(runtime, tenantId, 'change_storefront_address', {
              ...context(index),
              application: { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId },
              disposition,
              expectedRevision,
              host: addressHost,
              language,
              path,
              reason: 'Change a product address.',
              target: {
                kind: 'PRODUCT',
                productRef: {
                  moduleId: 'commerce.catalog',
                  resourceId,
                  resourceType: 'commerce.catalog.product',
                  tenantId,
                },
              },
            });
          expect(yield* configure(5, '2099-01-01T00:00:00.000Z')).toMatchObject({ revision: 6 });
          expect(yield* setLanguages(6, 'PREPARE', host, { urlSegment: 'cs' })).toMatchObject({ revision: 7 });
          expect(yield* change(28, 0, '/produkt/a', 'CANONICAL')).toEqual({ outcome: 'conflict' });
          expect(yield* setLanguages(7, 'PREPARE')).toMatchObject({ revision: 8 });
          expect(yield* configure(8, '2026-12-01T00:00:00.000Z')).toMatchObject({ revision: 9 });
          expect(yield* change(4, 0, '/produkt/a', 'CANONICAL')).toMatchObject({ changed: true, revision: 1 });
          expect(yield* change(4, 0, '/produkt/a', 'CANONICAL')).toMatchObject({ changed: false, revision: 1 });
          expect(yield* change(19, 1, '/produkt/a', 'CANONICAL')).toMatchObject({ changed: false, revision: 1 });
          expect(yield* change(23, 1, '/produkt', 'TEMPORARY')).toEqual({ outcome: 'conflict' });
          expect(yield* change(24, 1, '/produkt/a/extra', 'PERMANENT')).toEqual({ outcome: 'conflict' });
          expect(yield* change(20, 1, '/static/x', 'TEMPORARY')).toMatchObject({ outcome: 'conflict' });
          expect(yield* change(21, 1, '/clanky/x', 'PERMANENT')).toMatchObject({ outcome: 'conflict' });
          expect(yield* change(22, 1, '/sk/campaign', 'TEMPORARY')).toMatchObject({ outcome: 'conflict' });
          expect(yield* change(5, 1, '/campaign', 'TEMPORARY')).toMatchObject({ revision: 2 });
          expect(yield* change(6, 2, '/campaign', 'RESERVED')).toMatchObject({ revision: 3 });
          expect(yield* change(7, 3, '/produkt/b', 'CANONICAL')).toMatchObject({ revision: 4 });
          expect(yield* change(8, 4, '/produkt/c', 'CANONICAL')).toMatchObject({ revision: 5 });
          expect(yield* change(25, 5, '/produkt/a', 'CANONICAL')).toEqual({ outcome: 'conflict' });
          expect(yield* change(9, 5, '/produkt/a', 'CANONICAL', otherClientId)).toEqual({ outcome: 'conflict' });
          expect(yield* change(10, 5, '/campaign', 'PERMANENT', otherClientId)).toEqual({ outcome: 'conflict' });
          const latest = yield* admin.unsafe(
            'select distinct on (path) path, disposition from storefront_registry.storefront_address_revisions order by path, revision desc',
          );
          expect(latest).toEqual([
            { disposition: 'RESERVED', path: '/campaign' },
            { disposition: 'PERMANENT', path: '/produkt/a' },
            { disposition: 'PERMANENT', path: '/produkt/b' },
            { disposition: 'CANONICAL', path: '/produkt/c' },
          ]);
          const read = (query: RoutinePayload) =>
            call(runtime, tenantId, 'read_storefront_addresses', {
              application: { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId },
              query,
            });
          expect(yield* read({ _tag: 'ADDRESS', host, path: '/produkt/a' })).toMatchObject({
            address: { disposition: 'PERMANENT' },
            canonical: { path: '/produkt/c' },
            outcome: 'FOUND',
          });
          expect(yield* read({ _tag: 'ADDRESS', host, path: '/unknown' })).toEqual({ outcome: 'UNKNOWN', revision: 5 });
          yield* bind(runtime, 15, 'shop-cz', clientId);
          const bindings = storefrontApplicationHostsPersistence(invokerThrough(runtime));
          const resolve = (
            selector:
              | { readonly _tag: 'ADDRESS'; readonly host: string; readonly path: string }
              | { readonly _tag: 'TARGET'; readonly reference: string },
            language = 'cs',
          ) =>
            bindings
              .load({ lookup: { channel: 'B2C', language, selector }, principalId: clientId })
              .pipe(Effect.map(Option.getOrUndefined));
          const original = { _tag: 'ADDRESS', host, path: '/produkt/a' } as const;
          const destination = {
            _tag: 'FOUND',
            host,
            path: '/produkt/c',
            revision: 5,
            target: { kind: 'PRODUCT', productId: entityId },
          };
          expect((yield* resolve(original))?.address).toEqual({ ...destination, disposition: 'PERMANENT' });
          expect((yield* resolve({ _tag: 'TARGET', reference: `product:${entityId}` }))?.address).toEqual({
            ...destination,
            disposition: 'CANONICAL',
          });
          expect(Predicate.isTagged((yield* resolve({ ...original, path: '/campaign' }))?.address, 'UNKNOWN')).toBe(
            true,
          );
          expect(
            Predicate.isTagged((yield* resolve({ ...original, host: 'unknown.example.cz' }))?.address, 'UNKNOWN'),
          ).toBe(true);
          expect(Predicate.isTagged((yield* resolve(original, 'en'))?.address, 'UNKNOWN')).toBe(true);
          const inventory = { _tag: 'INVENTORY', area: { host, pathPrefix: '/' }, limit: 2 };
          const scopedRead = (readerPrincipalId: string, query: RoutinePayload) =>
            call(runtime, tenantId, 'read_scoped_storefront_addresses', {
              application: { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId },
              query,
              readerPrincipalId,
            });
          const links = { _tag: 'LINKS', language: 'cs', productIds: [entityId] };
          expect(yield* scopedRead(clientId, inventory)).toEqual({ outcome: 'DENIED' });
          expect(yield* scopedRead(tenantId, links)).toEqual({ outcome: 'DENIED' });
          expect(yield* scopedRead(clientId, links)).toMatchObject({
            links: [{ productId: entityId, url: 'https://obchod.example.cz/produkt/c' }],
            outcome: 'LINKS',
            variantParameter: 'vyber',
          });
          expect(yield* scopedRead(entityId, inventory)).toMatchObject({ outcome: 'PAGE' });
          const profile = yield* scopedRead(entityId, { _tag: 'PROFILE' });
          expect(profile).toMatchObject({ hosts: [host], outcome: 'PROFILE', siteScopes: [{ host, pathPrefix: '/' }] });
          expect(yield* scopedRead(entityId, { ...inventory, area: { host, pathPrefix: '/produkt' } })).toEqual({
            outcome: 'DENIED',
          });
          expect(yield* read({ ...inventory, limit: 0 })).toEqual({ outcome: 'INVALID_REQUEST' });
          expect(profile['routing']).not.toHaveProperty('readers');
          expect(yield* manageReader(715, 'PUBLICATION', entityId, 1, 'REVOKE')).toMatchObject({
            changed: true,
            revision: 2,
          });
          expect(yield* scopedRead(entityId, inventory)).toEqual({ outcome: 'DENIED' });
          expect(yield* scopedRead(entityId, links)).toEqual({ outcome: 'DENIED' });
          const first = yield* read(inventory);
          expect(first).toMatchObject({ addresses: [{ path: '/campaign' }, { path: '/produkt/a' }], outcome: 'PAGE' });
          const cursor = yield* decodeAnswer(first['cursor']);
          expect(yield* read({ ...inventory, cursor })).toMatchObject({
            addresses: [{ path: '/produkt/b' }, { path: '/produkt/c' }],
            outcome: 'COMPLETE',
          });
          for (const edit of [
            { urlSegment: 'cs' },
            { language: 'de' },
            { namespaces: { content: 'clanky', product: 'produkty', productCategory: 'kategorie' } },
          ]) {
            expect(yield* setLanguages(9, 'PREPARE', host, edit)).toEqual({ outcome: 'routing_address_conflict' });
            expect((yield* resolve(original))?.address).toEqual({ ...destination, disposition: 'PERMANENT' });
          }
          yield* setLanguages(9, 'DISABLE');
          expect(yield* scopedRead(clientId, links)).toMatchObject({ links: [], outcome: 'LINKS' });
          expect(Predicate.isTagged((yield* resolve(original))?.address, 'UNKNOWN')).toBe(true);
          expect(Predicate.isTagged((yield* resolve({ ...original, path: '/produkt/c' }))?.address, 'UNKNOWN')).toBe(
            true,
          );
          expect(yield* read({ ...inventory, cursor })).toEqual({ outcome: 'CONFLICT' });
          yield* setLanguages(10, 'ENABLE');
          expect((yield* resolve(original))?.address).toEqual({ ...destination, disposition: 'PERMANENT' });
          const otherHost = 'second.example.cz';
          yield* claim(runtime, 41, { appId: 'shop-cz', id }, otherHost);
          yield* setLanguages(11, 'PREPARE', otherHost);
          expect((yield* resolve(original))?.address).toEqual({ ...destination, disposition: 'PERMANENT' });
          expect(yield* scopedRead(clientId, links)).toMatchObject({
            links: [{ productId: entityId, url: 'https://obchod.example.cz/produkt/c' }],
          });
          const thirdHost = 'third.example.cz';
          yield* claim(runtime, 42, { appId: 'shop-cz', id }, thirdHost);
          expect((yield* resolve({ ...original, host: thirdHost, path: '/produkt/c' }))?.address).toEqual({
            ...destination,
            disposition: 'PERMANENT',
          });
          yield* setLanguages(12, 'PREPARE');
          const race = yield* Effect.all(
            [change(11, 5, '/produkt/d', 'CANONICAL'), change(12, 5, '/produkt/e', 'CANONICAL')],
            { concurrency: 2 },
          );
          expect(yield* read({ ...inventory, cursor })).toEqual({ outcome: 'CONFLICT' });
          expect(race.map((answer) => answer['outcome'])).toEqual(expect.arrayContaining(['accepted', 'conflict']));
          const winner = race[0]?.['outcome'] === 'accepted' ? '/produkt/d' : '/produkt/e';
          expect(yield* change(26, 6, winner, 'GONE')).toMatchObject({ revision: 7 });
          expect(
            yield* read({
              _tag: 'TARGET',
              language: 'cs',
              target: {
                kind: 'PRODUCT',
                productRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: entityId,
                  resourceType: 'commerce.catalog.product',
                  tenantId,
                },
              },
            }),
          ).toMatchObject({ address: { disposition: 'GONE' }, outcome: 'FOUND' });
          expect(Predicate.isTagged((yield* resolve({ ...original, path: winner }))?.address, 'GONE')).toBe(true);
          expect(yield* change(27, 7, '/produkt/next', 'CANONICAL')).toMatchObject({ revision: 8 });
          yield* setLanguages(13, 'PREPARE', otherHost);
          expect(yield* change(29, 8, '/produkt/next', 'CANONICAL', entityId, otherHost)).toMatchObject({
            revision: 9,
          });
          // An alias advances the shared inventory without rewriting the canonical row.
          expect(yield* change(811, 9, '/campaign-next', 'TEMPORARY', entityId, otherHost)).toMatchObject({
            revision: 10,
          });
          expect((yield* resolve({ ...original, host: thirdHost, path: '/produkt/next' }))?.address).toMatchObject({
            disposition: 'PERMANENT',
            host: otherHost,
            path: '/produkt/next',
            revision: 10,
          });

          const translated = () =>
            bindings
              .load({
                lookup: {
                  alternates: true,
                  channel: 'B2C',
                  language: 'cs',
                  selector: { _tag: 'TARGET', reference: `product:${entityId}` },
                },
                principalId: clientId,
              })
              .pipe(Effect.map(Option.getOrThrow));
          expect((yield* translated()).address).toMatchObject({ alternates: [], revision: 10 });
          const enableSlovak = (revision: number, enabled: boolean) =>
            revisionCommand(revision, {
              ...create,
              language: 'sk',
              languages: [
                { ...czech, enabled: true, preferredHost: otherHost },
                { ...slovak, enabled },
              ],
              operation: enabled ? 'ENABLE' : 'DISABLE',
            });
          expect(yield* enableSlovak(14, true)).toMatchObject({ revision: 15 });
          expect(yield* change(812, 10, '/sk/produkt/nove', 'CANONICAL', entityId, host, 'sk')).toMatchObject({
            revision: 11,
          });
          expect((yield* translated()).address).toMatchObject({
            alternates: [{ host, language: 'sk', path: '/sk/produkt/nove' }],
            revision: 11,
          });
          expect((yield* resolve(original))?.address).not.toHaveProperty('alternates');
          expect(yield* enableSlovak(15, false)).toMatchObject({ revision: 16 });
          expect((yield* translated()).address).toMatchObject({ alternates: [], revision: 11 });

          expect(yield* enableSlovak(16, true)).toMatchObject({ revision: 17 });
          const application = { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId };
          const changeCategory = (
            index: number,
            expectedRevision: number,
            path: string,
            disposition: 'CANONICAL' | 'GONE',
          ) =>
            call(runtime, tenantId, 'change_storefront_address', {
              ...context(index),
              application,
              disposition,
              expectedRevision,
              host: otherHost,
              language: 'cs',
              path,
              reason: 'Change a category address.',
              target: {
                categoryRef: {
                  moduleId: 'commerce.catalog',
                  resourceId: entityId,
                  resourceType: 'commerce.catalog.product-category',
                  tenantId,
                },
                kind: 'PRODUCT_CATEGORY',
              },
            });
          expect(yield* changeCategory(813, 11, '/kategorie/obuv', 'CANONICAL')).toMatchObject({ revision: 12 });
          const categoryLinks = { _tag: 'LINKS', categoryIds: [entityId], language: 'cs' };
          expect(yield* scopedRead(entityId, categoryLinks)).toEqual({ outcome: 'DENIED' });
          expect(yield* scopedRead(clientId, categoryLinks)).toEqual({ outcome: 'UNAVAILABLE' });
          const currentCzech = { ...czech, enabled: true, preferredHost: otherHost };
          const prepareCategories = (revision: number, serving: boolean) =>
            revisionCommand(revision, {
              ...create,
              languages: [
                serving ? { ...currentCzech, servesProductCategories: true } : currentCzech,
                { ...slovak, enabled: true },
              ],
              operation: 'PREPARE',
            });
          expect(yield* prepareCategories(17, true)).toMatchObject({ revision: 18 });
          expect(yield* scopedRead(clientId, { ...categoryLinks, productIds: [entityId] })).toEqual({
            outcome: 'DENIED',
          });
          expect(yield* scopedRead(clientId, categoryLinks)).toEqual({
            application,
            language: 'cs',
            links: [{ categoryId: entityId, url: `https://${otherHost}/kategorie/obuv` }],
            outcome: 'CATEGORY_LINKS',
            profileRevision: 18,
            revision: 12,
          });
          expect(yield* scopedRead(clientId, { ...categoryLinks, language: 'sk' })).toEqual({
            outcome: 'UNAVAILABLE',
          });
          expect(yield* scopedRead(clientId, { ...categoryLinks, categoryIds: [otherClientId] })).toMatchObject({
            links: [],
            outcome: 'CATEGORY_LINKS',
          });
          expect(yield* changeCategory(814, 12, '/kategorie/boty', 'CANONICAL')).toMatchObject({ revision: 13 });
          expect(yield* scopedRead(clientId, categoryLinks)).toMatchObject({
            links: [{ categoryId: entityId, url: `https://${otherHost}/kategorie/boty` }],
            outcome: 'CATEGORY_LINKS',
            revision: 13,
          });
          expect(yield* changeCategory(815, 13, '/kategorie/boty', 'GONE')).toMatchObject({ revision: 14 });
          expect(yield* scopedRead(clientId, categoryLinks)).toMatchObject({
            links: [],
            outcome: 'CATEGORY_LINKS',
            revision: 14,
          });
          expect(yield* prepareCategories(18, false)).toMatchObject({ revision: 19 });
          expect(yield* scopedRead(clientId, categoryLinks)).toEqual({ outcome: 'UNAVAILABLE' });
          expect(yield* scopedRead(clientId, links)).toMatchObject({
            links: [{ productId: entityId, url: `https://${otherHost}/produkt/next` }],
            outcome: 'LINKS',
            profileRevision: 19,
            revision: 14,
          });

          const tenantScope = { kind: 'TENANT' };
          const changeContent = (
            expectedRevision: number,
            path: string,
            pageUse: RoutinePayload,
            scope: RoutinePayload = tenantScope,
            disposition: 'CANONICAL' | 'GONE' = 'CANONICAL',
          ) =>
            call(runtime, tenantId, 'change_storefront_address', {
              ...context(810 + expectedRevision),
              application,
              disposition,
              expectedRevision,
              host: otherHost,
              language: 'cs',
              path,
              reason: 'Change a content address.',
              target: {
                contentRef: {
                  moduleId: 'commerce.content',
                  resourceId: entityId,
                  resourceType: 'commerce.content.content',
                  tenantId,
                },
                kind: 'CONTENT',
                pageUse,
                scope,
              },
            });
          const welcome = { useKey: 'welcome' };
          const about = { useKey: 'about' };
          const welcomeUse = { contentId: entityId, ...welcome };
          const aboutUse = { contentId: entityId, ...about };
          const contentLinks = { _tag: 'LINKS', contentUses: [welcomeUse], language: 'cs' };
          const prepareContent = (revision: number, serving: boolean) =>
            revisionCommand(revision, {
              ...create,
              languages: [
                serving ? { ...currentCzech, servesScopedContent: true, servesTenantContent: true } : currentCzech,
                { ...slovak, enabled: true },
              ],
              operation: 'PREPARE',
            });
          expect(yield* changeContent(14, '/clanky/vitejte', welcome)).toMatchObject({ revision: 15 });
          expect(yield* scopedRead(clientId, contentLinks)).toEqual({ outcome: 'UNAVAILABLE' });
          expect(yield* prepareContent(19, true)).toMatchObject({ revision: 20 });
          expect(yield* scopedRead(entityId, contentLinks)).toEqual({ outcome: 'DENIED' });
          expect(yield* scopedRead(clientId, { ...contentLinks, language: 'sk' })).toEqual({ outcome: 'UNAVAILABLE' });
          for (const query of [
            { ...contentLinks, productIds: [entityId] },
            { ...contentLinks, categoryIds: [entityId] },
            { ...contentLinks, contentUses: [] },
            { ...contentLinks, contentUses: [{ contentId: entityId }] },
            { ...contentLinks, contentUses: [{ ...welcomeUse, useKey: '' }] },
            { ...contentLinks, contentUses: [{ ...welcomeUse, scope: tenantScope }] },
            { ...contentLinks, contentUses: [{ ...welcomeUse, subject: null }] },
            { ...contentLinks, scope: tenantScope },
          ]) {
            expect(yield* scopedRead(clientId, query)).toEqual({ outcome: 'DENIED' });
          }
          expect(yield* changeContent(15, '/clanky/o-nas', about)).toMatchObject({ revision: 16 });
          expect(yield* changeContent(16, '/clanky/kanal', welcome, { channel: 'B2C', kind: 'CHANNEL' })).toMatchObject(
            { revision: 17 },
          );
          const scopedWelcome = { ...welcomeUse, publicationScope: { channel: 'B2C', kind: 'CHANNEL' } };
          const exactLinks = {
            _tag: 'LINKS',
            language: 'cs',
            scopedContentUses: [scopedWelcome],
            sellingLegalEntityId: entityId,
          };
          expect(yield* scopedRead(clientId, exactLinks)).toMatchObject({
            links: [{ ...scopedWelcome, url: `https://${otherHost}/clanky/kanal` }],
            outcome: 'CONTENT_LINKS',
          });
          expect(yield* scopedRead(clientId, { ...exactLinks, sellingLegalEntityId: otherClientId })).toEqual({
            outcome: 'DENIED',
          });
          expect(
            yield* scopedRead(clientId, {
              ...exactLinks,
              scopedContentUses: [
                { ...welcomeUse, publicationScope: { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'west' } },
              ],
            }),
          ).toEqual({ outcome: 'DENIED' });
          const subject = {
            moduleId: 'commerce.catalog',
            resourceId: entityId,
            resourceType: 'commerce.catalog.product',
            tenantId,
          };
          expect(yield* changeContent(17, '/clanky/produkt', { ...welcome, subject })).toMatchObject({ revision: 18 });
          const contentReply = { application, language: 'cs', outcome: 'CONTENT_LINKS', profileRevision: 20 };
          expect(yield* scopedRead(clientId, contentLinks)).toEqual({
            ...contentReply,
            links: [{ ...welcomeUse, url: `https://${otherHost}/clanky/vitejte` }],
            revision: 18,
          });
          expect(
            yield* scopedRead(clientId, {
              ...contentLinks,
              contentUses: [aboutUse, { ...welcomeUse, contentId: otherClientId }],
            }),
          ).toEqual({
            ...contentReply,
            links: [{ ...aboutUse, url: `https://${otherHost}/clanky/o-nas` }],
            revision: 18,
          });
          expect(yield* changeContent(18, '/clanky/uvod', welcome)).toMatchObject({ revision: 19 });
          expect(yield* scopedRead(clientId, contentLinks)).toEqual({
            ...contentReply,
            links: [{ ...welcomeUse, url: `https://${otherHost}/clanky/uvod` }],
            revision: 19,
          });
          expect(yield* changeContent(19, '/clanky/uvod', welcome, { kind: 'TENANT' }, 'GONE')).toMatchObject({
            revision: 20,
          });
          expect(yield* scopedRead(clientId, contentLinks)).toEqual({ ...contentReply, links: [], revision: 20 });
          const eastScope = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: application.storefrontAppId };
          const eastUse = { ...welcomeUse, publicationScope: eastScope };
          const eastLinks = { ...exactLinks, scopedContentUses: [eastUse] };
          expect(yield* scopedRead(clientId, eastLinks)).toMatchObject({ links: [] });
          expect(yield* changeContent(20, '/clanky/east', welcome, eastScope)).toMatchObject({ revision: 21 });
          expect(yield* scopedRead(clientId, eastLinks)).toMatchObject({
            links: [{ ...eastUse, url: `https://${otherHost}/clanky/east` }],
          });
          const clickEast = { _tag: 'ADDRESS', host: otherHost, path: '/clanky/east' } as const;
          const clicked = resolve(clickEast).pipe(Effect.map((result) => result?.address));
          expect(yield* clicked).toMatchObject({
            disposition: 'CANONICAL',
            target: { contentId: entityId, contentScope: 'STOREFRONT', kind: 'CONTENT', useKey: welcome.useKey },
          });
          expect(yield* changeContent(21, '/clanky/east', welcome, eastScope, 'GONE')).toMatchObject({ revision: 22 });
          expect(yield* scopedRead(clientId, eastLinks)).toMatchObject({ links: [] });
          expect(Predicate.isTagged(yield* clicked, 'GONE')).toBe(true);
          expect(yield* prepareContent(20, false)).toMatchObject({ revision: 21 });
          expect(yield* scopedRead(clientId, { ...contentLinks, contentUses: [aboutUse] })).toEqual({
            outcome: 'UNAVAILABLE',
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('keeps bare aliases reachable when the language router inspects the first segment', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* languageAliases() {
          const id = yield* registerApplication(runtime, 1, 'shop-cz');
          const host = 'obchod.example.cz';
          yield* claim(runtime, 2, { appId: 'shop-cz', id }, host);
          const revise = (expectedRevision: number, fields: RoutinePayload) =>
            call(runtime, tenantId, 'revise_storefront_application', {
              ...context(100 + expectedRevision),
              expectedRevision,
              reason: 'Prepare language routes.',
              storefrontApplicationRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId: id,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
              ...fields,
            });
          const czech = {
            catalogLocale: 'cs-CZ',
            enabled: true,
            language: 'cs',
            namespaces: { content: 'clanky', product: 'produkt', productCategory: 'kategorie' },
            preferredHost: host,
          };
          const create = { defaultLanguage: 'cs', language: 'cs', operation: 'CREATE' };
          expect(yield* revise(1, { ...create, languages: [{ ...czech, enabled: false }] })).toMatchObject({
            revision: 2,
          });
          expect(yield* revise(2, { ...create, languages: [czech], operation: 'ENABLE' })).toMatchObject({
            revision: 3,
          });
          const change = (expectedRevision: number, path: string, disposition: string, resourceId = entityId) =>
            call(runtime, tenantId, 'change_storefront_address', {
              ...context(200 + expectedRevision),
              application: { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId },
              disposition,
              expectedRevision,
              host,
              language: 'cs',
              path,
              reason: 'Reserve a product address.',
              target: {
                kind: 'PRODUCT',
                productRef: {
                  moduleId: 'commerce.catalog',
                  resourceId,
                  resourceType: 'commerce.catalog.product',
                  tenantId,
                },
              },
            });
          expect(yield* change(0, '/produkt/a', 'CANONICAL')).toMatchObject({ revision: 1 });
          expect(yield* change(1, '/produkt/b', 'CANONICAL', otherClientId)).toMatchObject({ revision: 2 });
          for (const path of [
            '/cs/produkt/b',
            '/cs',
            '/de/sale',
            '/de-latn-ch/sale',
            '/en-001/offer',
            '/health/check',
          ]) {
            expect(yield* change(2, path, 'PERMANENT'), path).toEqual({ outcome: 'conflict' });
          }
          expect(yield* change(2, '/tv', 'TEMPORARY')).toMatchObject({ revision: 3 });
          expect(yield* change(3, '/faq', 'PERMANENT')).toMatchObject({ revision: 4 });
          expect(yield* change(4, '/de-ch-1996', 'TEMPORARY')).toMatchObject({ revision: 5 });
          const add = (revision: number, language: string, urlSegment: string) =>
            revise(revision, {
              ...create,
              language,
              languages: [czech, { ...czech, enabled: false, language, urlSegment }],
            });
          expect(yield* add(3, 'sk', 'tv')).toEqual({ outcome: 'routing_address_conflict' });
          expect(yield* add(3, 'faq', 'help')).toEqual({ outcome: 'routing_address_conflict' });
          const prepare = (content: string) =>
            revise(3, {
              ...create,
              languages: [{ ...czech, namespaces: { ...czech.namespaces, content } }],
              operation: 'PREPARE',
            });
          expect(yield* prepare('faq')).toEqual({ outcome: 'routing_address_conflict' });
          // A route may explicitly claim an ISO subtag as a namespace. That segment is then content.
          expect(yield* prepare('de')).toMatchObject({ revision: 4 });
          expect(
            yield* revise(4, {
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: '2099-01-01T00:00:00.000Z' },
              lifecycle: 'ACTIVE',
            }),
          ).toMatchObject({ revision: 5 });
          const future = { ...czech, namespaces: { ...czech.namespaces, content: 'de' } };
          expect(
            yield* revise(5, {
              ...create,
              language: 'qaa',
              languages: [future, { ...czech, enabled: false, language: 'qaa', urlSegment: 'other' }],
            }),
          ).toMatchObject({ revision: 6 });
          expect(yield* change(5, '/qaa-latn/sale', 'TEMPORARY')).toEqual({ outcome: 'conflict' });
          expect(yield* change(5, '/pc-hry', 'TEMPORARY')).toMatchObject({ revision: 6 });
          expect(
            yield* call(runtime, tenantId, 'change_storefront_address', {
              ...context(206),
              application: { storefrontAppId: 'shop-cz', storefrontApplicationId: id, tenantId },
              disposition: 'CANONICAL',
              expectedRevision: 6,
              host,
              language: 'cs',
              path: '/de/welcome',
              reason: 'Publish content in an explicitly claimed namespace.',
              target: {
                contentRef: {
                  moduleId: 'commerce.content',
                  resourceId: entityId,
                  resourceType: 'commerce.content.content',
                  tenantId,
                },
                kind: 'CONTENT',
                pageUse: { useKey: 'welcome' },
                scope: { kind: 'TENANT' },
              },
            }),
          ).toMatchObject({ revision: 7 });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('claims a host once across every Tenant and never names another Tenant holder', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* claimAcrossTenants() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const shop = { appId: 'shop-cz', id: shopId };
          const foreignId = yield* registerApplication(runtime, 2, 'shop-foreign', otherTenantId);
          const foreign = { appId: 'shop-foreign', id: foreignId };

          expect(yield* claim(runtime, 3, shop, 'obchod.example.cz')).toEqual({
            changed: true,
            host: 'obchod.example.cz',
            outcome: 'claimed',
            revision: 1,
            storefrontApplicationId: shopId,
          });
          // The same Tenant and application claiming it again is the same host, unchanged; so is a replay.
          expect(yield* claim(runtime, 4, shop, 'obchod.example.cz')).toMatchObject({
            changed: false,
            outcome: 'reused',
            revision: 1,
          });
          expect(yield* claim(runtime, 3, shop, 'obchod.example.cz')).toMatchObject({ outcome: 'reused' });
          // Another Tenant meets a typed conflict that says nothing of who holds it, current or released.
          expect(yield* claim(runtime, 5, foreign, 'obchod.example.cz', { tenant: otherTenantId })).toEqual({
            outcome: 'host_already_claimed',
          });
          expect(yield* release(runtime, 6, 'obchod.example.cz', 1)).toMatchObject({
            changed: true,
            outcome: 'released',
            previousRevision: 1,
            revision: 2,
          });
          expect(yield* claim(runtime, 7, foreign, 'obchod.example.cz', { tenant: otherTenantId })).toEqual({
            outcome: 'host_already_claimed',
          });
          expect(yield* release(runtime, 8, 'obchod.example.cz', 1, otherTenantId)).toEqual({
            outcome: 'host_not_found',
          });
          expect(yield* claim(runtime, 9, foreign, 'obchod.example.cz', { tenant: otherTenantId })).toEqual({
            outcome: 'host_already_claimed',
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('decides a race between Tenants with exactly one winner and a typed conflict for the rest', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* raceForOneHost() {
          const contenders = yield* Effect.all(contenderIndexes.map((index) => registerContender(runtime, index)));
          const answers = yield* claimTogether(runtime, contenders);
          expect(answers.filter(({ outcome }) => outcome === 'claimed')).toHaveLength(1);
          expect(answers.filter(({ outcome }) => outcome === 'host_already_claimed')).toHaveLength(7);
          const holders = yield* admin.unsafe(
            "select count(*)::integer as count from storefront_registry.storefront_host_reservations where host = 'race.example.cz'",
          );
          expect(holders).toEqual([{ count: 1 }]);
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('keeps a released host with its holder: another application is refused, the holder takes it back', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* protectHistory() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const newId = yield* registerApplication(runtime, 2, 'shop-cz-new');
          const shop = { appId: 'shop-cz', id: shopId };
          const replacement = { appId: 'shop-cz-new', id: newId };
          yield* claim(runtime, 3, shop, 'obchod.example.cz');
          // While current, another application of the same Tenant cannot take it.
          expect(yield* claim(runtime, 4, replacement, 'obchod.example.cz')).toEqual({
            outcome: 'host_already_claimed',
          });
          yield* release(runtime, 5, 'obchod.example.cz', 1);
          // Once released it stays reserved to the application whose addresses were published under it.
          expect(yield* claim(runtime, 6, replacement, 'obchod.example.cz')).toEqual({
            outcome: 'host_history_protected',
          });
          // Taking it back needs the revision as observed, and not claiming without it.
          expect(yield* claim(runtime, 7, shop, 'obchod.example.cz')).toEqual({
            actualRevision: 2,
            outcome: 'revision_conflict',
          });
          expect(yield* claim(runtime, 8, shop, 'obchod.example.cz', { expectedRevision: 1 })).toEqual({
            actualRevision: 2,
            outcome: 'revision_conflict',
          });
          expect(yield* claim(runtime, 9, shop, 'obchod.example.cz', { expectedRevision: 2 })).toMatchObject({
            changed: true,
            outcome: 'claimed',
            revision: 3,
          });
          expect(yield* release(runtime, 10, 'obchod.example.cz', 1)).toEqual({
            actualRevision: 3,
            outcome: 'revision_conflict',
          });
          expect(yield* release(runtime, 11, 'unknown.example.cz', 1)).toEqual({ outcome: 'host_not_found' });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('refuses a claim of an application that is unknown, mismatched or not active, and past 200 hosts', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* refuseClaims() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const draftId = yield* registerApplication(runtime, 2, 'shop-draft', tenantId, 'DRAFT');
          const shop = { appId: 'shop-cz', id: shopId };
          expect(
            yield* claim(runtime, 3, { appId: 'shop-cz', id: '77777777-7777-4777-8777-777777777777' }, 'a.example.cz'),
          ).toEqual({ outcome: 'application_not_found' });
          expect(yield* claim(runtime, 4, { appId: 'shop-draft', id: shopId }, 'a.example.cz')).toEqual({
            outcome: 'application_identity_mismatch',
          });
          expect(yield* claim(runtime, 5, { appId: 'shop-draft', id: draftId }, 'a.example.cz')).toEqual({
            outcome: 'application_not_current',
          });
          for (let index = 0; index < 200; index += 1) {
            yield* claim(runtime, 1000 + index, shop, `h${index}.example.cz`);
          }
          expect(yield* claim(runtime, 2000, shop, 'one-too-many.example.cz')).toEqual({
            outcome: 'host_limit_reached',
          });
          // A host it already holds is not a new one.
          expect(yield* claim(runtime, 2001, shop, 'h0.example.cz')).toMatchObject({ outcome: 'reused' });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('answers the hosts of the client own application with their state and the application lifecycle', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* readHosts() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const foreignId = yield* registerApplication(runtime, 2, 'shop-foreign', otherTenantId);
          yield* bind(runtime, 3, 'shop-cz', clientId);
          yield* bind(runtime, 4, 'shop-foreign', otherClientId, otherTenantId);
          yield* claim(runtime, 5, { appId: 'shop-cz', id: shopId }, 'obchod.example.cz');
          yield* claim(runtime, 6, { appId: 'shop-cz', id: shopId }, 'stary.example.cz');
          yield* release(runtime, 7, 'stary.example.cz', 1);
          yield* claim(runtime, 8, { appId: 'shop-foreign', id: foreignId }, 'cizi.example.cz', {
            tenant: otherTenantId,
          });

          expect(yield* hostsOf(runtime, clientId)).toEqual({
            hosts: [
              { host: 'obchod.example.cz', revision: 1, state: 'CURRENT' },
              { host: 'stary.example.cz', revision: 2, state: 'RELEASED' },
            ],
            lifecycle: 'ACTIVE',
            outcome: 'bound',
            routing: { indexable: false, languages: [] },
            storefrontAppId: 'shop-cz',
            storefrontApplicationId: shopId,
            tenantId,
          });
          // A host of another Tenant is not listed, so it reads as unknown; so does a Principal without a binding.
          expect(yield* hostsOf(runtime, otherClientId, otherTenantId)).toMatchObject({
            hosts: [{ host: 'cizi.example.cz', state: 'CURRENT' }],
          });
          expect(yield* hostsOf(runtime, clientId, otherTenantId)).toEqual({ outcome: 'not_bound' });
          expect(yield* hostsOf(runtime, '66666666-6666-4666-8666-666666666666')).toEqual({ outcome: 'not_bound' });

          // A suspended application keeps its hosts but no longer serves on them.
          yield* call(runtime, tenantId, 'revise_storefront_application', {
            ...context(9),
            allowedChannels: ['B2C'],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
            expectedRevision: 1,
            lifecycle: 'SUSPENDED',
            reason: 'Suspend the shop.',
            storefrontApplicationRef: {
              moduleId: 'commerce.storefront-registry',
              resourceId: shopId,
              resourceType: 'commerce.storefront-registry.storefront-application',
              tenantId,
            },
          });
          expect(yield* hostsOf(runtime, clientId)).toMatchObject({ lifecycle: 'SUSPENDED', outcome: 'bound' });
          expect(yield* claim(runtime, 10, { appId: 'shop-cz', id: shopId }, 'dalsi.example.cz')).toEqual({
            outcome: 'application_not_current',
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect(
    'refuses a foreign scope, raw table access and any rewrite or deletion of reservations and history',
    () =>
      fixture().pipe(
        Effect.flatMap(({ admin, runtime }) =>
          Effect.gen(function* guardTables() {
            const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
            yield* claim(runtime, 2, { appId: 'shop-cz', id: shopId }, 'obchod.example.cz');
            const crossTenant = yield* runtime
              .withTransaction(
                Effect.gen(function* mismatch() {
                  yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [otherTenantId]);
                  return yield* runtime.unsafe(
                    'select payload from storefront_registry.claim_storefront_host($1::uuid, $2::jsonb)',
                    [tenantId, toJson({ ...context(3), host: 'x.example.cz', hostNormalizerVersion: 1, reason: 'r' })],
                  );
                }),
              )
              .pipe(Effect.flip);
            expect(crossTenant.reason.cause).toMatchObject({ code: 'P0001' });
            for (const table of ['storefront_host_reservations', 'storefront_host_revisions']) {
              const rawRead = yield* runtime.unsafe(`select * from storefront_registry.${table}`).pipe(Effect.flip);
              expect(rawRead.reason.cause).toMatchObject({ code: '42501' });
            }
            const notNormalized = yield* runtime
              .withTransaction(
                Effect.gen(function* upper() {
                  yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
                  return yield* runtime.unsafe(
                    'select payload from storefront_registry.claim_storefront_host($1::uuid, $2::jsonb)',
                    [
                      tenantId,
                      toJson({ ...context(4), host: 'Obchod.Example.CZ', hostNormalizerVersion: 1, reason: 'r' }),
                    ],
                  );
                }),
              )
              .pipe(Effect.flip);
            expect(notNormalized.reason.cause).toMatchObject({ code: 'P0001' });
            const reassign = yield* admin
              .unsafe('update storefront_registry.storefront_host_reservations set tenant_id = $1', [otherTenantId])
              .pipe(Effect.flip);
            expect(reassign.reason.cause).toMatchObject({ code: 'P0001' });
            const deletion = yield* admin
              .unsafe('delete from storefront_registry.storefront_host_reservations')
              .pipe(Effect.flip);
            expect(deletion.reason.cause).toMatchObject({ code: 'P0001' });
            const rewrite = yield* admin
              .unsafe("update storefront_registry.storefront_host_revisions set reason = 'rewritten'")
              .pipe(Effect.flip);
            expect(rewrite.reason.cause).toMatchObject({ code: 'P0001' });
          }),
        ),
        Effect.scoped,
      ),
  );

  suite.effect('refuses a host whose last label has no letter, in the check and in the command', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* refuseNumericTopLevel() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const shop = { appId: 'shop-cz', id: shopId };
          for (const host of ['shop.1-2', 'a.9-9', 'x.0-0', '127.0.0.2', '1-2']) {
            const refused = yield* claimRefusedByDatabase(runtime, 3, host);
            expect(refused.reason.cause, host).toMatchObject({ code: 'P0001' });
            // The table itself says the same, so no routine can store it either.
            const stored = yield* admin
              .unsafe(
                `insert into storefront_registry.storefront_host_reservations
                   (host, host_normalizer_version, tenant_id, storefront_application_id, state, current_revision)
                 values ($1, 1, $2, $3, 'CURRENT', 1)`,
                [host, tenantId, shopId],
              )
              .pipe(Effect.flip);
            expect(stored.reason.cause, host).toMatchObject({ code: '23514' });
          }
          expect(yield* claim(runtime, 4, shop, 'shop.1a')).toMatchObject({ outcome: 'claimed' });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('answers a retry of a committed invocation as it was, whatever changed the host since', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* retryCommitted() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const shop = { appId: 'shop-cz', id: shopId };
          yield* claim(runtime, 2, shop, 'obchod.example.cz');
          // A command that changed a host is answered from its revision: the host is released, and the retry is `reused`.
          yield* release(runtime, 3, 'obchod.example.cz', 1);
          expect(yield* release(runtime, 3, 'obchod.example.cz', 1)).toMatchObject({
            changed: false,
            outcome: 'reused',
            revision: 2,
          });
          yield* claim(runtime, 4, shop, 'obchod.example.cz', { expectedRevision: 2 });
          expect(yield* release(runtime, 3, 'obchod.example.cz', 1)).toMatchObject({ outcome: 'reused', revision: 2 });
          expect(yield* claim(runtime, 4, shop, 'obchod.example.cz', { expectedRevision: 2 })).toMatchObject({
            outcome: 'reused',
            revision: 3,
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect(
    'leaves no record of a command that changed nothing, and answers its retry `reused` as it re-derives it',
    () =>
      fixture().pipe(
        Effect.flatMap(({ admin, runtime }) =>
          Effect.gen(function* noopsLeaveNothing() {
            const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
            const shop = { appId: 'shop-cz', id: shopId };
            yield* claim(runtime, 2, shop, 'obchod.example.cz');
            yield* claim(runtime, 3, shop, 'released.example.cz');
            yield* release(runtime, 4, 'released.example.cz', 1);
            const before = yield* hostTableRows(admin);
            // A host already held, claimed again and again with a fresh invocation each time, and a host already released,
            // released again: every answer is `reused`, and not one of them adds a row to any host table.
            for (let attempt = 0; attempt < 20; attempt += 1) {
              expect(yield* claim(runtime, 100 + attempt, shop, 'obchod.example.cz')).toEqual({
                changed: false,
                host: 'obchod.example.cz',
                outcome: 'reused',
                revision: 1,
                storefrontApplicationId: shopId,
              });
              expect(yield* release(runtime, 200 + attempt, 'released.example.cz', 1)).toMatchObject({
                changed: false,
                outcome: 'reused',
                revision: 2,
              });
            }
            expect(yield* hostTableRows(admin)).toBe(before);
            // The retry of one of them is the same command again, and the same answer.
            expect(yield* claim(runtime, 100, shop, 'obchod.example.cz')).toMatchObject({
              outcome: 'reused',
              revision: 1,
            });
            expect(yield* release(runtime, 200, 'released.example.cz', 1)).toMatchObject({
              outcome: 'reused',
              revision: 2,
            });
            // What a retry of a no-op does not have is a record to answer from after the host moved: it is decided on the
            // host as it is then. Core's invocation ledger answers a committed invocation before this routine is reached.
            yield* release(runtime, 300, 'obchod.example.cz', 1);
            expect(yield* claim(runtime, 100, shop, 'obchod.example.cz', { expectedRevision: 1 })).toEqual({
              actualRevision: 2,
              outcome: 'revision_conflict',
            });
            expect(yield* hostTableRows(admin)).toBe(before + 1);
          }),
        ),
        Effect.scoped,
      ),
  );

  suite.effect('agrees with the one normalizer on a shared corpus, and says where it cannot', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* conformance() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          // Spelled as the normalizer would store them. `xn--a.cz` is the one class the database cannot judge: whether a
          // punycode label decodes is the URL parser's rule, so the check lets it through and the normalizer refuses it.
          const corpus: readonly { readonly host: string; readonly typescript: 'accepts' | 'refuses' }[] = [
            { host: 'shop.example.cz', typescript: 'accepts' },
            { host: 'shop.1a', typescript: 'accepts' },
            { host: 'a.0xg', typescript: 'accepts' },
            { host: 'xn--zca.cz', typescript: 'accepts' },
            { host: 'shop.1-2', typescript: 'refuses' },
            { host: 'a.9-9', typescript: 'refuses' },
            { host: 'x.0-0', typescript: 'refuses' },
            { host: '127.0.0.2', typescript: 'refuses' },
            { host: '1-2', typescript: 'refuses' },
            { host: 'a.0x', typescript: 'refuses' },
            { host: 'a.b.0x', typescript: 'refuses' },
            { host: 'a.0xff', typescript: 'refuses' },
            { host: '0x', typescript: 'refuses' },
            { host: 'xn--a.cz', typescript: 'refuses' },
          ];
          const databaseCannotJudge = new Set(['xn--a.cz']);
          for (const [index, { host, typescript }] of corpus.entries()) {
            const normalizer = Result.isSuccess(normalizeStorefrontHost(host)) ? 'accepts' : 'refuses';
            expect(normalizer, `normalizer ${host}`).toBe(typescript);
            const inCommand = (yield* acceptsInCommand(runtime, 10 + index, host)) ? 'accepts' : 'refuses';
            const inTable = (yield* acceptsInTable(admin, host, tenantId, shopId)) ? 'accepts' : 'refuses';
            const expected = databaseCannotJudge.has(host) ? 'accepts' : typescript;
            expect(inCommand, `command ${host}`).toBe(expected);
            expect(inTable, `table ${host}`).toBe(expected);
          }
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect(
    'decides a duplicate of one invocation after the lock: the second attempt is reused, not a conflict',
    () =>
      fixture().pipe(
        Effect.flatMap(({ admin, runtime }) =>
          Effect.gen(function* duplicateInvocation() {
            const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
            const shop = { appId: 'shop-cz', id: shopId };
            yield* claim(runtime, 2, shop, 'obchod.example.cz');
            yield* release(runtime, 3, 'obchod.example.cz', 1);
            // Taking the host back on the observed revision, twice at once with one invocation, many times over.
            for (let round = 0; round < 5; round += 1) {
              const host = `round${round}.example.cz`;
              yield* claim(runtime, 10 + round * 10, shop, host);
              yield* release(runtime, 11 + round * 10, host, 1);
              const answers = yield* Effect.all(
                [0, 1, 2, 3].map(() => claim(runtime, 12 + round * 10, shop, host, { expectedRevision: 2 })),
                { concurrency: 'unbounded' },
              );
              expect(
                answers.filter(({ outcome }) => outcome === 'claimed'),
                host,
              ).toHaveLength(1);
              expect(
                answers.filter(({ outcome }) => outcome === 'reused'),
                host,
              ).toHaveLength(3);
              expect(
                answers.filter(({ outcome }) => outcome === 'revision_conflict'),
                host,
              ).toHaveLength(0);
            }
            const revisions = yield* admin.unsafe(
              "select count(*)::integer as count from storefront_registry.storefront_host_revisions where host = 'round0.example.cz'",
            );
            expect(revisions).toEqual([{ count: 3 }]);
          }),
        ),
        Effect.scoped,
      ),
  );

  suite.effect('answers an observed revision beyond 32 bits as a conflict, never as an outage', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* oversizedRevision() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const shop = { appId: 'shop-cz', id: shopId };
          yield* claim(runtime, 2, shop, 'obchod.example.cz');
          yield* release(runtime, 3, 'obchod.example.cz', 1);
          expect(yield* claim(runtime, 4, shop, 'obchod.example.cz', { expectedRevision: 3_000_000_000 })).toEqual({
            actualRevision: 2,
            outcome: 'revision_conflict',
          });
          expect(yield* release(runtime, 5, 'obchod.example.cz', 3_000_000_000)).toMatchObject({ outcome: 'reused' });
          yield* claim(runtime, 6, shop, 'obchod.example.cz', { expectedRevision: 2 });
          expect(yield* release(runtime, 7, 'obchod.example.cz', 3_000_000_000)).toEqual({
            actualRevision: 3,
            outcome: 'revision_conflict',
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('lets exactly one of two applications of one Tenant win a host they claim together', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* raceWithinTenant() {
          const applications = [];
          for (const index of contenderIndexes) {
            const id = yield* registerApplication(runtime, 300 + index, `same-tenant-${index}`);
            applications.push({ appId: `same-tenant-${index}`, id });
          }
          const answers = yield* Effect.all(
            applications.map((application, index) =>
              claim(runtime, 400 + index, application, 'same-tenant-race.example.cz'),
            ),
            { concurrency: 'unbounded' },
          );
          expect(answers.filter(({ outcome }) => outcome === 'claimed')).toHaveLength(1);
          expect(answers.filter(({ outcome }) => outcome === 'host_already_claimed')).toHaveLength(7);
          const holders = yield* admin.unsafe(
            "select count(*)::integer as count from storefront_registry.storefront_host_revisions where host = 'same-tenant-race.example.cz'",
          );
          expect(holders).toEqual([{ count: 1 }]);
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('keeps one consistent history when a claim and a release of one host race', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* claimVersusRelease() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const shop = { appId: 'shop-cz', id: shopId };
          for (let round = 0; round < 6; round += 1) {
            const host = `versus${round}.example.cz`;
            yield* claim(runtime, 10 + round * 10, shop, host);
            yield* release(runtime, 11 + round * 10, host, 1);
            // Released at revision 2: a take-back on it and a release of it arrive together.
            const [taken, released] = yield* Effect.all(
              [
                claim(runtime, 12 + round * 10, shop, host, { expectedRevision: 2 }),
                release(runtime, 13 + round * 10, host, 2),
              ],
              { concurrency: 'unbounded' },
            );
            // Either order is a whole history; the host never ends released at a revision the take-back bumped.
            const [row] = yield* admin.unsafe<{ readonly current_revision: number; readonly state: string }>(
              'select state, current_revision from storefront_registry.storefront_host_reservations where host = $1',
              [host],
            );
            const [counted] = yield* admin.unsafe<{ readonly count: number }>(
              'select count(*)::integer as count from storefront_registry.storefront_host_revisions where host = $1',
              [host],
            );
            expect(taken['outcome'], host).toBe('claimed');
            expect(['reused', 'revision_conflict'], host).toContain(released['outcome']);
            expect(row).toEqual({ current_revision: 3, state: 'CURRENT' });
            expect(counted?.count, host).toBe(3);
          }
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('answers UNAVAILABLE, never an empty list, when the database connection is gone', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime, runtimeUrl }) =>
        Effect.gen(function* stoppedDatabaseRead() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          yield* bind(runtime, 2, 'shop-cz', clientId);
          yield* claim(runtime, 3, { appId: 'shop-cz', id: shopId }, 'obchod.example.cz');

          const { relay, sockets } = openRelay(new URL(runtimeUrl));
          const relayPort = yield* listening(relay);
          const relayed = new URL(runtimeUrl);
          relayed.hostname = '127.0.0.1';
          relayed.port = String(relayPort);
          const through = yield* PgClient.makeClient({ url: Redacted.make(relayed.toString()) });
          const invoker = invokerThrough(through);
          const read = handleStorefrontApplicationHosts(
            {},
            {
              readKey: 'commerce.storefront-registry.api.storefront-application-hosts',
              scope: { authMethod: 'api_key', correlationId: 'host-read-outage', principalId: clientId, tenantId },
              services: storefrontApplicationHostsPersistence(invoker),
            },
          );

          const before = yield* read;
          expect(before.result).toMatchObject({
            hosts: [{ host: 'obchod.example.cz', state: 'CURRENT' }],
            outcome: 'BOUND',
            tenantId,
          });

          yield* cutRelay(relay, sockets);
          const during = yield* read;
          expect(during.result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('keeps two applications of one Tenant apart: each holds and reads only its own host', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* twoStorefrontsOfOneTenant() {
          const shopId = yield* registerApplication(runtime, 1, 'shop-cz');
          const proId = yield* registerApplication(runtime, 2, 'pro-cz');
          yield* bind(runtime, 3, 'shop-cz', clientId);
          yield* bind(runtime, 4, 'pro-cz', otherClientId);
          expect(yield* claim(runtime, 5, { appId: 'shop-cz', id: shopId }, 'shop.example.cz')).toMatchObject({
            outcome: 'claimed',
          });
          expect(yield* claim(runtime, 6, { appId: 'pro-cz', id: proId }, 'pro.example.cz')).toMatchObject({
            outcome: 'claimed',
          });
          // Neither application can take the host of the other, and a client cannot read it.
          expect(yield* claim(runtime, 7, { appId: 'pro-cz', id: proId }, 'shop.example.cz')).toEqual({
            outcome: 'host_already_claimed',
          });
          expect(yield* hostsOf(runtime, clientId)).toMatchObject({
            hosts: [{ host: 'shop.example.cz', state: 'CURRENT' }],
            storefrontAppId: 'shop-cz',
            tenantId,
          });
          expect(yield* hostsOf(runtime, otherClientId)).toMatchObject({
            hosts: [{ host: 'pro.example.cz', state: 'CURRENT' }],
            storefrontAppId: 'pro-cz',
            tenantId,
          });
        }),
      ),
      Effect.scoped,
    ),
  );
});
