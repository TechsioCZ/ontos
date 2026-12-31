import { nativeHttpScenario } from './support/native-http-platform.mts';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { TrustedPrincipalContextSchema, withTrustedClock } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { installOperationalScope, provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import {
  grantTestTenantRoleAccess,
  liveFixtureSpiceDb,
  writeTestTenantScopes,
} from '@app/core-runtime/testing/tenant-access';
import { makeApiKeyGatewayNativeFixture } from '@app/shell-super-app/testing/api-key-gateway-native';
import { SymmyJobStatusResponseSchema } from '@app/symmy-integration/api/symmy-job-status';

import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { assert, expect, it } from 'effect-rstest';
import { Config, Duration, Effect, Match, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import {
  internalProductSource,
  makeInternalC14ProductRouteTemplate,
  makeInternalC14ReplayBody,
  productRecordId,
} from './support/symmy-c14-product-plan.mts';
import { nativePortList } from './support/native-fixture-ports.mts';
import {
  SymmyC14ProductFixtureUnavailable,
  buildProductOwner,
  buildProductWorker,
  encodeProductComposition,
  productComposition,
  startProductOwner,
  startProductWorker,
} from './support/symmy-c14-product-runtime.mts';
import { SymmyJobRetentionPolicySchema } from '../../verticals/symmy-integration/shared/domain/symmy-job-retention.ts';
import type { SymmyJobRetentionPolicy } from '../../verticals/symmy-integration/shared/domain/symmy-job-retention.ts';
import { symmyIntegrationRelations } from '../../verticals/symmy-integration/src/db/schema.ts';
import { SymmyRouteEnrollmentRequestSchema } from '../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts';
import type { SymmyRouteEnrollmentRequest } from '../../verticals/symmy-integration/src/ops/symmy-route-enrollment.ts';
import { grantSymmyExecutorWorkloads } from '../../verticals/symmy-integration/src/ops/symmy-executor-workloads.ts';
import { enableSymmyRoute } from '../../verticals/symmy-integration/src/ops/symmy-route-enrollment-store.ts';

const workerKey = 'integration.symmy.execute-symmy-job';
const enrollmentCapability = 'core.identity.system-workload-enrollment.change';
const operatorRef = 'operator:internal-c14';
const catalogModule = 'commerce.catalog';
const symmyAppId = 'symmy-integration';

const RouteIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('SymmyEnrolledRouteId'));
const JobIdSchema = SymmyJobStatusResponseSchema.members[0].fields.jobId;
const AcceptedSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.Literal('queued') });
const JobSchema = Schema.Struct({ jobId: JobIdSchema, status: Schema.String });
const RecordsSchema = Schema.Array(
  Schema.Struct({ change: Schema.String, route_id: RouteIdSchema, stated_operator_ref: Schema.String }),
);
const ProductsSchema = Schema.Struct({
  products: Schema.Array(Schema.Struct({ sourceRecordId: Schema.String.pipe(Schema.brand('SourceRecordId')) })),
});
const terminal: ReadonlySet<string> = new Set([
  'completed_all',
  'completed_partial',
  'completed_none',
  'indeterminate',
  'blocked',
]);

const seedPrincipal = Effect.fn('SymmyC14RouteEnrollment.seedPrincipal')(function* seedPrincipal(
  admin: PgClient.PgClient,
  tenantId: string,
  kind: 'human' | 'integration',
) {
  const principalId = randomUUID();
  yield* admin`insert into core.principals(principal_id,tenant_id,kind,status,display_name) values(${principalId},${tenantId},${kind},'active','INTERNAL_C14 route enrollment principal')`;
  return { principalId, tenantId };
});
const bindAuth = (
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  subjectType: 'api_key' | 'user',
  providerSubjectId: string,
) =>
  admin`insert into core.principal_auth_bindings(principal_auth_binding_id,tenant_id,principal_id,authentication_namespace_id,provider,subject_type,provider_subject_id,status)
    values(${randomUUID()},${principal.tenantId},${principal.principalId},${STAFF_AUTHENTICATION_NAMESPACE_ID},'better_auth',${subjectType},${providerSubjectId},'active')`;

/** One more provider key of the principal, stored as the provider stores it: only its SHA-256 lookup hash. */
const addProviderKey = Effect.fn('SymmyC14RouteEnrollment.addProviderKey')(function* addProviderKey(
  admin: PgClient.PgClient,
  principal: { readonly principalId: string; readonly tenantId: string },
  providerUserId: string,
) {
  const providerKeyId = randomUUID();
  const secret = `ontos_${randomBytes(32).toString('base64url')}`;
  const hash = createHash('sha256').update(secret).digest('base64url');
  yield* admin`insert into auth.apikey(id,name,reference_id,key,enabled,created_at,updated_at)
    values(${providerKeyId},'INTERNAL_C14 second key',${providerUserId},${hash},true,now(),now())`;
  yield* bindAuth(admin, principal, 'api_key', providerKeyId);
  return { providerKeyId, secret };
});

/**
 * Enables one route as `integration.symmy.manage-symmy-routes` does: in the administrator's Tenant scope under the
 * runtime role, through the same store, with its retention as route data. Returns the receipt or the refusal.
 */
const enableRoute = Effect.fn('SymmyC14RouteEnrollment.enable')(function* enableRoute(input: {
  readonly administrator: OperationalScope;
  readonly contracts: Parameters<typeof enableSymmyRoute>[1]['contracts'];
  readonly request: SymmyRouteEnrollmentRequest;
  readonly retentionPolicy: Option.Option<SymmyJobRetentionPolicy>;
  readonly runtime: PgClient.PgClient;
}) {
  const { request, retentionPolicy } = input;
  const database = yield* makeWithDefaults({ relations: symmyIntegrationRelations }).pipe(
    Effect.provideService(PgClient.PgClient, input.runtime),
  );
  return yield* database.transaction((transaction) =>
    installOperationalScope(transaction, input.administrator, defineDatabaseIdentityEnrollment([]))
      .pipe(
        Effect.flatMap((executor) => {
          const attribution = { operatorRef, reason: 'INTERNAL_C14 enrolls the products routes of a fresh Tenant' };
          return enableSymmyRoute(executor, {
            attribution,
            change: { kind: 'enroll' },
            contracts: input.contracts,
            grantExecutorWorkloads: (needed) =>
              grantSymmyExecutorWorkloads(executor, { ...needed, attribution, scope: input.administrator }),
            priceReadSource: Option.none(),
            request,
            retentionPolicy,
          });
        }),
      )
      .pipe(withTrustedClock(transaction)),
  );
});

it.layer(nativeHttpScenario, { excludeTestServices: true })((suite) => {
  suite.effect(
    'INTERNAL_C14 a fresh Tenant whose administrator enrolled its routes imports one Product through the Shell and reads it back',
    () =>
      Effect.scoped(
        Effect.gen(function* enrolledProductImport() {
          const [catalogPort, symmyPort, marketPort, pricingPort] = yield* nativePortList(4);
          assert.isDefined(catalogPort);
          assert.isDefined(symmyPort);
          assert.isDefined(marketPort);
          assert.isDefined(pricingPort);
          const { contracts, snapshot } = yield* productComposition({
            catalog: `http://127.0.0.1:${catalogPort}/`,
            'commerce-market-catalog': `http://127.0.0.1:${marketPort}/`,
            pricing: `http://127.0.0.1:${pricingPort}/`,
            [symmyAppId]: `http://127.0.0.1:${symmyPort}/`,
          });
          const catalog = contracts.find(({ deployment }) => deployment.appId === 'catalog');
          const symmy = contracts.find(({ deployment }) => deployment.appId === symmyAppId);
          assert.isOk(catalog);
          assert.isOk(symmy);
          const isolated = yield* makeIsolatedNativeDatabaseFixture({
            compositionSnapshot: snapshot,
            mode: 'schema-only',
            purpose: 'implementation-1096-registered-workload-gateway',
          });
          const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
          const runtime = yield* PgClient.make({ url: Redacted.make(isolated.connections.runtime.connectionString) });
          // Only Symmy calls through the gateway on this path: the Shell mounts once its one relay source is bound.
          const shell = yield* makeApiKeyGatewayNativeFixture({
            ownedDatabase: isolated,
            productionGate: true,
            relaySource: { sourceAppId: symmyAppId },
            snapshotJson: yield* encodeProductComposition(snapshot),
          });

          // A fresh Tenant with its company, modules and the Symmy API-key principal; its system worker is enrolled below.
          const tenantId = randomUUID();
          const slug = `internal-c14-enrollment-${tenantId}`;
          yield* admin`insert into core.tenants(tenant_id,name,slug,status,default_locale) values(${tenantId},'INTERNAL_C14 route enrollment',${slug},'active','en')`;
          const legalEntityId = randomUUID();
          yield* admin`insert into core.legal_entities(legal_entity_id,tenant_id,legal_name,registration_country,registration_number,status) values(${legalEntityId},${tenantId},'INTERNAL_C14 enrolled company','CZ','INTERNAL_C14','active')`;
          for (const module of snapshot.composition.modules) {
            yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},${module.moduleId},'active')`;
          }
          // The enrollment capability is Core's own (core.identity), and a role cell is usable only where its owning module
          // is installed in the scope (access_grant#use needs access_capability#available). The composition installs only
          // its verticals, so the Tenant installs Core's identity module, as the approvals owner runner does.
          yield* admin`insert into core.tenant_module_states(tenant_id,module_key,state) values(${tenantId},'core.identity','active')`;
          const issuer = yield* seedPrincipal(admin, tenantId, 'human');
          yield* bindAuth(admin, issuer, 'user', shell.providerUserId);
          // The access scopes and Ready fences Core's Tenant bootstrap writes: every governed Action holds the Tenant's
          // fence, the admission and the owner writes included, so a Tenant without them answers each with 503. Core
          // installs a scope only for an enrolled database identity, so they are written through the clone's runtime
          // login; the administrative login holds no scope authority and is refused.
          yield* testCoreDatabase.pipe(
            Effect.provideService(PgClient.PgClient, runtime),
            Effect.flatMap((core) =>
              writeTestTenantScopes(core, {
                legalEntityIds: [legalEntityId],
                principalId: issuer.principalId,
                tenantId,
              }),
            ),
          );
          yield* provisionFixtureStaffSearch({
            principalId: issuer.principalId,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
            snapshot,
            tenantId,
          });
          const integration = yield* seedPrincipal(admin, tenantId, 'integration');
          const integrationWorkloads = [
            'integration.symmy-admit',
            'integration.symmy-poll',
            'commerce.catalog.symmy-product-import',
            'commerce.catalog.symmy-product-read',
            'commerce.catalog.symmy-variant-gtin',
            'commerce.catalog.symmy-variant-gtin-read',
            'commerce.catalog.symmy-variant-localized-facts',
            'commerce.pricing.source-write',
            'commerce.market-catalog.source-read',
          ];
          // The owner workloads the Symmy executor calls under: binding them is not yet governed on main, so they stay
          // test SQL. The system Principal itself and its job key come from Core's enrollment Action below.
          const systemOwnerWorkloads = [
            'commerce.catalog.symmy-product-import',
            'commerce.catalog.symmy-product-read',
            'commerce.catalog.symmy-variant-gtin',
            'commerce.catalog.symmy-variant-gtin-read',
            'commerce.catalog.symmy-variant-gtin-recovery',
            'commerce.catalog.symmy-variant-localized-facts',
            'commerce.catalog.symmy-variant-localized-facts-recovery',
            'commerce.pricing.source-write',
            'commerce.pricing.source-read',
            'commerce.market-catalog.source-read',
          ];
          const bindWorkloads = Effect.fn('SymmyC14RouteEnrollment.bindWorkloads')(function* bindWorkloads(
            principal: { readonly principalId: string },
            workloads: readonly string[],
          ) {
            for (const workload of workloads) {
              // A workload acts in a company only through its active company registration (demo line).
              const bindingId = randomUUID();
              yield* admin`insert into core.access_workload_bindings(binding_id,incarnation,tenant_id,principal_id,workload_key,status) values(${bindingId},${randomUUID()},${tenantId},${principal.principalId},${workload},'active')`;
              yield* admin`insert into core.access_workload_company_bindings(company_binding_id,incarnation,tenant_id,workload_binding_id,legal_entity_id,status)
              values(${randomUUID()},${randomUUID()},${tenantId},${bindingId},${legalEntityId},'active')`;
            }
          });
          yield* bindWorkloads(integration, integrationWorkloads);
          const key = yield* shell.issueFixtureProviderKey({ ...integration, issuerPrincipalId: issuer.principalId });
          yield* bindAuth(admin, integration, 'api_key', key.providerKeyId);
          yield* key.acknowledgeBinding;
          // Symmy's own module key, provisioned by the platform for its module principal.
          const moduleKey = yield* shell.provisionRelaySource();
          assert.isTrue(moduleKey.principalId !== issuer.principalId);
          assert.isTrue(moduleKey.providerKeyId !== key.providerKeyId);

          // The Tenant's administrator enrolls the Tenant's system Principal for the Symmy job through Core's Action, in
          // the staff session the Shell issued for that human: a replay with the same key answers the same enrollment.
          // Demo line: the role rows are written through the clone's runtime login, as every demo caller writes them.
          yield* grantTestTenantRoleAccess({
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            holders: [{ capabilityKeys: [enrollmentCapability], principalId: issuer.principalId }],
            legalEntityIds: [legalEntityId],
            spiceDb: yield* liveFixtureSpiceDb(
              yield* Config.all({
                SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
                SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
                SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
              }),
            ),
            tenantId,
            writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          });
          const enrollmentRequest = {
            idempotencyKey: 'INTERNAL_C14_SYSTEM_WORKLOAD_ENROLLMENT',
            payload: {
              _tag: 'ENROLL',
              moduleKey: 'integration.symmy',
              reason: 'INTERNAL_C14 the Tenant runs its Symmy jobs',
              workloadKey: workerKey,
            },
          } as const;
          const enrollment = yield* shell.changeFixtureSystemWorkloadEnrollment(enrollmentRequest).pipe(
            Effect.flatMap((answer) =>
              Match.value(answer).pipe(
                Match.tag('ENROLLED', (enrolled) => Effect.succeed(enrolled)),
                Match.orElse(({ _tag }) =>
                  Effect.fail(new SymmyC14ProductFixtureUnavailable({ message: `The enrollment answered ${_tag}` })),
                ),
              ),
            ),
          );
          expect(yield* shell.changeFixtureSystemWorkloadEnrollment(enrollmentRequest)).toEqual(enrollment);
          const held = yield* admin<{
            readonly workload_key: string;
          }>`select workload_key from core.access_workload_bindings
          where tenant_id = ${tenantId} and principal_id = ${enrollment.principalId} and status = 'active'`;
          expect(held.map(({ workload_key }) => workload_key)).toEqual([workerKey]);
          yield* bindWorkloads(enrollment, systemOwnerWorkloads);

          // The Tenant administrator enrolls the products route pair in its own scope; nothing writes the routes otherwise.
          const productsRouteId = randomUUID();
          const productsReadRouteId = randomUUID();
          const sourceRouteId = randomUUID();
          const lifecyclePolicy = { policyId: 'INTERNAL_C14_ENROLLED_PRODUCTS', revision: 'v1' };
          const retention = Option.some(
            yield* Schema.decodeUnknownEffect(SymmyJobRetentionPolicySchema)({
              ...lifecyclePolicy,
              governanceLegalEntityId: legalEntityId,
              retentionMs: Duration.toMillis(Duration.minutes(1)),
              routeId: productsRouteId,
              targetLegalEntityId: legalEntityId,
              tenantId,
            }),
          );
          const administrator: OperationalScope = {
            ...(yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
              authBindingId: randomUUID(),
              authContextRef: 'better-auth-session:internal-c14-route-enrollment',
              authMethod: 'session',
              legalEntityId,
              principalId: issuer.principalId,
              tenantId,
            })),
            audience: symmyAppId,
            correlationId: 'internal-c14-route-enrollment',
          };
          const environment = {
            APP_ENV_PATH: '/dev/null',
            DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
            DATABASE_URL: isolated.connections.runtime.connectionString,
            ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
            ONTOS_C14_TRACE_PROBLEMS: 'true',
            ONTOS_GATEWAY_ISSUER: shell.issuer,
            ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
            ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
          };
          const routeRequest = {
            mappingVersion: internalProductSource.mappingVersion,
            principalId: integration.principalId,
            routeRevision: internalProductSource.routeRevision,
            tenantId,
          };
          const productsRoute = {
            ...routeRequest,
            configuration: makeInternalC14ProductRouteTemplate({
              marketId: randomUUID(),
              sourceRouteId,
              unitRef: {
                moduleId: catalogModule,
                resourceId: randomUUID(),
                resourceType: 'commerce.catalog.product-unit',
                tenantId,
              },
            }),
            legalEntityId,
            lifecyclePolicy,
            routeId: productsRouteId,
            routeKey: 'productsBatch',
          };
          const readRoute = {
            ...routeRequest,
            configuration: {
              items: [
                {
                  effects: [
                    {
                      effectKey: 'catalog-source-read',
                      operation: {
                        entrypointKey: 'commerce.catalog.api.catalog-source-product-page',
                        moduleId: catalogModule,
                        schemaVersion: '1',
                      },
                    },
                  ],
                  itemKey: 'source-product-read',
                  source: {
                    entityKind: 'PRODUCT',
                    issuerId: internalProductSource.issuerId,
                    sourceNamespace: internalProductSource.namespace,
                    sourceRecordId: productRecordId(internalProductSource.productIdentifier),
                  },
                },
              ],
              sourceRouteId,
            },
            routeId: productsReadRouteId,
            routeKey: 'adminProducts',
          };
          const decodeRequest = Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema);
          const [productsRequest, readRequest] = yield* Effect.all([
            decodeRequest(productsRoute),
            decodeRequest(readRoute),
          ]);
          const enable = (
            request: SymmyRouteEnrollmentRequest,
            retentionPolicy: Option.Option<SymmyJobRetentionPolicy>,
          ) => enableRoute({ administrator, contracts, request, retentionPolicy, runtime });
          const enrolled = yield* enable(productsRequest, retention);
          expect(enrolled).toMatchObject({ outcome: 'enrolled', routeId: productsRouteId });
          expect(yield* enable(readRequest, Option.none())).toMatchObject({
            outcome: 'enrolled',
            routeId: productsReadRouteId,
          });
          // The replay names the token the enrollment reported, as the route has not changed since.
          expect(yield* enable(productsRequest, retention)).toMatchObject({
            changeToken: enrolled.changeToken,
            outcome: 'unchanged',
            routeId: productsRouteId,
          });
          // Each applied enrollment is recorded once with its operator; the unchanged replay records nothing.
          const recorded =
            yield* admin`select change, route_id, stated_operator_ref from symmy_integration.route_enrollment_records where tenant_id=${tenantId} order by recorded_at, record_id`.pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(RecordsSchema)),
            );
          expect(recorded).toEqual([
            { change: 'enroll', route_id: productsRouteId, stated_operator_ref: operatorRef },
            { change: 'enroll', route_id: productsReadRouteId, stated_operator_ref: operatorRef },
          ]);

          const [catalogArtifacts, symmyArtifacts] = yield* Effect.all([
            buildProductOwner(catalog),
            buildProductOwner(symmy),
          ]);
          yield* startProductOwner({
            artifacts: catalogArtifacts,
            contract: catalog,
            environment,
            port: catalogPort,
            prefix: '/catalog-api',
          });
          const symmyReceiver = yield* startProductOwner({
            artifacts: symmyArtifacts,
            contract: symmy,
            environment,
            moduleKey: moduleKey.secret,
            port: symmyPort,
            prefix: '/symmy-integration-api',
          });

          // One Product import through the real ingress, executed by the real worker to a terminal job.
          const client = yield* HttpClient.HttpClient;
          const headers = { 'x-api-key': Redacted.value(key.secret) };
          const admitted = yield* client.post(`${shell.baseUrl}/api/symmy/v1/products/batch`, {
            body: yield* HttpBody.json(makeInternalC14ReplayBody()),
            headers: { ...headers, 'idempotency-key': 'INTERNAL_C14_ENROLLED_PRODUCT' },
          });
          if (admitted.status !== 202) {
            return yield* new SymmyC14ProductFixtureUnavailable({
              message: `Admission answered ${String(admitted.status)}: ${yield* admitted.text}; Symmy: ${yield* symmyReceiver.diagnostic}`,
            });
          }
          const accepted = yield* admitted.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AcceptedSchema)));
          const worker = yield* startProductWorker(
            yield* buildProductWorker(symmy),
            { ...environment, ONTOS_C14_WORKER_CLAIM_OWNER: 'INTERNAL_C14_ENROLLED_PRODUCT_WORKER' },
            moduleKey.secret,
          );
          const readJob = client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${accepted.jobId}`, { headers }).pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(Schema.decodeUnknownEffect(JobSchema)),
          );
          let job = yield* readJob;
          for (let attempt = 0; attempt < 600 && !terminal.has(job.status); attempt += 1) {
            yield* Effect.sleep(Duration.millis(100));
            job = yield* readJob;
          }
          if (!terminal.has(job.status)) {
            return yield* new SymmyC14ProductFixtureUnavailable({
              message: `The job stayed ${job.status}; worker: ${yield* worker.diagnostic}`,
            });
          }
          expect(job).toEqual({ jobId: accepted.jobId, status: 'completed_all' });

          const exported = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/products`, { headers });
          expect(exported.status).toBe(200);
          const products = yield* exported.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ProductsSchema)));
          expect(products.products.map(({ sourceRecordId }) => sourceRecordId)).toEqual([
            productRecordId(internalProductSource.productIdentifier),
          ]);

          // A second key of the same integration (its E2E key, a rotation overlap): stored only hashed, bound to the same
          // principal, and acting with exactly the first key's authority. The job and idempotency key are the principal's.
          const secondKey = yield* addProviderKey(admin, integration, shell.providerUserId);
          const secondHeaders = { 'x-api-key': secondKey.secret };
          const readJobWith = (keyHeaders: Record<string, string>, jobId: string) =>
            client.get(`${shell.baseUrl}/api/symmy/v1/jobs/${jobId}`, { headers: keyHeaders });
          const jobBySecondKey = yield* readJobWith(secondHeaders, accepted.jobId);
          expect(jobBySecondKey.status).toBe(200);
          expect(yield* jobBySecondKey.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(JobSchema)))).toEqual(job);
          const replayedBySecondKey = yield* client.post(`${shell.baseUrl}/api/symmy/v1/products/batch`, {
            body: yield* HttpBody.json(makeInternalC14ReplayBody()),
            headers: { ...secondHeaders, 'idempotency-key': 'INTERNAL_C14_ENROLLED_PRODUCT' },
          });
          expect(replayedBySecondKey.status).toBe(202);
          expect(
            yield* replayedBySecondKey.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(AcceptedSchema))),
          ).toEqual(accepted);
          const exportedBySecondKey = yield* client.get(`${shell.baseUrl}/api/symmy/v1/admin/products`, {
            headers: secondHeaders,
          });
          expect(exportedBySecondKey.status).toBe(200);
          expect(
            yield* exportedBySecondKey.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(ProductsSchema))),
          ).toEqual(products);

          // Revoking the first key refuses it on the next request; the second key keeps working.
          yield* admin`update core.principal_auth_bindings set status='revoked', revoked_at=now(), updated_at=now(),
            binding_revision=binding_revision+1
          where tenant_id=${tenantId} and principal_id=${integration.principalId} and provider_subject_id=${key.providerKeyId}`;
          expect((yield* readJobWith(headers, accepted.jobId)).status).toBe(401);
          expect((yield* readJobWith(secondHeaders, accepted.jobId)).status).toBe(200);

          // A key of another integration of the same Tenant, holding the same connector workloads, never reads this
          // integration's job: jobs belong to the principal, not to whoever holds a workload.
          const otherIntegration = yield* seedPrincipal(admin, tenantId, 'integration');
          yield* bindWorkloads(otherIntegration, ['integration.symmy-admit', 'integration.symmy-poll']);
          const otherKey = yield* addProviderKey(admin, otherIntegration, shell.providerUserId);
          expect((yield* readJobWith({ 'x-api-key': otherKey.secret }, accepted.jobId)).status).toBe(404);
          return yield* Effect.void;
        }),
      ),
    360_000,
  );
});
