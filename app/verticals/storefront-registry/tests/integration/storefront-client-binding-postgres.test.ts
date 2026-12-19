import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Cause, Effect, Exit, Layer, Redacted, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

class ClientBindingSetupFailed extends Schema.TaggedError<ClientBindingSetupFailed>()('ClientBindingSetupFailed', {
  reason: Schema.String,
}) {}

const fixture = Effect.fn('storefront-registry.ClientBinding.fixture')(function* fixture() {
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
    return yield* new ClientBindingSetupFailed({ reason: 'The isolated owner migration failed' });
  }
  const admin = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.admin.connectionString) });
  const runtime = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.runtime.connectionString) });
  return { admin, runtime };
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
const secondClientId = '44444444-4444-4444-8444-444444444444';
const entityId = '55555555-5555-4555-8555-555555555555';
const otherEntityId = '66666666-6666-4666-8666-666666666666';
const failureText = (failure: Error) => Cause.pretty(Cause.fail(failure));
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
type RoutinePayload = typeof JsonRecordSchema.Type;
const toJson = Schema.encodeSync(Schema.fromJsonString(JsonRecordSchema));
const decodeAnswer = Schema.decodeUnknownEffect(JsonRecordSchema);
const invocation = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

type Runtime = Effect.Success<ReturnType<typeof fixture>>['runtime'];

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
  recordedAt: '2026-12-02T10:00:00.000Z',
});
const bind = (runtime: Runtime, index: number, storefrontAppId: string, client: string, entities: readonly string[]) =>
  call(runtime, tenantId, 'register_storefront_client_binding', {
    ...context(index),
    clientPrincipalId: client,
    reason: 'Enrol the storefront backend.',
    sellingLegalEntityIds: entities,
    storefrontAppId,
  });
const revoke = (runtime: Runtime, index: number, client: string, expectedRevision: number) =>
  call(runtime, tenantId, 'revoke_storefront_client_binding', {
    ...context(index),
    clientPrincipalId: client,
    expectedRevision,
    reason: 'The storefront backend is retired.',
  });
const resolve = (runtime: Runtime, client: string, tenant = tenantId) =>
  call(runtime, tenant, 'read_storefront_client_binding', { principalId: client });
/** The Registry generation Commerce Search's storefront fence reads, as the runtime role reads it. */
const generation = (runtime: Runtime) =>
  runtime
    .withTransaction(
      Effect.gen(function* readGeneration() {
        yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenantId]);
        const rows = yield* runtime.unsafe<{ readonly generation: number }>(
          'select storefront_registry.registry_generation() as generation',
        );
        return rows[0]?.generation;
      }),
    )
    .pipe(Effect.orDie);
const registerApplication = (runtime: Runtime, index: number, storefrontAppId: string) =>
  call(runtime, tenantId, 'register_storefront_application', {
    ...context(index),
    allowedChannels: ['B2C'],
    allowedOrigins: [],
    effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
    lifecycle: 'ACTIVE',
    reason: 'Approve the storefront application.',
    storefrontAppId,
  }).pipe(Effect.map((answer) => Schema.decodeUnknownSync(Schema.String)(answer['storefrontApplicationId'])));

it.layer(services, { excludeTestServices: true })('Storefront Registry client binding owner routines', (suite) => {
  suite.effect('binds one client per application, answers it by its own Principal and fences revocation', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* bindAndRevoke() {
          const shop = yield* registerApplication(runtime, 1, 'shop-cz');
          const created = yield* bind(runtime, 2, 'shop-cz', clientId, [entityId]);
          expect(created).toMatchObject({
            changed: true,
            outcome: 'created',
            revision: 1,
            storefrontApplicationId: shop,
          });
          expect(yield* resolve(runtime, clientId)).toEqual({
            outcome: 'bound',
            revision: 1,
            sellingLegalEntityIds: [entityId],
            storefrontAppId: 'shop-cz',
            storefrontApplicationId: shop,
          });
          expect(yield* resolve(runtime, secondClientId)).toEqual({ outcome: 'not_bound' });

          expect(yield* bind(runtime, 2, 'shop-cz', clientId, [entityId])).toMatchObject({
            changed: false,
            outcome: 'reused',
          });
          expect(yield* bind(runtime, 3, 'shop-cz', clientId, [entityId])).toMatchObject({
            outcome: 'reused',
            revision: 1,
          });
          expect(yield* bind(runtime, 4, 'shop-cz', clientId, [entityId, otherEntityId])).toEqual({
            outcome: 'principal_already_bound',
          });
          expect(yield* bind(runtime, 5, 'shop-cz', secondClientId, [entityId])).toEqual({
            outcome: 'application_already_bound',
          });
          const unknown = yield* bind(runtime, 6, 'shop-unknown', secondClientId, [entityId]);
          expect(unknown).toEqual({ outcome: 'application_not_found' });

          // A Guest admission made while the client was bound stands only while this generation is unchanged: the
          // application's registration advanced it, the binding did not.
          expect(yield* generation(runtime)).toBe(1);
          expect(yield* revoke(runtime, 7, clientId, 5)).toEqual({ actualRevision: 1, outcome: 'revision_conflict' });
          expect(yield* generation(runtime)).toBe(1);
          expect(yield* revoke(runtime, 8, clientId, 1)).toMatchObject({
            changed: true,
            outcome: 'revoked',
            previousRevision: 1,
            revision: 2,
          });
          // The revocation ends every admission made under the earlier generation, in its own transaction.
          expect(yield* generation(runtime)).toBe(2);
          expect(yield* revoke(runtime, 9, clientId, 1)).toMatchObject({
            changed: false,
            outcome: 'reused',
            revision: 2,
          });
          expect(yield* revoke(runtime, 8, clientId, 1)).toMatchObject({ changed: false, outcome: 'reused' });
          expect(yield* revoke(runtime, 10, secondClientId, 1)).toEqual({ outcome: 'binding_not_found' });
          expect(yield* generation(runtime)).toBe(2);
          expect(yield* resolve(runtime, clientId)).toEqual({ outcome: 'not_bound' });

          expect(yield* bind(runtime, 11, 'shop-cz', clientId, [entityId])).toEqual({ outcome: 'binding_revoked' });
          expect(yield* bind(runtime, 12, 'shop-cz', secondClientId, [entityId])).toMatchObject({
            outcome: 'created',
            revision: 1,
          });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('admits the origins effective at the instant while a scheduled revision only fences later writes', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* scheduledOriginChange() {
          const registered = yield* call(runtime, tenantId, 'register_storefront_application', {
            ...context(1),
            allowedChannels: ['B2C'],
            allowedOrigins: ['https://shop.example.cz'],
            effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
            lifecycle: 'ACTIVE',
            reason: 'Approve the storefront application.',
            storefrontAppId: 'shop-cz',
          });
          const resourceId = yield* Schema.decodeUnknownEffect(Schema.String)(registered['storefrontApplicationId']);
          const revise = (index: number, expectedRevision: number) =>
            call(runtime, tenantId, 'revise_storefront_application', {
              ...context(index),
              allowedChannels: ['B2C'],
              allowedOrigins: ['https://new.example.cz'],
              effectiveInterval: { effectiveFrom: '2027-01-01T00:00:00.000Z' },
              expectedRevision,
              lifecycle: 'ACTIVE',
              reason: 'Move the storefront to its new origin next year.',
              storefrontApplicationRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
            });
          expect(yield* revise(2, 1)).toMatchObject({ outcome: 'revised', revision: 2 });
          const currentAt = (effectiveAt: string) =>
            call(runtime, tenantId, 'read_current_storefront_application', { effectiveAt, storefrontAppId: 'shop-cz' });

          // Until the scheduled revision takes effect the storefront is admitted from the origin it has today.
          expect(yield* currentAt('2026-12-10T10:00:00.000Z')).toMatchObject({
            current: {
              allowedOrigins: ['https://shop.example.cz'],
              // Today's revision ends where the scheduled one begins, so the eligibility proof carries that boundary.
              effectiveTo: expect.stringMatching(/^2027-01-01T00:00:00/u),
              revision: 1,
            },
            outcome: 'found',
          });
          expect(yield* currentAt('2027-01-01T00:00:00.000Z')).toMatchObject({
            current: { allowedOrigins: ['https://new.example.cz'], revision: 2 },
            outcome: 'found',
          });
          // The scheduled revision is still the one a later write must name.
          expect(yield* revise(3, 1)).toEqual({ actualRevision: 2, outcome: 'revision_conflict' });
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('publishes only the channels a revision states, and nothing once a revision is silent', () =>
    fixture().pipe(
      Effect.flatMap(({ runtime }) =>
        Effect.gen(function* publicationStatement() {
          const register = (index: number, publicPublicationChannels: readonly string[]) =>
            call(runtime, tenantId, 'register_storefront_application', {
              ...context(index),
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
              lifecycle: 'ACTIVE',
              publicPublicationChannels,
              reason: 'Approve the storefront application.',
              storefrontAppId: 'shop-cz',
            });
          expect(Exit.isFailure(yield* register(1, ['B2B']).pipe(Effect.exit))).toBe(true);
          const registered = yield* register(2, ['B2C']);
          const resourceId = yield* Schema.decodeUnknownEffect(Schema.String)(registered['storefrontApplicationId']);
          const current = call(runtime, tenantId, 'read_current_storefront_application', {
            effectiveAt: '2026-12-10T10:00:00.000Z',
            storefrontAppId: 'shop-cz',
          });
          expect(yield* current).toMatchObject({ current: { publicPublicationChannels: ['B2C'], revision: 1 } });
          expect(
            yield* call(runtime, tenantId, 'revise_storefront_application', {
              ...context(3),
              allowedChannels: ['B2C'],
              allowedOrigins: [],
              effectiveInterval: { effectiveFrom: '2026-12-02T00:00:00.000Z' },
              expectedRevision: 1,
              lifecycle: 'ACTIVE',
              reason: 'Stop publishing to anyone.',
              storefrontApplicationRef: {
                moduleId: 'commerce.storefront-registry',
                resourceId,
                resourceType: 'commerce.storefront-registry.storefront-application',
                tenantId,
              },
            }),
          ).toMatchObject({ outcome: 'revised' });
          expect(yield* current).toMatchObject({ current: { publicPublicationChannels: [], revision: 2 } });
          const listed = yield* call(runtime, tenantId, 'read_storefront_applications', {
            at: '2026-12-10T10:00:00.000Z',
          });
          expect(listed['applications']).toEqual([expect.not.objectContaining({ publicPublicationChannels: [] })]);
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('keeps Tenants apart, refuses raw table access and keeps the history append-only', () =>
    fixture().pipe(
      Effect.flatMap(({ admin, runtime }) =>
        Effect.gen(function* isolateTenants() {
          yield* registerApplication(runtime, 1, 'shop-cz');
          yield* bind(runtime, 2, 'shop-cz', clientId, [entityId]);
          expect(yield* resolve(runtime, clientId, otherTenantId)).toEqual({ outcome: 'not_bound' });
          const crossTenant = yield* runtime
            .withTransaction(
              Effect.gen(function* mismatch() {
                yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [otherTenantId]);
                return yield* runtime.unsafe(
                  'select payload from storefront_registry.read_storefront_client_binding($1::uuid, $2::jsonb)',
                  [tenantId, toJson({ principalId: clientId })],
                );
              }),
            )
            .pipe(Effect.flip);
          expect(failureText(crossTenant)).toContain('Tenant scope mismatch');
          const rawRead = yield* runtime
            .unsafe('select * from storefront_registry.storefront_client_bindings')
            .pipe(Effect.flip);
          expect(failureText(rawRead)).toContain('permission denied');
          const mutation = yield* admin
            .unsafe('update storefront_registry.storefront_client_binding_revisions set reason = $1', ['rewritten'])
            .pipe(Effect.flip);
          expect(failureText(mutation)).toContain('append-only');
        }),
      ),
      Effect.scoped,
    ),
  );
});
