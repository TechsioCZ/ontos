import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';

import {
  ActiveApplicationCompositionService,
  ASSORTMENT_REQUEST_IDENTITY,
  loadDatabaseConfig,
  DatabaseConfig,
  GatewayAssertionRedemptionService,
  GatewayAssertionReplayError,
  GatewayAssertionRedemptionUnavailableError,
  loadDatabaseConnectionPair,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import { ActionPrincipalScopeErrorSchema, bindGatewayPrincipalVerifier } from '@app/gateway-principal-verifier/server';
import { GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS, GATEWAY_ASSERTION_VERSION } from '@app/shared-contracts';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Redacted, Result, Schema, Stream } from 'effect';
import { ChildProcess } from 'effect/process';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { grantExplicitRole } from '../../../../scripts/postgres/runtime-role-bootstrap.mts';
import { ASSORTMENT_REQUEST_DATABASE_GRANTS } from '../../src/db/database-grants.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import {
  GatewayAssertionRedemptionDatabaseLive,
  gatewayAssertionRedemptionPgClient,
  GatewayAssertionRedemptionLive,
} from '../../src/auth/gateway-assertion-redemption-runtime.ts';

class RedemptionNativeSetupFailed extends Schema.TaggedError<RedemptionNativeSetupFailed>()(
  'RedemptionNativeSetupFailed',
  { reason: Schema.String },
) {}

const fixture = Effect.fn('assortment.RedemptionNative.fixture')(function* fixture() {
  const sourceConnections = yield* loadDatabaseConnectionPair();
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'stabilization-1257-approval-fresh-proof',
    sourceConnections,
  });
  yield* isolated.migrateCoreSchema();
  const migrate = Effect.gen(function* migrateActualOwnerHistory() {
    const child = yield* ChildProcess.make(
      'mise',
      ['exec', '--', 'pnpm', '--filter', '@app/assortment', 'db:migrate'],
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
    const [code, , stderr] = yield* Effect.all(
      [child.exitCode, Stream.runDrain(child.stdout), child.stderr.pipe(Stream.decodeText, Stream.mkString)],
      { concurrency: 3 },
    );
    if (code !== 0) {
      return yield* new RedemptionNativeSetupFailed({
        reason: `The isolated owner migration failed: ${stderr.slice(-4000)}`,
      });
    }
    return yield* Effect.void;
  });
  yield* migrate;
  const admin = yield* PgClient.makeClient({ url: Redacted.make(isolated.connections.admin.connectionString) });
  yield* grantExplicitRole(admin, {
    grants: ASSORTMENT_REQUEST_DATABASE_GRANTS,
    identity: ASSORTMENT_REQUEST_IDENTITY,
  });
  const request = yield* loadDatabaseConfig({ envPath: '/dev/null', identity: ASSORTMENT_REQUEST_IDENTITY });
  const url = new URL(request.connectionString);
  url.pathname = `/${isolated.connections.admin.database}`;
  const runtime = yield* PgClient.makeClient({ url: Redacted.make(url.href) });
  const redemption = Effect.gen(function* makeProductionRedemptionLayer() {
    const services = yield* Layer.build(
      GatewayAssertionRedemptionLive.pipe(
        Layer.provide(
          GatewayAssertionRedemptionDatabaseLive.pipe(
            Layer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient)),
          ),
        ),
        Layer.provide(Layer.succeed(DatabaseConfig, { ...request, connectionString: url.href })),
      ),
    );
    return Context.get(services, GatewayAssertionRedemptionService);
  });
  return { admin, migrate, redemption, runtime };
});
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
);
const assertion = (jti: string, expiresAtEpochSeconds: number) => ({
  audience: 'assortment',
  expiresAtEpochSeconds,
  issuer: 'https://order-finalization.fixture.invalid',
  jti,
});

it.layer(services, { excludeTestServices: true })('Assortment durable gateway redemption', (suite) => {
  suite.effect(
    'assortment installs replay identity and exact pre-auth runtime grants through actual forward migrations',
    () =>
      fixture().pipe(
        Effect.flatMap((test) =>
          Effect.gen(function* migrateAndVerifyAuthority() {
            const [before] = yield* test.admin.unsafe<{ readonly count: number }>(
              'select count(*)::integer as count from drizzle.__drizzle_migrations_assortment',
            );
            yield* test.migrate;
            const [after] = yield* test.admin.unsafe<{ readonly count: number }>(
              'select count(*)::integer as count from drizzle.__drizzle_migrations_assortment',
            );
            expect(before?.count).toBeGreaterThan(0);
            expect(after).toEqual(before);
            const [authority] = yield* test.admin.unsafe(`
      select not c.relrowsecurity and not c.relforcerowsecurity as global_pre_auth,
        not has_table_privilege('ontos_runtime',c.oid,'SELECT,INSERT,DELETE,UPDATE,TRUNCATE,REFERENCES,TRIGGER') as no_shared_access,
        has_table_privilege('assortment_runtime',c.oid,'SELECT') as can_select,
        has_table_privilege('assortment_runtime',c.oid,'INSERT') as can_insert,
        has_table_privilege('assortment_runtime',c.oid,'DELETE') as can_delete,
        has_table_privilege('assortment_runtime',c.oid,'UPDATE') as can_update,
        has_table_privilege('assortment_runtime',c.oid,'TRUNCATE') as can_truncate,
        has_table_privilege('assortment_runtime',c.oid,'REFERENCES') as can_reference,
        has_table_privilege('assortment_runtime',c.oid,'TRIGGER') as can_trigger,
        not exists(select 1 from aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a where a.grantee=0) as no_public_acl,
        (select count(*)::integer from pg_constraint k where k.conrelid=c.oid and k.contype='u'
          and pg_get_constraintdef(k.oid)='UNIQUE (issuer, audience, jti)') as identity_count,
        (select count(*)::integer from pg_indexes where schemaname='assortment'
          and tablename='gateway_assertion_redemptions' and indexdef like '% USING btree (expires_at)') as expiry_indexes
      from pg_class c where c.oid='assortment.gateway_assertion_redemptions'::regclass`);
            expect(authority).toEqual({
              can_delete: true,
              can_insert: true,
              can_reference: false,
              can_select: true,
              can_trigger: false,
              can_truncate: false,
              can_update: false,
              expiry_indexes: 1,
              global_pre_auth: true,
              identity_count: 1,
              no_public_acl: true,
              no_shared_access: true,
            });
            expect(yield* test.runtime.unsafe('select jti from assortment.gateway_assertion_redemptions')).toEqual([]);
          }),
        ),
        Effect.scoped,
      ),
  );

  suite.effect(
    'assortment atomically rejects concurrent and cross-instance replay while separating audience identities',
    () =>
      fixture().pipe(
        Effect.flatMap((test) =>
          Effect.gen(function* concurrentDurableReplay() {
            const first = yield* test.redemption;
            const second = yield* test.redemption;
            const now = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000);
            const input = assertion('11111111-1111-4111-8111-111111111111', now + 300);
            const outcomes = yield* Effect.all(
              [first.consume(input).pipe(Effect.result), second.consume(input).pipe(Effect.result)],
              { concurrency: 2 },
            );
            expect(outcomes.filter(Result.isSuccess)).toHaveLength(1);
            const failures = outcomes.filter(Result.isFailure);
            expect(failures).toHaveLength(1);
            for (const failure of failures) {
              expect(Schema.is(GatewayAssertionReplayError)(failure.failure)).toBe(true);
            }
            const restarted = yield* test.redemption;
            const replay = yield* restarted.consume(input).pipe(Effect.result);
            expect(Result.isFailure(replay)).toBe(true);
            if (Result.isFailure(replay)) {
              expect(Schema.is(GatewayAssertionReplayError)(replay.failure)).toBe(true);
            }
            const foreign = yield* restarted.consume({ ...input, audience: 'other-owned-audience' }).pipe(Effect.flip);
            expect(Schema.is(GatewayAssertionReplayError)(foreign)).toBe(true);
            const rows = yield* test.runtime.unsafe(
              'select audience from assortment.gateway_assertion_redemptions order by audience',
            );
            expect(rows).toEqual([{ audience: input.audience }]);
            // The ledger identity still separates audiences, independently of this verifier's admission policy.
            yield* test.admin
              .unsafe(`insert into assortment.gateway_assertion_redemptions (issuer, audience, jti, expires_at)
              select issuer, 'other-owned-audience', jti, expires_at from assortment.gateway_assertion_redemptions`);
            expect(
              yield* test.runtime.unsafe(
                'select audience from assortment.gateway_assertion_redemptions order by audience',
              ),
            ).toEqual([{ audience: input.audience }, { audience: 'other-owned-audience' }]);
          }),
        ),
        Effect.scoped,
      ),
  );

  suite.effect('assortment rejects expired input before cleanup and fails closed when durable storage is absent', () =>
    fixture().pipe(
      Effect.flatMap((test) =>
        Effect.gen(function* expiryAndUnavailableStorage() {
          const redemption = yield* test.redemption;
          const now = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000);
          const expired = assertion(
            '22222222-2222-4222-8222-222222222222',
            now - GATEWAY_ASSERTION_CLOCK_SKEW_SECONDS - 1,
          );
          yield* test.admin.unsafe(
            'insert into assortment.gateway_assertion_redemptions(issuer,audience,jti,expires_at) values($1,$2,$3,$4)',
            [
              expired.issuer,
              expired.audience,
              expired.jti,
              DateTime.toDateUtc(DateTime.makeUnsafe(expired.expiresAtEpochSeconds * 1000)),
            ],
          );
          const rejected = yield* redemption.consume(expired).pipe(Effect.result);
          expect(Result.isFailure(rejected)).toBe(true);
          if (Result.isFailure(rejected)) {
            expect(Schema.is(GatewayAssertionReplayError)(rejected.failure)).toBe(true);
          }
          expect(yield* test.runtime.unsafe('select jti from assortment.gateway_assertion_redemptions')).toHaveLength(
            1,
          );
          yield* redemption.consume(assertion('33333333-3333-4333-8333-333333333333', now + 300));
          expect(
            yield* test.runtime.unsafe('select jti::text from assortment.gateway_assertion_redemptions order by jti'),
          ).toEqual([{ jti: '22222222-2222-4222-8222-222222222222' }, { jti: '33333333-3333-4333-8333-333333333333' }]);
          yield* test.admin.unsafe('drop table assortment.gateway_assertion_redemptions');
          const unavailable = yield* redemption
            .consume(assertion('44444444-4444-4444-8444-444444444444', now + 300))
            .pipe(Effect.result);
          expect(Result.isFailure(unavailable)).toBe(true);
          if (Result.isFailure(unavailable)) {
            expect(Schema.is(GatewayAssertionRedemptionUnavailableError)(unavailable.failure)).toBe(true);
          }
        }),
      ),
      Effect.scoped,
    ),
  );

  suite.effect('assortment rejects a correctly signed wrong-audience assertion without redeeming it', () =>
    fixture().pipe(
      Effect.flatMap((test) =>
        Effect.gen(function* rejectWrongAudience() {
          const redemption = yield* test.redemption;
          const now = Math.floor(DateTime.toEpochMillis(yield* DateTime.now) / 1000);
          const input = assertion(randomUUID(), now + 300);
          const snapshot = yield* makeApplicationCompositionSnapshotFixture(
            ['assortment'],
            ultramodernApiMarker.buildMarker,
          );
          const { privateKey, publicKey } = generateKeyPairSync('ed25519');
          const principalId = randomUUID();
          const header = Buffer.from(yield* encodeJson({ alg: 'EdDSA', kid: 'assortment-test', typ: 'JWT' })).toString(
            'base64url',
          );
          const claims = {
            aud: 'crm',
            compositionRevision: snapshot.composition.revision,
            exp: input.expiresAtEpochSeconds,
            iat: now,
            iss: input.issuer,
            jti: input.jti,
            principal: {
              authBindingId: randomUUID(),
              authContextRef: 'assortment-redemption-test',
              authMethod: 'session',
              principalId,
              tenantId: randomUUID(),
            },
            sub: principalId,
            targetBuildMarker: ultramodernApiMarker.buildMarker,
            ver: GATEWAY_ASSERTION_VERSION,
          };
          const signToken = Effect.fn('assortment.RedemptionNative.signToken')(function* signToken(
            tokenClaims: typeof claims,
          ) {
            const payload = Buffer.from(yield* encodeJson(tokenClaims)).toString('base64url');
            const signed = `${header}.${payload}`;
            return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString('base64url')}`;
          });
          const environment = {
            ONTOS_GATEWAY_ISSUER: input.issuer,
            ONTOS_GATEWAY_PUBLIC_JWKS: yield* encodeJson({
              keys: [{ ...publicKey.export({ format: 'jwk' }), alg: 'EdDSA', kid: 'assortment-test', use: 'sig' }],
            }),
          };
          const verification = (bearer: string) =>
            bindGatewayPrincipalVerifier('assortment', ultramodernApiMarker)
              .verifyAndRedeem(Redacted.make(`Bearer ${bearer}`), { environment, redemption })
              .pipe(
                Effect.provideService(
                  ActiveApplicationCompositionService,
                  makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
                ),
              );
          const failure = yield* verification(yield* signToken(claims)).pipe(Effect.flip);
          expect(Schema.is(ActionPrincipalScopeErrorSchema)(failure)).toBe(true);
          expect(yield* test.runtime.unsafe('select jti from assortment.gateway_assertion_redemptions')).toEqual([]);
          // The same identity with the owned audience still redeems through Assortment's verifier and durable store.
          yield* verification(yield* signToken({ ...claims, aud: 'assortment' }));
          expect(yield* test.runtime.unsafe('select jti::text from assortment.gateway_assertion_redemptions')).toEqual([
            { jti: input.jti },
          ]);
        }),
      ),
      Effect.scoped,
    ),
  );
});
