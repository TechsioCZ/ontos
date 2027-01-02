import { makeActiveApplicationCompositionService } from '../../src/modules/active-application-composition.ts';
import { eq, sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Deferred, Effect, Fiber, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeSystemPrincipalContextResolver } from '../../src/auth/system-principal-context.ts';
import { registerSystemWorkload } from '../../src/auth/system-workload-registration.ts';
import { trustVerifiedGatewayPrincipalContext } from '../../src/auth/system-principal-context-provenance.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { defineGlobalPolicy, denyPolicy } from '../../src/actions/policy.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import { applicationCompositionAuthority, coreRelations, dataAccessEvents } from '../../src/db/schema.ts';
import { captureRequestEvidence, CurrentRequestEvidence, storedEvidence } from '../../src/http/request-evidence.ts';
import {
  drainApplicationCompositionAuthority,
  lockApplicationCompositionPublication,
} from '../../src/modules/application-composition-authority.ts';
import { defineSystemModuleEntrypoint } from '../../src/modules/module-entrypoint.ts';
import { makeOperationalScopeRepository, makeOperationalScopeResolver } from '../../src/operations/context.ts';
import { makeTestOperationalScopeAccess } from '../../src/testing/access-gate.ts';
import { OperationContextUnavailable } from '../../src/operations/errors.ts';
import { defineRead } from '../../src/reads/definition.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { ReadHandlerUnavailable, ReadPermissionDenied, ReadPolicyDenied } from '../../src/reads/errors.ts';
import { testOperationalScopeResolver } from '../fixtures/operational-scope.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';
import { makeIsolatedNativeDatabaseFixture } from '../../src/testing/isolated-native-database.ts';
import { makeTestOperationOwner } from '../support/action-runtime-options.ts';
import { fixtureReadAccess } from '../support/access-declaration-fixtures.ts';

const readDatabaseClients = Effect.gen(function* acquireReadDatabaseClients() {
  const connections = yield* loadDatabaseConnectionPair({ envPath: '/dev/null' });
  const admin = yield* makeTestPgClient(connections.admin.connectionString);
  const runtime = yield* makeTestPgClient(connections.runtime.connectionString);
  return { admin, runtime };
});

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

it('standalone governed-read evidence permits no Action invocation and requires outcome fields', () => {
  const config = getTableConfig(dataAccessEvents);
  const column = (name: string) => config.columns.find((candidate) => candidate.name === name);
  expect(column('action_invocation_id')?.notNull).toBe(false);
  expect(column('outcome')?.notNull).toBe(true);
  expect(column('outcome_stage')?.notNull).toBe(true);
  expect(column('outcome_code')?.notNull).toBe(true);
});

const fixtureReadConnectionFailure = (cause: EffectDrizzleQueryError) =>
  Object.defineProperty(
    new OperationContextUnavailable({
      code: 'operation_context_unavailable',
      reason: 'Unable to observe the native Read fixture connection',
    }),
    'cause',
    { value: cause },
  );

it.layer(NodeCrypto.layer.pipe(Layer.provideMerge(NodeServices.layer)), { excludeTestServices: true })(
  'read runtime',
  (suite) => {
    suite.effect('commits live allowed evidence before releasing a governed read result', () =>
      Effect.gen(function* readRuntime1() {
        const { admin, runtime: runtimeClient } = yield* readDatabaseClients;
        const runtimeDatabase = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
        const tenantId = yield* nextUuid;
        const principalId = yield* nextUuid;
        const readKey = `core.shell.integration.${yield* nextUuid}`;
        const correlationId = yield* nextUuid;
        const registration = defineRead(
          {
            accessDeclaration: fixtureReadAccess('core.shell'),
            accessKind: 'list',
            entrypoint: defineSystemModuleEntrypoint({
              access: 'read',
              authorization: {
                kind: 'context_permission',
                permission: 'module.access',
              },
              entrypointKey: readKey,
              moduleKey: 'core.shell',
              role: 'api',
            }),
            evidencePolicy: {
              captureMode: 'metadata_only',
              policyKey: `${readKey}.v1`,
            },
            inputSchema: Schema.Struct({}),
            legalEntityScope: 'forbidden',
            owningModuleKey: 'core.shell',
            permissionTarget: 'module',
            policies: [],
            readKey,
            resultSchema: Schema.Array(Schema.String),
            schemaVersion: '1',
          },
          () => Effect.succeed({ evidence: { resultCount: 1 }, result: ['visible'] }),
          () => Effect.succeed({}),
          () => ({ kind: 'module', moduleId: 'core.shell' }),
        );

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* readRuntime2() {
            yield* admin.unsafe('delete from core.data_access_events where tenant_id = $1', [tenantId]);
            yield* admin.unsafe('delete from core.access_workload_bindings where tenant_id = $1', [tenantId]);
            yield* admin.unsafe('delete from core.principals where tenant_id = $1', [tenantId]);
            yield* admin.unsafe('delete from core.tenants where tenant_id = $1', [tenantId]);
          }).pipe(Effect.orDie),
        );

        yield* admin.unsafe(
          `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Read runtime tenant', 'active', 'en')`,
          [tenantId, `read-runtime-${tenantId}`],
        );
        yield* admin.unsafe(
          `insert into core.principals (principal_id, tenant_id, kind, display_name, status, system_workload_key) values ($1, $2, 'system', 'Read runtime principal', 'active', 'core.shell.read-runtime-job')`,
          [principalId, tenantId],
        );
        yield* admin.unsafe(
          `insert into core.access_workload_bindings (binding_id, incarnation, principal_id, tenant_id, workload_key, status)
           values ($1, $2, $3, $4, 'core.shell.read-runtime-job', 'active')`,
          [yield* nextUuid, yield* nextUuid, principalId, tenantId],
        );
        const contextAccess = {
          legalEntities: () => Effect.succeed([]),
          modules: () => Effect.succeed([]),
          resources: () => Effect.succeed([]),
          tenants: () => Effect.succeed([]),
        };
        const principal = yield* makeSystemPrincipalContextResolver({
          executor: runtimeDatabase,
        }).resolveEnrolled({
          registration: registerSystemWorkload({
            jobKey: 'core.shell.read-runtime-job',
          }),
          runReference: readKey,
          tenantId,
        });
        const runtime = makeReadRuntime(
          { executor: runtimeDatabase },
          openModuleEntrypointGateway,
          yield* makeOperationalScopeResolver(
            makeOperationalScopeRepository({ executor: runtimeDatabase }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
            makeTestOperationalScopeAccess(),
          ),
          contextAccess,
          {
            databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
            ownerRegistration: makeTestOperationOwner({ moduleId: 'core.shell', reads: [registration] })
              .ownerRegistration,
          },
        );
        const requestEvidence = yield* captureRequestEvidence({
          cookies: {},
          headers: { 'x-real-ip': '192.0.2.7' },
          method: 'POST',
          peerAddress: Option.none(),
          url: '/reads/list',
        });
        expect(
          yield* runtime
            .runRead({
              input: {},
              principal,
              registration,
              transport: { correlationId },
            })
            .pipe(Effect.provideService(CurrentRequestEvidence, requestEvidence)),
        ).toEqual(['visible']);
        const evidence = yield* admin.unsafe<{
          action_invocation_id: null;
          outcome: string;
          outcome_code: string;
          query_hash: null;
          request_evidence: unknown;
          result_count: number;
        }>(
          `select action_invocation_id, outcome, outcome_code, query_hash, request_evidence, result_count from core.data_access_events where tenant_id = $1 and evidence_policy_key = $2`,
          [tenantId, `${readKey}.v1`],
        );
        expect(evidence).toEqual([
          {
            action_invocation_id: null,
            outcome: 'allowed',
            outcome_code: 'read_allowed',
            query_hash: null,
            request_evidence: storedEvidence(requestEvidence, { authMethod: 'system' }),
            result_count: 1,
          },
        ]);
      }),
    );

    suite.effect(
      'holds native Read authority through owner work, refuses a Read drained during its Policies, and commits denial evidence under active authority',
      () =>
        Effect.gen(function* readCompositionFence() {
          const isolated = yield* makeIsolatedNativeDatabaseFixture({
            mode: 'empty',
            purpose: 'stabilization-1287-core-operation-fence',
          });
          yield* isolated.migrateCoreSchema();
          const admin = yield* makeTestPgClient(isolated.connections.admin.connectionString);
          const runtimeClient = yield* makeTestPgClient(isolated.connections.runtime.connectionString);
          const database = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
          const publisher = yield* makeTestDatabaseFromClient(admin, coreRelations);
          const tenantId = yield* nextUuid;
          const principalId = yield* nextUuid;
          const authBindingId = yield* nextUuid;
          const readKey = `core.shell.composition-read.${yield* nextUuid}`;
          yield* admin.unsafe(
            `insert into core.tenants (tenant_id, slug, name, status, default_locale) values ($1, $2, 'Read fence tenant', 'active', 'en')`,
            [tenantId, `read-fence-${tenantId}`],
          );
          yield* admin.unsafe(
            `insert into core.principals (principal_id, tenant_id, kind, display_name, status) values ($1, $2, 'human', 'Read fence principal', 'active')`,
            [principalId, tenantId],
          );
          yield* admin.unsafe(
            `insert into core.principal_auth_bindings (principal_auth_binding_id, tenant_id, principal_id, authentication_namespace_id, provider, provider_subject_id, subject_type, status) values ($1, $2, $3, 'read-fence.fixture', 'better_auth', $4, 'user', 'active')`,
            [authBindingId, tenantId, principalId, authBindingId],
          );
          const principal = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
            authBindingId,
            authContextRef: `better-auth-session:${authBindingId}`,
            authMethod: 'session',
            principalId,
            tenantId,
          });
          const ownerStarted = yield* Deferred.make<null>();
          const ownerRelease = yield* Deferred.make<null>();
          const ownerBackend = yield* Deferred.make<number>();
          const drainStarted = yield* Deferred.make<null>();
          const policyHeld = yield* Deferred.make<null>();
          const policyRelease = yield* Deferred.make<null>();
          let factoryCalls = 0;
          let handlerCalls = 0;
          let policyCalls = 0;
          let holdPolicy = false;
          let policyDenial = false;
          let ownerAuthorizationDecision: 'allowed' | 'denied' = 'allowed';
          const policy = defineGlobalPolicy<Readonly<Record<string, never>>>({
            evaluate: () =>
              Effect.gen(function* readPolicy() {
                policyCalls += 1;
                // Policies run before the owner transaction opens (no fence is held across their remote work).
                if (holdPolicy) {
                  yield* Deferred.succeed(policyHeld, null);
                  yield* Deferred.await(policyRelease);
                }
                if (policyDenial) {
                  return yield* denyPolicy('native-policy-denied', 'The owner Policy denies this admitted Read');
                }
                return yield* Effect.void;
              }),
            policyKey: `${readKey}.policy.v1`,
          });
          const registration = defineRead(
            {
              accessDeclaration: fixtureReadAccess('core.shell'),
              accessKind: 'list',
              entrypoint: defineSystemModuleEntrypoint({
                access: 'read',
                authorization: { kind: 'context_permission', permission: 'module.access' },
                entrypointKey: readKey,
                moduleKey: 'core.shell',
                role: 'api',
              }),
              evidencePolicy: { captureMode: 'metadata_only', policyKey: `${readKey}.v1` },
              inputSchema: Schema.Struct({}),
              legalEntityScope: 'forbidden',
              owningModuleKey: 'core.shell',
              permissionTarget: 'module',
              policies: [{ denialStatus: 422, policyKey: policy.policyKey }],
              readKey,
              resultSchema: Schema.Array(Schema.String),
              schemaVersion: '1',
            },
            () =>
              Effect.sync(() => {
                handlerCalls += 1;
                return { evidence: { resultCount: 1 }, result: ['visible'] };
              }),
            (transaction) =>
              Effect.gen(function* nativeReadFactory() {
                factoryCalls += 1;
                const [backend] = yield* transaction
                  .select({ pid: sql<number>`pg_backend_pid()` })
                  .from(applicationCompositionAuthority)
                  .pipe(Effect.mapError(fixtureReadConnectionFailure));
                // The first owner transaction stays open so the test can observe it fencing a drain.
                if (factoryCalls === 1) {
                  yield* Deferred.succeed(ownerBackend, Option.getOrThrow(Option.fromNullishOr(backend)).pid);
                  yield* Deferred.succeed(ownerStarted, null);
                  yield* Deferred.await(ownerRelease);
                }
                return {};
              }),
            () => ({ kind: 'module', moduleId: 'core.shell' }),
            undefined,
            [policy],
          );
          const owner = makeTestOperationOwner({ moduleId: 'core.shell', reads: [registration] });
          const replacement = makeTestOperationOwner({
            compositionLabel: 'replacement',
            moduleId: 'core.shell',
            reads: [registration],
          });
          const snapshot = yield* owner.snapshot;
          const nextSnapshot = yield* replacement.snapshot;
          let currentSnapshot = snapshot;
          const { revision } = snapshot.composition;
          const nextRevision = nextSnapshot.composition.revision;
          const now = snapshot.observedAt;
          const validUntil = DateTime.toDateUtc(snapshot.validUntil);
          yield* isolated.publishInitialComposition(snapshot);
          const contextAccess = {
            legalEntities: () => Effect.succeed([]),
            modules: () => Effect.succeed([]),
            resources: () => Effect.succeed([]),
            tenants: () => Effect.succeed([]),
          };
          const runtime = makeReadRuntime(
            { executor: database },
            openModuleEntrypointGateway,
            testOperationalScopeResolver,
            contextAccess,
            {
              applicationComposition: makeActiveApplicationCompositionService(Effect.sync(() => currentSnapshot)),
              databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
              expectedDeployment: owner.expectedDeployment,
              ownerAuthorizationOverlay: {
                authorize: () => Effect.sync(() => ownerAuthorizationDecision),
              },
              ownerRegistration: owner.ownerRegistration,
            },
          );
          const run = (signedRevision: string) =>
            nextUuid.pipe(
              Effect.flatMap((correlationId) =>
                runtime.runRead({
                  input: {},
                  principal: trustVerifiedGatewayPrincipalContext(principal, signedRevision),
                  registration,
                  transport: { correlationId },
                }),
              ),
            );
          yield* Effect.scoped(
            Effect.gen(function* verifyReadCompositionFence() {
              const read = yield* run(revision).pipe(Effect.forkScoped);
              yield* Deferred.await(ownerStarted);
              const ownerPid = yield* Deferred.await(ownerBackend);
              const drain = yield* publisher
                .transaction(
                  Effect.fn(function* drainWithNativeReadInFlight(transaction) {
                    yield* Deferred.succeed(drainStarted, null);
                    yield* drainApplicationCompositionAuthority(transaction, revision);
                  }),
                )
                .pipe(Effect.forkScoped);
              yield* Deferred.await(drainStarted);
              let blocked = false;
              for (let observation = 0; observation < 1000 && !blocked; observation += 1) {
                const [status] = yield* publisher.execute<{ readonly blocked: boolean }>(
                  sql`select exists (
                select 1 from pg_locks where locktype = 'advisory' and not granted
                  and ${ownerPid} = any(pg_blocking_pids(pid))
              ) as blocked`,
                  'objects',
                );
                blocked = status?.blocked === true;
              }
              expect(blocked).toBe(true);
              expect(drain.pollUnsafe()).toBeUndefined();
              // Authorization and Policies ran before the owner transaction opened; only owner work holds the fence.
              expect(policyCalls).toBe(1);
              expect(factoryCalls).toBe(1);
              expect(handlerCalls).toBe(0);
              yield* Deferred.succeed(ownerRelease, null);
              // The drain waited only for owner work. Once that commits, the drain takes the composition before the
              // Read's post-commit evidence can re-take its fence, so that phase finds the revision drained: a
              // retired composition is never served, even to a Read whose owner work already ran.
              yield* Fiber.join(drain);
              expect(Schema.is(ReadHandlerUnavailable)(yield* read.pipe(Fiber.join, Effect.flip))).toBe(true);
              expect(handlerCalls).toBe(1);
            }).pipe(Effect.ensuring(Deferred.succeed(ownerRelease, null))),
          );
          expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(run(revision)))).toBe(true);
          const authorityCases = [
            { phase: 'sealed' as const, revision, validUntil },
            { phase: 'migrated' as const, revision, validUntil },
            { phase: 'active' as const, revision: nextRevision, validUntil },
            {
              phase: 'active' as const,
              revision,
              validUntil: now.pipe(DateTime.subtract({ seconds: 1 }), DateTime.toDateUtc),
            },
          ];
          for (const values of authorityCases) {
            yield* publisher.transaction(
              Effect.fn(function* changeReadAuthorityFixture(transaction) {
                yield* lockApplicationCompositionPublication(transaction);
                yield* transaction
                  .update(applicationCompositionAuthority)
                  .set(values)
                  .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
              }),
            );
            expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(run(revision)))).toBe(true);
          }
          expect(factoryCalls).toBe(1);
          expect(handlerCalls).toBe(1);
          expect(policyCalls).toBe(1);
          yield* publisher.transaction(
            Effect.fn(function* admitNextReadFixture(transaction) {
              yield* lockApplicationCompositionPublication(transaction);
              yield* transaction
                .update(applicationCompositionAuthority)
                .set({ phase: 'active', revision: nextRevision, validUntil })
                .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
            }),
          );
          currentSnapshot = nextSnapshot;
          expect(yield* run(nextRevision)).toEqual(['visible']);
          expect(factoryCalls).toBe(2);
          expect(handlerCalls).toBe(2);
          expect(policyCalls).toBe(2);
          policyDenial = true;
          expect(Schema.is(ReadPolicyDenied)(yield* Effect.flip(run(nextRevision)))).toBe(true);
          policyDenial = false;
          ownerAuthorizationDecision = 'denied';
          expect(Schema.is(ReadPermissionDenied)(yield* Effect.flip(run(nextRevision)))).toBe(true);
          expect(factoryCalls).toBe(2);
          expect(handlerCalls).toBe(2);
          expect(policyCalls).toBe(4);
          const evidence = yield* admin.unsafe<{ readonly outcome: string; readonly outcome_code: string }>(
            'select outcome, outcome_code from core.data_access_events where tenant_id = $1 order by occurred_at, data_access_event_id',
            [tenantId],
          );
          // The fenced-out Read records nothing; the next revision's allowed Read and both refusals are recorded.
          expect(evidence).toEqual([
            { outcome: 'allowed', outcome_code: 'read_allowed' },
            { outcome: 'denied', outcome_code: 'native-policy-denied' },
            { outcome: 'denied', outcome_code: 'read_permission_denied' },
          ]);
          // A composition drained while a Read's Policies still run is never served to it: the owner transaction's
          // fence refuses the drained revision, so the Read ends unavailable and no owner work runs.
          ownerAuthorizationDecision = 'allowed';
          holdPolicy = true;
          yield* Effect.scoped(
            Effect.gen(function* drainDuringPolicies() {
              const read = yield* run(nextRevision).pipe(Effect.flip, Effect.forkScoped);
              yield* Deferred.await(policyHeld);
              yield* publisher.transaction(
                Effect.fn(function* drainWhilePoliciesRun(transaction) {
                  yield* drainApplicationCompositionAuthority(transaction, nextRevision);
                }),
              );
              yield* Deferred.succeed(policyRelease, null);
              expect(Schema.is(ReadHandlerUnavailable)(yield* Fiber.join(read))).toBe(true);
              expect(factoryCalls).toBe(2);
              expect(handlerCalls).toBe(2);
            }).pipe(Effect.ensuring(Deferred.succeed(policyRelease, null))),
          );
        }),
    );
  },
);
