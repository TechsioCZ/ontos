/**
 * CI-only: actual platform registration, protected manageRoutes and the compiled public HTTP route.
 * A normal creator owns the same isolated database; real owner actions create a PERSON/profile,
 * and the separate native Privacy fixture governs NAME_ONLY release. No source identity is invented.
 */
import { SymmyCustomerExportResponseSchema } from '../../api/symmy/customer-export-public-contract.ts';
import {
  EnsureRetailCustomerProfilePayloadSchema,
  EnsureRetailCustomerProfileResultSchema,
} from '@app/commerce-customer-context/actions/ensure-retail-customer-profile';
import { executeEnsureRetailCustomerProfileWithAuthorization } from '@app/commerce-customer-context/api/ensure-retail-customer-profile-action/client';
import {
  CreateCounterpartyPurchasingProfilePayloadSchema,
  CreateCounterpartyPurchasingProfileResultSchema,
} from '@app/commerce-customer-context/actions/create-counterparty-purchasing-profile';
import { executeCreateCounterpartyPurchasingProfileWithAuthorization } from '@app/commerce-customer-context/api/create-counterparty-purchasing-profile-action/client';
import { makeActiveApplicationCompositionService, registerIntegrationWorkloadsAction } from '@app/core-runtime';
import {
  AccessWorkloadCompanyBindingIdSchema,
  makeAccessWorkloadCompanyBindingDrizzleStore,
} from '@app/core-runtime/access/enforcement';
import { loadInternalWorkloadBindings } from '@app/core-runtime/auth/module-credentials';
import { GatewayContextResponseSchema } from '@app/shared-contracts';
import { CreatePartyPayloadSchema, CreatePartyResultSchema } from '@app/party-registry/actions/create-party';
import {
  counterpartyCustomerOnboardWithAuthorization,
  counterpartyRoleAddWithAuthorization,
  counterpartyRoleEndWithAuthorization,
  createPartyWithAuthorization,
  updatePartyWithAuthorization,
} from '@app/party-registry/api/client';
import {
  makeNativeProfileExportSetupFixture,
  seedNativeOrganizationNameExportFixture,
  seedNativeProfileExportFixture,
} from '@app/privacy/testing/source-processing-native';
import { ProfileExportContentScopes } from '@app/privacy-contracts/source-processing-eligibility';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import {
  grantTestTenantOwnerAccess,
  grantTestTenantRoleAccess,
  liveFixtureSpiceDb,
  writeTestTenantScopes,
} from '@app/core-runtime/testing/tenant-access';
import {
  ManageSymmyRoutesPayloadSchema,
  ManageSymmyRoutesResultSchema,
} from '@app/symmy-integration/actions/manage-symmy-routes';
import { ManageSymmyRoutesActionIneligibleProblemSchema } from '@app/symmy-integration/api/manage-symmy-routes-action';
import { PgClient } from '@effect/sql-pg';
import { Config, DateTime, Effect, Option, Queue, Redacted, Ref, Schema, Stream } from 'effect';
import { Cookies, HttpBody, HttpClient } from 'effect/http';
import { ChildProcess } from 'effect/process';
import { expect, it } from 'effect-rstest';

import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../../database/identity-enrollment.ts';
import { customerFixtureServices } from '../../../../scripts/integration/support/symmy-c14-customer-assignment-fixture.mts';
import {
  bindCustomerFixtureProviderKey,
  customerFixtureUuid,
  seedCustomerFixtureProviderPrincipal,
} from '../../../../scripts/integration/support/symmy-c14-customer-native-authority.mts';
import {
  buildProductOwner,
  c14AppRoot,
  encodeProductComposition,
  nativePorts,
  productComposition,
  startProductOwner,
} from '../../../../scripts/integration/support/symmy-c14-product-runtime.mts';
import { makeApiKeyGatewayNativeFixture } from '../fixtures/api-key-gateway-native.ts';
import { RegisterIntegrationWorkloadsResponseSchema } from '../../shared/browser-api.ts';

// Only known public problem URIs enter CI output. Never log the body, even if it is not Problem Details.
const registrationFailure = Schema.Struct({
  type: Schema.Literals([
    'https://ontos.dev/problems/request-schema-invalid',
    'https://ontos.dev/problems/identity-invalid-request',
    'https://ontos.dev/problems/shell-authentication-required',
    'https://ontos.dev/problems/module-target-forbidden',
    'https://ontos.dev/problems/module-target-not-found',
    'https://ontos.dev/problems/policy-conflict',
    'https://ontos.dev/problems/policy-violation',
    'https://ontos.dev/problems/identity-precondition-required',
    'https://ontos.dev/problems/identity-rate-limited',
    'https://ontos.dev/problems/shell-internal',
    'https://ontos.dev/problems/shell-capability-unavailable',
  ]),
});
// Project only fixed Read paths and public problem identifiers from the existing owner trace channel.
// Never put a response body, detail, title, credential, entity identifier or raw owner log in CI output.
const nativeReadProblem = Schema.fromJsonString(
  Schema.Struct({
    method: Schema.Literal('POST'),
    path: Schema.Literals([
      '/symmy-integration-api/reads/symmy-route-context',
      '/commerce-customer-context-api/reads/customer-profile-export-page',
      '/party-registry-api/reads/customer-profile-export',
      '/commerce-customer-context-api/reads/customer-profile-read',
      '/privacy-api/reads/source-processing-eligibility',
    ]),
    problem: Schema.Struct({
      _tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9]{0,100}$/u))),
      code: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_.-]{0,100}$/u))),
      type: Schema.String.check(Schema.isPattern(/^https:\/\/ontos\.dev\/problems\/[a-z][a-z0-9-]*$/u)),
    }),
    status: Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 400 })),
    type: Schema.Literal('owner-http-problem'),
  }),
);
const originalKey = 'integration.symmy-customer-export';
const receivers = [
  ['commerce-customer-context', 'commerce.customer-context.customer-export'],
  ['party-registry', 'party.registry.customer-export'],
  ['privacy', 'privacy.core.source-processing-check'],
] as const;
const appIds = ['symmy-integration', ...receivers.map(([appId]) => appId)] as const;

const releaseRegistration = (databaseUrl: string) =>
  Effect.gen(function* registerRealReleaseWorkloads() {
    const child = yield* ChildProcess.make(
      process.execPath,
      ['scripts/demo/release-internal-workloads.mts', '--run', yield* customerFixtureUuid],
      {
        cwd: c14AppRoot,
        env: { APP_ENV_PATH: '/dev/null', DATABASE_URL: databaseUrl },
        stderr: 'pipe',
        stdout: 'pipe',
      },
    );
    const [code] = yield* Effect.all([child.exitCode, Stream.runDrain(child.stdout), Stream.runDrain(child.stderr)], {
      concurrency: 3,
    });
    expect(Number(code)).toBe(0);
  });

it.live(
  'enrolls through normal registration and manageRoutes, then fences the compiled customer export by company',
  () =>
    Effect.gen(function* registeredCustomerExportHttp() {
      const ports = yield* nativePorts(appIds);
      const { contracts, snapshot } = yield* productComposition(
        Object.fromEntries([...ports].map(([appId, port]) => [appId, `http://127.0.0.1:${port}/`])),
      );
      const isolated = yield* makeIsolatedNativeDatabaseFixture({
        compositionSnapshot: snapshot,
        databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
        mode: 'schema-only',
        purpose: 'implementation-1096-registered-workload-gateway',
      });
      const admin = yield* PgClient.make({ url: Redacted.make(isolated.connections.admin.connectionString) });
      const runtime = yield* PgClient.make({ url: Redacted.make(isolated.connections.runtime.connectionString) });
      const shell = yield* makeApiKeyGatewayNativeFixture({
        additionalRelaySources: receivers.map(([sourceAppId]) => ({ sourceAppId })),
        ownedDatabase: isolated,
        productionGate: true,
        relaySource: { sourceAppId: 'symmy-integration' },
        snapshotJson: yield* encodeProductComposition(snapshot),
      });
      const spice = yield* Config.all({
        SPICEDB_CA_CERT: Config.String('SPICEDB_CA_CERT'),
        SPICEDB_ENDPOINT: Config.String('SPICEDB_ENDPOINT'),
        SPICEDB_PRESHARED_KEY: Config.Redacted('SPICEDB_PRESHARED_KEY'),
      });
      const privacyContract = yield* Effect.fromNullishOr(
        contracts.find(({ deployment }) => deployment.appId === 'privacy'),
      );
      const setup = yield* makeNativeProfileExportSetupFixture({
        configuration: {
          allowedAudiences: appIds,
          applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
          compositionRevision: snapshot.composition.revision,
          databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
          expectedDeployment: privacyContract.deployment,
          // The snapshot lists verticals; the protected registration Action belongs to Core itself.
          moduleKeys: [
            registerIntegrationWorkloadsAction.descriptor.owningModuleKey,
            ...snapshot.composition.modules.map(({ moduleId }) => moduleId),
          ],
          spiceDbEnvironment: { ...spice, SPICEDB_PRESHARED_KEY: Redacted.value(spice.SPICEDB_PRESHARED_KEY) },
        },
        ownedDatabase: isolated,
      });
      const { legalEntityId: companyId, tenantId } = setup;
      const otherCompanyId = setup.secondaryLegalEntity.legalEntityId;
      // The normal creator's manager remains distinct from the real browser/provider operator.
      const integration = yield* seedCustomerFixtureProviderPrincipal(
        admin,
        tenantId,
        'integration',
        shell.providerUserId,
      );
      expect(integration.issuerPrincipalId).not.toBe(setup.actionFixture.manager.principalId);
      const database = yield* testCoreDatabase.pipe(Effect.provideService(PgClient.PgClient, runtime));
      yield* writeTestTenantScopes(database, {
        databaseIdentities: APP_DATABASE_IDENTITY_ENROLLMENT,
        legalEntityIds: [companyId, otherCompanyId],
        principalId: setup.actionFixture.manager.principalId,
        tenantId,
      });
      yield* grantTestTenantOwnerAccess({
        legalEntityIds: [companyId, otherCompanyId],
        memberPrincipalIds: [integration.issuerPrincipalId],
        owner: setup.actionFixture.manager,
        spiceDb: yield* liveFixtureSpiceDb(spice),
        writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
      });
      // The browser operator is only a company owner above. Optional-scope Party operations
      // authorize in the tenant context even when their session names a company; grant only
      // the canonical fixture writes and live owner-proof reads there, not the owner's full role.
      yield* grantTestTenantRoleAccess({
        holders: [
          {
            capabilityKeys: [
              'party.registry.party.create',
              'party.registry.party.update',
              'party.registry.party-fact.correct',
              'party.registry.party.read',
              'party.registry.party-identity.read',
              'party.registry.organization-record-facts.read',
            ],
            principalId: integration.issuerPrincipalId,
          },
        ],
        legalEntityIds: [companyId, otherCompanyId],
        spiceDb: yield* liveFixtureSpiceDb(spice),
        tenantId,
        writerConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
      });
      const key = yield* shell.issueFixtureProviderKey(integration);
      yield* bindCustomerFixtureProviderKey(admin, integration, key.providerKeyId);
      yield* key.acknowledgeBinding;
      type OwnerAppId = (typeof appIds)[number];
      const moduleKeys = new Map<OwnerAppId, Redacted.Redacted>([
        ['symmy-integration', (yield* shell.provisionRelaySource()).secret],
      ]);
      for (const [appId] of receivers) {
        moduleKeys.set(appId, (yield* shell.provisionModuleSource(appId)).secret);
      }
      const partyUrl = new URL(Redacted.value(yield* Config.Redacted('PARTY_REGISTRY_DATABASE_URL')));
      const partyWorkerUrl = new URL(Redacted.value(yield* Config.Redacted('PARTY_REGISTRY_WORKER_DATABASE_URL')));
      for (const url of [partyUrl, partyWorkerUrl]) {
        url.pathname = `/${isolated.connections.runtime.database}`;
        url.hostname = isolated.connections.runtime.host;
        url.port = String(isolated.connections.runtime.port);
      }
      const environment = {
        APP_ENV_PATH: '/dev/null',
        DATABASE_ADMIN_URL: isolated.connections.admin.connectionString,
        DATABASE_URL: isolated.connections.runtime.connectionString,
        ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: shell.compositionSourceUrl,
        ONTOS_C14_TRACE_PROBLEMS: 'true',
        ONTOS_GATEWAY_ISSUER: shell.issuer,
        ONTOS_GATEWAY_PUBLIC_JWKS: shell.publicJwks,
        ONTOS_PARTY_CLIENT_SOURCE_BINDINGS: '[]',
        ONTOS_PRIVACY_ORGANIZATION_BUSINESS_CONTEXTS: '[]',
        ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS: '[]',
        ONTOS_SHELL_GATEWAY_BASE_URL: `${shell.baseUrl}/shell-super-app-api`,
        PARTY_REGISTRY_DATABASE_URL: partyUrl.href,
        PARTY_REGISTRY_WORKER_DATABASE_URL: partyWorkerUrl.href,
      };
      interface OwnerRuntime {
        artifacts: Effect.Success<ReturnType<typeof buildProductOwner>>;
        contract: (typeof contracts)[number];
        moduleKey: Redacted.Redacted;
        port: number;
        receiver: Effect.Success<ReturnType<typeof startProductOwner>>;
      }
      const owners = new Map<OwnerAppId, OwnerRuntime>();
      for (const appId of appIds) {
        const contract = yield* Effect.fromNullishOr(contracts.find(({ deployment }) => deployment.appId === appId));
        const moduleKey = yield* Effect.fromNullishOr(moduleKeys.get(appId));
        const port = yield* Effect.fromNullishOr(ports.get(appId));
        const artifacts = yield* buildProductOwner(contract);
        const receiver = yield* startProductOwner({
          artifacts,
          contract,
          environment,
          moduleKey,
          port,
          prefix: `/${appId}-api`,
        });
        owners.set(appId, { artifacts, contract, moduleKey, port, receiver });
      }
      const restartWithContexts = (encodedContexts: string, organizationContexts: string) =>
        Effect.gen(function* restartActualOwnersWithGovernedContexts() {
          for (const [appId, owner] of owners) {
            yield* owner.receiver.child.kill();
            yield* owner.receiver.child.exitCode;
            const receiver = yield* startProductOwner({
              artifacts: owner.artifacts,
              contract: owner.contract,
              environment: {
                ...environment,
                ONTOS_PRIVACY_ORGANIZATION_BUSINESS_CONTEXTS: organizationContexts,
                ONTOS_PRIVACY_SOURCE_PROCESSING_CONTEXTS: encodedContexts,
              },
              moduleKey: owner.moduleKey,
              port: owner.port,
              prefix: `/${appId}-api`,
            });
            owners.set(appId, { ...owner, receiver });
          }
        });
      const compiled = yield* shell.startCompiledShell();
      const human = yield* shell.fixtureHumanSession();
      const client = yield* HttpClient.HttpClient;
      const humanHeaders = { origin: human.origin };
      const issuedCookies = Cookies.fromSetCookie(Redacted.value(human.cookie).split('; '));
      expect(Object.hasOwn(issuedCookies.cookies, '__Secure-better-auth.session_token')).toBe(true);
      const humanCookies = yield* Ref.make(issuedCookies);
      const humanClient = HttpClient.withCookiesRef(client, humanCookies);
      const selectCompany = (legalEntityId: string) =>
        Effect.gen(function* selectActualSessionCompany() {
          return yield* humanClient.post(`${compiled.origin}/shell-super-app-api/auth/legal-entity/switch`, {
            body: yield* HttpBody.json({ legalEntityId }),
            headers: humanHeaders,
          });
        });
      const selected = yield* selectCompany(companyId);
      expect(selected.status).toBe(200);
      const registerOriginal = Effect.gen(function* registerOriginalThroughCoreHttp() {
        const response = yield* humanClient.post(
          `${compiled.origin}/shell-super-app-api/auth/identity/integration-workloads`,
          {
            body: yield* HttpBody.json({ principalId: integration.principalId, workloadKeys: [originalKey] }),
            headers: { ...humanHeaders, 'idempotency-key': yield* customerFixtureUuid },
          },
        );
        const refusal =
          response.status === 200
            ? undefined
            : yield* response.json.pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(registrationFailure)),
                Effect.match({ onFailure: () => 'unrecognized registration response', onSuccess: ({ type }) => type }),
              );
        expect(response.status, refusal).toBe(200);
        return yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RegisterIntegrationWorkloadsResponseSchema)),
        );
      });
      const registered = yield* registerOriginal;
      expect(registered.legalEntityId).toBe(companyId);
      expect(registered.workloads.map(({ workloadKey }) => workloadKey)).toEqual([originalKey]);
      const managedPayload = yield* Schema.decodeUnknownEffect(ManageSymmyRoutesPayloadSchema)({
        changes: [
          {
            kind: 'enable',
            routeKey: 'adminCustomerExport',
            settings: {
              source: { issuerId: 'registered-export-fixture', sourceNamespace: 'native.customer-export' },
            },
          },
        ],
        integrationPrincipalId: integration.principalId,
        reason: 'Actual CI-owned registration and compiled HTTP boundary proof',
      });
      const manage = Effect.gen(function* manageThroughProtectedOwnerHttp() {
        const issued = yield* humanClient.post(`${compiled.origin}/shell-super-app-api/auth/gateway-context`, {
          body: yield* HttpBody.json({
            audience: 'symmy-integration',
            compositionRevision: snapshot.composition.revision,
            legalEntityId: companyId,
          }),
          headers: humanHeaders,
        });
        expect(issued.status).toBe(200);
        const gateway = yield* issued.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(GatewayContextResponseSchema)),
        );
        return yield* client.post(
          `http://127.0.0.1:${ports.get('symmy-integration')}/symmy-integration-api/symmy-integration/actions/manage-symmy-routes`,
          {
            body: yield* HttpBody.json(yield* Schema.encodeEffect(ManageSymmyRoutesPayloadSchema)(managedPayload)),
            headers: {
              authorization: `Bearer ${gateway.token}`,
              'idempotency-key': yield* customerFixtureUuid,
              'x-correlation-id': 'registered-customer-export-enrollment',
              'x-ontos-composition-revision': snapshot.composition.revision,
            },
          },
        );
      });
      const companyStore = makeAccessWorkloadCompanyBindingDrizzleStore({
        enrollment: APP_DATABASE_IDENTITY_ENROLLMENT,
        executor: database,
      });
      // Same tenant-fenced Core company writer as release; revoke only the located active registration.
      const revokeCompany = (id: string, legalEntityId: typeof setup.legalEntityId) =>
        Effect.gen(function* revokeExactCompanyBinding() {
          const companyBindingId = yield* Schema.decodeUnknownEffect(AccessWorkloadCompanyBindingIdSchema)(id);
          const scope = { ...setup.actionFixture.manager, correlationId: yield* customerFixtureUuid, legalEntityId };
          yield* companyStore.revokeCompanyBinding(scope, { companyBindingId, revokedAt: yield* DateTime.nowAsDate });
          const ended = yield* admin`select company_binding_id from core.access_workload_company_bindings
            where tenant_id=${tenantId} and legal_entity_id=${legalEntityId} and company_binding_id=${companyBindingId}
            and status='revoked' and revoked_at is not null`;
          expect(ended).toHaveLength(1);
        });
      const revokeReceiverCompany = (workloadKey: (typeof receivers)[number][1]) =>
        Effect.gen(function* revokeOwnedReceiverCompany() {
          const bindings = yield* loadInternalWorkloadBindings(database, [workloadKey]);
          const current = bindings.filter(
            (binding) =>
              binding.tenantId === tenantId &&
              binding.legalEntityId === companyId &&
              binding.workloadKey === workloadKey,
          );
          expect(current).toHaveLength(1);
          const receiver = yield* Effect.fromNullishOr(current.at(0));
          const active = yield* admin<{ companyBindingId: string }>`select c.company_binding_id as "companyBindingId"
            from core.access_workload_company_bindings c join core.access_workload_bindings b
            on c.tenant_id=b.tenant_id and c.workload_binding_id=b.binding_id
            where c.tenant_id=${tenantId} and c.legal_entity_id=${companyId} and b.principal_id=${receiver.principalId}
            and b.workload_key=${workloadKey} and b.status='active' and c.status='active'`;
          expect(active).toHaveLength(1);
          const binding = yield* Effect.fromNullishOr(active.at(0));
          yield* revokeCompany(binding.companyBindingId, companyId);
        });
      yield* releaseRegistration(isolated.connections.runtime.connectionString);
      for (const [, workloadKey] of receivers) {
        yield* revokeReceiverCompany(workloadKey);
        const refused = yield* manage;
        expect(refused.status).toBe(422);
        const problem = yield* refused.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ManageSymmyRoutesActionIneligibleProblemSchema)),
        );
        expect(problem.refusals).toContainEqual(expect.objectContaining({ code: 'native_read_receiver_not_enrolled' }));
        yield* releaseRegistration(isolated.connections.runtime.connectionString);
      }
      const enrolledResponse = yield* manage;
      expect(enrolledResponse.status).toBe(200);
      const enrolled = yield* enrolledResponse.json.pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ManageSymmyRoutesResultSchema)),
      );
      expect(enrolled.routes).toHaveLength(1);
      expect(enrolled.routes[0]).toMatchObject({ outcome: 'enrolled', routeKey: 'adminCustomerExport' });
      expect(enrolled.executorWorkloads).toEqual([]);
      const originalBindings = yield* admin<{ workloadKey: string }>`select workload_key as "workloadKey"
      from core.access_workload_bindings where tenant_id=${tenantId} and principal_id=${integration.principalId} and status='active'`;
      expect(originalBindings).toEqual([{ workloadKey: originalKey }]);
      const publicGet = client.get(`${compiled.origin}/api/symmy/v1/admin/customer-export?limit=2&offset=0`, {
        headers: { 'x-api-key': Redacted.value(key.secret) },
      });
      const baseline = yield* publicGet;
      expect(baseline.status).toBe(200);
      expect(
        yield* baseline.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SymmyCustomerExportResponseSchema, { onExcessProperty: 'error' })),
        ),
      ).toEqual({ customers: [], hasMore: false, limit: 2, offset: 0 });
      const partyBaseUrl = `http://127.0.0.1:${ports.get('party-registry')}/party-registry-api`;
      const partyAuthorization = Effect.gen(function* freshNormalPartyOperator() {
        const gateway = yield* shell.issueFixtureSetupGateway({ audience: 'party-registry', legalEntityId: companyId });
        return `Bearer ${gateway.token}`;
      });
      const partyOptions = Effect.gen(function* freshPartyCommandOptions() {
        return {
          baseUrl: partyBaseUrl,
          compositionRevision: snapshot.composition.revision,
          correlationId: yield* customerFixtureUuid,
          idempotencyKey: yield* customerFixtureUuid,
        };
      });
      const onboardCustomer = (
        partyRef: Parameters<typeof counterpartyCustomerOnboardWithAuthorization>[0]['partyRef'],
      ) =>
        Effect.gen(function* onboardCurrentCompanyCustomer() {
          const result = yield* counterpartyCustomerOnboardWithAuthorization(
            {
              counterpartyProvenance: {
                evidenceReference: `ci-only:company-context:${partyRef.resourceId}`,
                method: 'APPROVED_COMMERCIAL_RELATIONSHIP',
                reason: 'The authenticated fixture operator approves this synthetic company-bound commercial context',
                source: 'Authenticated owner approval of the synthetic CI commercial relationship',
              },
              customerEvidence: {
                evidenceReference: `ci-only:customer-role:${partyRef.resourceId}`,
                method: 'APPROVED_PURCHASING_RELATIONSHIP',
                reason: 'Separate fixture operator approval of this synthetic CUSTOMER purchasing relationship',
                source: 'Authenticated owner approval of the synthetic CI purchasing relationship',
              },
              partyRef,
              validFrom: DateTime.formatIso(yield* DateTime.now),
            },
            yield* partyAuthorization,
            yield* partyOptions,
          );
          expect(result.partyRef).toEqual(partyRef);
          expect(result.legalEntityRef.resourceId).toBe(companyId);
          expect(result.roleType).toBe('CUSTOMER');
          return result;
        });
      const personPayload = yield* Schema.decodeUnknownEffect(CreatePartyPayloadSchema)({
        candidate: {
          evidenceRefs: [],
          firstName: 'Native',
          lastName: 'Customer',
          officialIdentifiers: [],
          partyType: 'PERSON',
          provenance: { method: 'MANUAL', source: 'CI-only native customer export fixture' },
          subjectEvidence: [
            {
              kind: 'MANUAL_DECLARATION',
              observedSubject: 'PERSON',
              statement:
                'Explicit synthetic CI PERSON, created by the authenticated owner; no organization reclassification',
            },
          ],
          validFrom: DateTime.formatIso(yield* DateTime.now),
        },
      });
      const requireCreatedParty = Schema.decodeUnknownEffect(Schema.toType(CreatePartyResultSchema.members[0]));
      const created = yield* createPartyWithAuthorization(
        personPayload,
        yield* partyAuthorization,
        yield* partyOptions,
      ).pipe(Effect.flatMap(requireCreatedParty));
      yield* onboardCustomer(created.partyRef);
      const effectiveAt = DateTime.formatIso(yield* DateTime.now);
      const commerceGateway = yield* shell.issueFixtureSetupGateway({
        audience: 'commerce-customer-context',
        legalEntityId: companyId,
      });
      const profilePayload = yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfilePayloadSchema)({
        effectiveAt,
        subject: {
          kind: 'RETAIL',
          partyRef: created.partyRef,
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: companyId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      });
      const profile = yield* executeEnsureRetailCustomerProfileWithAuthorization(
        profilePayload,
        `Bearer ${commerceGateway.token}`,
        yield* customerFixtureUuid,
        {
          baseUrl: `http://127.0.0.1:${ports.get('commerce-customer-context')}/commerce-customer-context-api`,
          compositionRevision: snapshot.composition.revision,
          idempotencyKey: yield* customerFixtureUuid,
        },
      ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.toType(EnsureRetailCustomerProfileResultSchema))));
      expect(profile.outcome).toBe('PROFILE_CREATED');
      const validUntil = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 15 }));
      const seeded = yield* seedNativeProfileExportFixture({
        personOwnerProof: {
          authorization: Redacted.make(yield* partyAuthorization),
          baseUrl: partyBaseUrl,
          compositionRevision: snapshot.composition.revision,
          requestCorrelation: yield* customerFixtureUuid,
        },
        plan: {
          ...setup.planBase,
          originalPrincipalId: registered.principalId,
          partyRef: created.partyRef,
          privacySubjectId: setup.subjectRefForParty(created.partyRef).resourceId,
          profileEffectiveAt: effectiveAt,
          profileRef: profile.profileRef,
          retentionRequest: {
            applicability: 'PROSPECTIVE_ONLY',
            businessStartRef: profile.profileRef.resourceId,
            contentScopeRef: ProfileExportContentScopes.PERSON_NAME,
            effectiveFrom: effectiveAt,
            effectiveTo: validUntil,
            retentionWindow: { durationDays: 1, kind: 'DURATION' },
            retroactiveApprovalRef: null,
            ruleRef: setup.retentionRuleRef,
            ruleVersion: 1,
          },
          validUntil,
        },
        setup,
      });
      yield* restartWithContexts(seeded.encodedContexts, '[]');
      const assertNativePerson = Effect.gen(function* assertRealGovernedNameRelease() {
        const response = yield* publicGet;
        if (response.status !== 200) {
          yield* Effect.logError({
            nativeIssuer: yield* shell.issuerDiagnostics(),
            nativeRelease: yield* shell.releaseDiagnostics(),
            nativeRequestPhases: yield* shell.requestDiagnostics(),
          });
          for (const [appId, owner] of owners) {
            const records = yield* Queue.takeAll(owner.receiver.output);
            const problems = records.flatMap((record) =>
              Option.toArray(Schema.decodeUnknownOption(nativeReadProblem)(record)),
            );
            yield* Effect.logError({
              appId,
              nativeReadProblems: problems.slice(-6).map(({ method, path, problem, status }) => ({
                method,
                path,
                problemCode: problem.code,
                problemTag: problem._tag,
                problemType: problem.type,
                status,
              })),
            });
            if (appId === 'privacy') {
              const diagnostic = yield* owner.receiver.diagnostic;
              const privacyStages = [
                'services-entered',
                'configuration-unavailable',
                'repositories-unavailable',
                'services-ready',
                'evaluation-entered',
                'eligibility-unavailable',
                'publication-unavailable',
                'source-sync-unavailable',
                'native-organization-unavailable',
                'configured-contexts-empty',
                'tenant-contexts-missing',
                'company-contexts-missing',
                'caller-contexts-missing',
                'request-contexts-missing',
                'not-evaluated:NO_CONTEXT',
                'not-evaluated:MULTIPLE_CONTEXTS',
                'not-evaluated:CONTEXT_NOT_CURRENT',
                'not-evaluated:PURPOSE_NOT_CURRENT',
                'not-evaluated:APPLICABILITY_NOT_CURRENT',
                'not-evaluated:SUBJECT_NOT_FOUND',
                'applicability-history-unavailable',
                'applicability-policies-unavailable',
                'purpose-read-unavailable',
                'protections-read-unavailable',
                'applicability-selection-not-current',
                'applicability-reevaluation-not-current',
                'subject-read-unavailable',
                'eligibility-inputs-unavailable',
                'eligibility-indeterminate',
                'profile-coverage-missing',
                'profile-coverage-unavailable',
                'profile-coverage-invalid',
                'coverage-scope-mismatch',
                'coverage-scope-encoding-unavailable',
                'coverage-activity-query-unavailable',
                'coverage-activity-row-bound-exceeded',
                'coverage-activity-decoding-unavailable',
                'coverage-responsibilities-unavailable',
                'coverage-context-decision-time',
                'coverage-context-effective-from',
                'coverage-context-valid-until',
                'coverage-context-authority-status',
                'coverage-context-authority-valid-until',
                'coverage-use-outcome',
                'coverage-use-operation',
                'coverage-use-intended-scope',
                'coverage-use-processing-scope',
                'coverage-use-recipients-empty',
                'coverage-use-request',
                'coverage-use-authority-company',
                'coverage-use-controller',
                'coverage-use-purpose',
                'coverage-use-purpose-version',
                'coverage-activities-absent',
                'coverage-activities-no-match',
                'coverage-activities-ambiguous',
                'coverage-basis-reference-cardinality',
                'coverage-basis-condition-cardinality',
                'coverage-basis-currentness',
                'coverage-basis-authoritative',
                'coverage-basis-source-binding',
                'coverage-basis-observed-at',
                'coverage-basis-valid-until',
                'coverage-basis-activity-binding',
                'coverage-activity-tenant',
                'coverage-activity-company',
                'coverage-activity-current-lifecycle',
                'coverage-activity-effective-lifecycle',
                'coverage-activity-updated-at',
                'coverage-activity-purpose',
                'coverage-activity-purpose-version',
                'coverage-activity-scope',
                'coverage-activity-recipients',
                'coverage-activity-recipient-tenant',
                'coverage-decision-outcome',
                'coverage-decision-authority',
                'coverage-decision-scope',
                'coverage-decision-time',
                'coverage-decision-activity-approval',
                'coverage-controller-absent',
                'coverage-controller-no-match',
                'coverage-controller-ambiguous',
                'coverage-controller-role',
                'coverage-controller-tenant',
                'coverage-controller-scope',
                'coverage-controller-holder',
                'coverage-controller-recorded-at',
                'coverage-controller-effective-from',
                'coverage-controller-effective-to',
                'coverage-controller-decision-approval',
                'coverage-controller-activity-approval',
                'coverage-fields-empty',
                'coverage-mapping-absent',
                'coverage-mapping-owner',
                'coverage-mapping-content-scope',
                'coverage-mapping-category-tenant',
                'coverage-mapping-system-tenant',
                'coverage-mapping-system-binding',
                'coverage-mapping-intended-category',
                'coverage-mapping-activity-category',
                'coverage-mapping-recipient-transfer',
                'coverage-deadline-expired',
              ].filter((stage) => diagnostic.includes(stage));
              yield* Effect.logError({ privacyStages });
            }
          }
        }
        expect(response.status).toBe(200);
        const page = yield* response.json.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(SymmyCustomerExportResponseSchema, { onExcessProperty: 'error' })),
        );
        expect(page.customers).toHaveLength(1);
        expect(page).toMatchObject({ hasMore: false, limit: 2, offset: 0 });
        const customer = yield* Effect.fromNullishOr(page.customers.at(0));
        expect(customer.exportRef.partyRef).toEqual(created.partyRef);
        expect(customer.exportRef.sellingLegalEntityRef.resourceId).toBe(companyId);
        expect(customer.profileRef).toEqual({ ...profile.profileRef, kind: 'RETAIL' });
        expect(customer.party).toMatchObject({
          contacts: [],
          firstName: 'Native',
          lastName: 'Customer',
          outcome: 'AVAILABLE',
          partyRef: created.partyRef,
          partyType: 'PERSON',
        });
        expect(Object.hasOwn(customer.party, 'businessName')).toBe(false);
        expect(Object.hasOwn(customer, 'sourceCorrelation')).toBe(false);
      });
      yield* assertNativePerson;
      // Canonical rights never become source-inspection rights, even for the very same API key.
      const oldInspection = yield* client.get(`${compiled.origin}/api/symmy/v1/admin/customers`, {
        headers: { 'x-api-key': Redacted.value(key.secret) },
      });
      expect(oldInspection.status).toBe(403);
      const originalRegistration = yield* Effect.fromNullishOr(registered.workloads.at(0));
      yield* revokeCompany(originalRegistration.companyBindingId, companyId);
      expect((yield* selectCompany(otherCompanyId)).status).toBe(200);
      const elsewhere = yield* registerOriginal;
      expect(elsewhere.legalEntityId).toBe(otherCompanyId);
      const elsewhereBinding = yield* Effect.fromNullishOr(elsewhere.workloads.at(0));
      expect(elsewhereBinding.workloadKey).toBe(originalKey);
      expect(elsewhereBinding.companyBindingId).not.toBe(originalRegistration.companyBindingId);
      expect((yield* selectCompany(companyId)).status).toBe(200);
      // Only the dedicated ingress may acquire the original's Symmy context; generic API-key
      // audience issuance is deliberately forbidden. Exercise that real acquisition path again.
      const wrongCompanyResponse = yield* publicGet;
      expect([403, 503]).toContain(wrongCompanyResponse.status);
      const wrongCompanyBody = yield* wrongCompanyResponse.text;
      expect(wrongCompanyBody).not.toContain('native.customer-export');
      expect(wrongCompanyBody).not.toContain('registered-export-fixture');
      yield* revokeCompany(elsewhereBinding.companyBindingId, otherCompanyId);
      yield* registerOriginal;
      yield* assertNativePerson;
      for (const [, workloadKey] of receivers) {
        yield* revokeReceiverCompany(workloadKey);
        const denied = yield* publicGet;
        expect([403, 503]).toContain(denied.status);
        expect(yield* denied.text).not.toContain('"customers"');
        yield* releaseRegistration(isolated.connections.runtime.connectionString);
        yield* assertNativePerson;
      }
      const [jobs] = yield* admin<{ count: number }>`select count(*)::integer as count
      from symmy_integration.import_jobs where tenant_id=${tenantId}`;
      expect(jobs).toEqual({ count: 0 });

      // Separate ORGANIZATION business path: no PERSON conversion, GDPR Activity or basis.
      const organizationPayload = yield* Schema.decodeUnknownEffect(CreatePartyPayloadSchema)({
        candidate: {
          businessName: 'Native Organization',
          evidenceRefs: [],
          officialIdentifiers: [],
          partyType: 'ORGANIZATION',
          provenance: { method: 'MANUAL', source: 'CI-only source-free organization customer fixture' },
          subjectEvidence: [
            {
              kind: 'MANUAL_DECLARATION',
              observedSubject: 'ORGANIZATION',
              statement: 'Explicit synthetic organization, never a PERSON or a GDPR-subject substitute',
            },
          ],
          validFrom: DateTime.formatIso(yield* DateTime.now),
        },
      });
      const organization = yield* createPartyWithAuthorization(
        organizationPayload,
        yield* partyAuthorization,
        yield* partyOptions,
      ).pipe(Effect.flatMap(requireCreatedParty));
      const onboarded = yield* onboardCustomer(organization.partyRef);
      const organizationCommerceGateway = yield* shell.issueFixtureSetupGateway({
        audience: 'commerce-customer-context',
        legalEntityId: companyId,
      });
      const purchasingPayload = yield* Schema.decodeUnknownEffect(CreateCounterpartyPurchasingProfilePayloadSchema)({
        effectiveAt: DateTime.formatIso(yield* DateTime.now),
        subject: {
          counterpartyRef: onboarded.counterpartyRef,
          kind: 'COUNTERPARTY',
          sellingLegalEntityRef: {
            moduleId: 'core.identity',
            resourceId: companyId,
            resourceType: 'core.identity.legal-entity',
            tenantId,
          },
        },
        trigger: 'AUTHORIZED_ONBOARDING',
      });
      const purchasingProfile = yield* executeCreateCounterpartyPurchasingProfileWithAuthorization(
        purchasingPayload,
        `Bearer ${organizationCommerceGateway.token}`,
        yield* customerFixtureUuid,
        {
          baseUrl: `http://127.0.0.1:${ports.get('commerce-customer-context')}/commerce-customer-context-api`,
          compositionRevision: snapshot.composition.revision,
          idempotencyKey: yield* customerFixtureUuid,
        },
      ).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.toType(CreateCounterpartyPurchasingProfileResultSchema))),
      );
      expect(purchasingProfile.outcome).toBe('PROFILE_CREATED');
      const seedOrganization = Effect.gen(function* normalOrganizationBusinessGovernance() {
        return yield* seedNativeOrganizationNameExportFixture({
          organizationOwnerProof: {
            authorization: Redacted.make(yield* partyAuthorization),
            baseUrl: partyBaseUrl,
            compositionRevision: snapshot.composition.revision,
            requestCorrelation: yield* customerFixtureUuid,
          },
          plan: {
            authMethod: 'api_key',
            counterpartyRef: onboarded.counterpartyRef,
            exportMode: 'ORGANIZATION_NAME_ONLY',
            fixturePurpose: 'implementation-1096-registered-workload-gateway',
            kind: 'NATIVE_ORGANIZATION_NAME_EXPORT',
            legalEntityId: companyId,
            originalPrincipalId: registered.principalId,
            partyRef: organization.partyRef,
            profileRef: purchasingProfile.profileRef,
            recipientHolder: {
              moduleId: 'core.identity',
              resourceId: otherCompanyId,
              resourceType: 'core.identity.legal-entity',
              tenantId,
            },
            tenantId,
            validUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 15 })),
          },
          setup,
        });
      });
      const assertOrganizationName = (businessName: string) =>
        Effect.gen(function* assertOnlyGovernedOrganizationName() {
          const response = yield* publicGet;
          expect(response.status).toBe(200);
          const page = yield* response.json.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(SymmyCustomerExportResponseSchema, { onExcessProperty: 'error' }),
            ),
          );
          expect(page.customers).toHaveLength(2);
          expect(page.hasMore).toBe(false);
          const customer = yield* Effect.fromNullishOr(
            page.customers.find(({ exportRef }) => exportRef.partyRef.resourceId === organization.partyRef.resourceId),
          );
          expect(customer.profileRef).toEqual({ ...purchasingProfile.profileRef, kind: 'COUNTERPARTY' });
          expect(customer.exportRef.sellingLegalEntityRef.resourceId).toBe(companyId);
          expect(customer.party).toMatchObject({
            businessName,
            contacts: [],
            outcome: 'AVAILABLE',
            partyType: 'ORGANIZATION',
          });
          expect(Object.hasOwn(customer.party, 'firstName')).toBe(false);
          expect(Object.hasOwn(customer.party, 'lastName')).toBe(false);
          expect(Object.hasOwn(customer, 'sourceCorrelation')).toBe(false);
        });
      const assertOrganizationNotReleased = Effect.gen(function* rejectUnprovenCurrentOrganization() {
        const response = yield* publicGet;
        expect([200, 403, 503]).toContain(response.status);
        if (response.status === 200) {
          const page = yield* response.json.pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(SymmyCustomerExportResponseSchema, { onExcessProperty: 'error' }),
            ),
          );
          expect(
            page.customers.some(({ exportRef }) => exportRef.partyRef.resourceId === organization.partyRef.resourceId),
          ).toBe(false);
        } else {
          expect(yield* response.text).not.toContain('Native Organization');
        }
      });
      const organizationSeed = yield* seedOrganization;
      yield* restartWithContexts(seeded.encodedContexts, organizationSeed.encodedContexts);
      yield* assertOrganizationName('Native Organization');
      // This exercises missing configured recipient mapping, not an unimplemented assignment withdrawal API.
      yield* restartWithContexts(seeded.encodedContexts, '[]');
      yield* assertOrganizationNotReleased;
      yield* restartWithContexts(seeded.encodedContexts, organizationSeed.encodedContexts);
      yield* assertOrganizationName('Native Organization');
      const renamed = yield* updatePartyWithAuthorization(
        {
          businessName: 'Native Organization Updated',
          expectedRevision: organizationSeed.ownerFacts.partyRevision,
          partyRef: organization.partyRef,
          provenanceMethod: 'MANUAL',
          provenanceSource: 'CI current canonical revision change',
          validFrom: yield* DateTime.now,
        },
        yield* partyAuthorization,
        yield* partyOptions,
      );
      expect(renamed.revision).toBeGreaterThan(organizationSeed.ownerFacts.partyRevision);
      yield* assertOrganizationNotReleased;
      const renamedSeed = yield* seedOrganization;
      yield* restartWithContexts(seeded.encodedContexts, renamedSeed.encodedContexts);
      yield* assertOrganizationName('Native Organization Updated');
      yield* counterpartyRoleEndWithAuthorization(
        {
          counterpartyRef: onboarded.counterpartyRef,
          provenance: {
            evidenceReference: `ci-only:customer-end:${onboarded.rolePeriodRef.resourceId}`,
            method: 'CONFIRMED_CUSTOMER_RELATIONSHIP_END',
            source: 'Authenticated fixture operator confirms the end of the synthetic CI purchasing relationship',
          },
          rolePeriodRef: onboarded.rolePeriodRef,
          validTo: DateTime.formatIso(yield* DateTime.now),
        },
        yield* partyAuthorization,
        yield* partyOptions,
      );
      yield* assertOrganizationNotReleased;
      yield* counterpartyRoleAddWithAuthorization(
        {
          counterpartyRef: onboarded.counterpartyRef,
          provenance: {
            evidenceReference: `ci-only:customer-renewal:${onboarded.counterpartyRef.resourceId}`,
            method: 'APPROVED_PURCHASING_RELATIONSHIP',
            source: 'Authenticated fixture operator approves the renewed synthetic CI purchasing relationship',
          },
          roleType: 'CUSTOMER',
          validFrom: DateTime.formatIso(yield* DateTime.now),
        },
        yield* partyAuthorization,
        yield* partyOptions,
      );
      // Role existence alone cannot revive the decision pinned to the previous rich role snapshot.
      yield* assertOrganizationNotReleased;
      const renewedSeed = yield* seedOrganization;
      yield* restartWithContexts(seeded.encodedContexts, renewedSeed.encodedContexts);
      yield* assertOrganizationName('Native Organization Updated');
      // Normal public correction removes type certainty, never reclassifies the organization as PERSON.
      const correction = yield* client.post(`${partyBaseUrl}/party-registry/actions/correct-party-fact`, {
        body: yield* HttpBody.json({
          evidenceRefs: [`ci-only:type-uncertain:${organization.partyRef.resourceId}`],
          evidenceSource: 'MANUAL_REVIEW',
          factKind: 'PARTY_TYPE',
          partyId: organization.partyRef.resourceId,
          policyVersion: 'party-correction.v1',
          provenance: { method: 'MANUAL', source: 'CI normal canonical type uncertainty correction' },
          reasonCode: 'WRONG_PARTY_TYPE',
          reasonDetail: 'CI removes canonical type certainty; no PERSON claim',
          replacementValue: 'UNRESOLVED',
          subjectEvidence: [
            {
              kind: 'MANUAL_DECLARATION',
              observedSubject: 'CONCRETE_SUBJECT',
              statement: 'The CI subject remains concrete but its type is deliberately unproven',
            },
          ],
          targetAssertionId: renewedSeed.ownerFacts.typeAssertionId,
        }),
        headers: {
          authorization: yield* partyAuthorization,
          'idempotency-key': yield* customerFixtureUuid,
          'x-correlation-id': 'native-organization-type-correction',
          'x-ontos-composition-revision': snapshot.composition.revision,
        },
      });
      expect(correction.status).toBe(200);
      yield* assertOrganizationNotReleased;
      // Neither contacts nor source correlations were authored; their absence is not a redaction proof.
      const [finalJobs] = yield* admin<{ count: number }>`select count(*)::integer as count
      from symmy_integration.import_jobs where tenant_id=${tenantId}`;
      expect(finalJobs).toEqual({ count: 0 });
    }).pipe(Effect.scoped, Effect.provide(customerFixtureServices)),
  300_000,
);
