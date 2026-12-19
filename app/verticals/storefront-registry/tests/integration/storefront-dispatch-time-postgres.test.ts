import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { StorefrontDispatchTimeResponseSchema } from '@app/storefront-registry-contracts/storefront-dispatch-time';
import { Effect, Layer, Redacted, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

class DispatchTimeSetupFailed extends Schema.TaggedError<DispatchTimeSetupFailed>()('DispatchTimeSetupFailed', {
  reason: Schema.String,
}) {}

const fixture = Effect.fn('storefront-registry.DispatchTime.fixture')(function* fixture() {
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
    return yield* new DispatchTimeSetupFailed({ reason: 'The isolated owner migration failed' });
  }
  return yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.runtime.connectionString) });
});

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);

const tenantId = '11111111-1111-4111-8111-111111111111';
const otherTenantId = '99999999-9999-4999-8999-999999999999';
const operatorId = '22222222-2222-4222-8222-222222222222';
const variantId = '55555555-5555-4555-8555-555555555555';
const otherVariantId = '66666666-6666-4666-8666-666666666666';
const JsonRecordSchema = Schema.Record(Schema.String, Schema.Json);
const toJson = Schema.encodeSync(Schema.fromJsonString(JsonRecordSchema));
const invocation = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

type Runtime = Effect.Success<ReturnType<typeof fixture>>;

const call = (runtime: Runtime, routine: string, payload: typeof JsonRecordSchema.Type, tenant = tenantId) =>
  runtime
    .withTransaction(
      Effect.gen(function* callRoutine() {
        yield* runtime.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenant]);
        const rows = yield* runtime.unsafe<{ readonly payload: unknown }>(
          `select case when payload ? '_tag'
                    then (payload - '_tag') || jsonb_build_object('outcome', payload->>'_tag') else payload end as payload
             from storefront_registry.${routine}($1::uuid, $2::jsonb)`,
          [tenant, toJson(payload)],
        );
        return yield* Schema.decodeUnknownEffect(JsonRecordSchema)(rows[0]?.payload);
      }),
    )
    .pipe(Effect.orDie);

const context = (index: number) => ({
  actionInvocationId: invocation(index),
  principalId: operatorId,
  recordedAt: '2026-12-10T10:00:00.000Z',
});

const state = (
  runtime: Runtime,
  index: number,
  storefrontApplicationId: string,
  dispatchDays: number | null,
  variant: { readonly variantId?: string } = {},
  tenant = tenantId,
) =>
  call(
    runtime,
    'set_storefront_dispatch_time',
    { ...context(index), ...variant, dispatchDays, reason: 'State the dispatch time.', storefrontApplicationId },
    tenant,
  );

const read = (
  runtime: Runtime,
  storefrontApplicationId: string,
  variant: { readonly variantId?: string } = {},
  { storefrontAppId = 'shop-cz', tenant = tenantId } = {},
) =>
  call(runtime, 'read_storefront_dispatch_time', { ...variant, storefrontAppId, storefrontApplicationId }, tenant).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(StorefrontDispatchTimeResponseSchema)),
  );

it.layer(services)('Storefront dispatch time on PostgreSQL', (suite) => {
  suite.effect("states the storefront's days, a Variant's own over them, and nothing once withdrawn", () =>
    fixture().pipe(
      Effect.flatMap((runtime) =>
        Effect.gen(function* dispatchTimes() {
          const registered = yield* call(runtime, 'register_storefront_application', {
            ...context(1),
            allowedChannels: ['B2C'],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: '2026-12-01T00:00:00.000Z' },
            lifecycle: 'ACTIVE',
            reason: 'Approve the storefront application.',
            storefrontAppId: 'shop-cz',
          });
          const id = yield* Schema.decodeUnknownEffect(Schema.String)(registered['storefrontApplicationId']);

          expect(yield* read(runtime, id)).toEqual({ outcome: 'NOT_STATED' });
          expect(yield* state(runtime, 2, id, 3)).toEqual({ changed: true, outcome: 'stored' });
          expect(yield* state(runtime, 3, id, 3)).toEqual({ changed: false, outcome: 'stored' });
          expect(yield* state(runtime, 4, id, 0, { variantId })).toEqual({ changed: true, outcome: 'stored' });
          expect(yield* read(runtime, id, { variantId })).toEqual({
            dispatchDays: 0,
            outcome: 'STATED',
            statedFor: 'VARIANT',
          });
          expect(yield* read(runtime, id, { variantId: otherVariantId })).toEqual({
            dispatchDays: 3,
            outcome: 'STATED',
            statedFor: 'STOREFRONT',
          });
          expect(yield* state(runtime, 5, id, 5)).toEqual({ changed: true, outcome: 'stored' });
          expect(yield* read(runtime, id)).toMatchObject({ dispatchDays: 5 });

          // Another storefront app, and another Tenant, learn nothing.
          expect(yield* read(runtime, id, {}, { storefrontAppId: 'shop-sk' })).toEqual({ outcome: 'NOT_STATED' });
          expect(yield* read(runtime, id, {}, { tenant: otherTenantId })).toEqual({ outcome: 'NOT_STATED' });
          expect(yield* state(runtime, 6, id, 1, {}, otherTenantId)).toEqual({ outcome: 'application_not_found' });

          expect(yield* state(runtime, 7, id, null, { variantId })).toEqual({ changed: true, outcome: 'stored' });
          expect(yield* read(runtime, id, { variantId })).toMatchObject({ dispatchDays: 5, statedFor: 'STOREFRONT' });
          expect(yield* state(runtime, 8, id, null)).toEqual({ changed: true, outcome: 'stored' });
          expect(yield* read(runtime, id, { variantId })).toEqual({ outcome: 'NOT_STATED' });

          // The routines are the runtime role's only way to the statements.
          const direct = yield* runtime
            .unsafe('select 1 from storefront_registry.storefront_dispatch_times')
            .pipe(Effect.flip);
          expect(String(direct.reason.cause)).toContain('permission denied');
        }),
      ),
      Effect.scoped,
    ),
  );
});
