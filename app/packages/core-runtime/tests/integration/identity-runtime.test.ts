import { v1 } from '@authzed/authzed-node';
import { and, eq, inArray } from 'drizzle-orm';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { makeActionRepository } from '../../src/actions/repository.ts';
import { makeActionRuntime } from '../../src/actions/runtime.ts';
import { managedPrincipalsRead } from '../../src/auth/principal-administration-reads.ts';
import {
  AuthenticationNamespaceIdSchema,
  AuthenticationNamespaceRegistrationSchema,
} from '../../src/auth/external-identity-contracts.ts';
import {
  AuthenticationNamespaceRegistry,
  makeAuthenticationNamespaceRegistry,
} from '../../src/auth/external-identity/verifier.ts';
import {
  PrincipalManagementRepository,
  principalManagementRepositoryFromTransaction,
} from '../../src/auth/principal-management.ts';
import { makeSupportRecoveryPrincipalContextResolver } from '../../src/auth/support-recovery-principal-context.ts';
import { makeSystemPrincipalContextResolver } from '../../src/auth/system-principal-context.ts';
import { registerSystemWorkload } from '../../src/auth/system-workload-registration.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import {
  actionInvocations,
  accessWorkloadBindings,
  auditEvents,
  coreRelations,
  dataAccessEvents,
  domainEvents,
  legalEntities,
  outboxMessages,
  principalAuthBindings,
  principalCompanyMemberships,
  principals,
  tenants,
} from '../../src/db/schema.ts';
import { bindManagedApiKeyAction } from '../../src/modules/actions/bind-managed-api-key.action.ts';
import { bindSelfApiKeyAction } from '../../src/modules/actions/bind-self-api-key.action.ts';
import { changePrincipalStatusAction } from '../../src/modules/actions/change-principal-status.action.ts';
import { configureAgentAction } from '../../src/modules/actions/configure-agent.action.ts';
import { createNonHumanPrincipalAction } from '../../src/modules/actions/create-non-human-principal.action.ts';
import { recordSupportImpersonationAction } from '../../src/modules/actions/record-support-impersonation.action.ts';
import { setManagedApiKeyBindingStatusAction } from '../../src/modules/actions/set-managed-api-key-binding-status.action.ts';
import { setSelfApiKeyBindingStatusAction } from '../../src/modules/actions/set-self-api-key-binding-status.action.ts';
import { makeOperationalScopeRepository, makeOperationalScopeResolver } from '../../src/operations/context.ts';
import { makeTestOperationalScopeAccess } from '../../src/testing/access-gate.ts';
import { writeTestTenantScopes } from '../../src/testing/tenant-access.ts';
import { bindFixedAccessGate } from '../support/fixed-access-gate.ts';
import { cell, makeAuthority, makeCheck, principalHolder } from '../unit/access-decision-support.ts';
import { PrincipalIdSchema } from '../../src/access/ids.ts';
import { SPICEDB_CHECK_TIMEOUT_MS, createSpiceDbPermissionClient } from '../../src/permissions/client.ts';
import { loadSpiceDbConfig } from '../../src/permissions/config.ts';
import { newSpiceDbGrpcClient } from '../../src/permissions/spicedb-grpc-rpc.ts';
import { makeContextAccess } from '../../src/permissions/context-access.ts';
import { makeActionPermissionService, toSpiceDbActionObjectId } from '../../src/permissions/service.ts';
import { makeReadRuntime } from '../../src/reads/runtime.ts';
import { openActionRuntimeOptions } from '../support/action-runtime-options.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';
import { openModuleEntrypointGateway } from '../support/open-module-entrypoint-gateway.ts';
import { actionCreatedPrincipalId } from '../../src/auth/action-principal-ids.ts';
import { PLATFORM_TENANT } from '../../src/auth/platform-tenant.ts';

const staffAuthenticationNamespaceId = Schema.decodeSync(AuthenticationNamespaceIdSchema)('test.staff.better-auth.v1');
const authenticationNamespaceRegistry = makeAuthenticationNamespaceRegistry([
  Schema.decodeSync(AuthenticationNamespaceRegistrationSchema)({
    allowedAudiences: ['core-runtime-test'],
    authenticationNamespaceId: staffAuthenticationNamespaceId,
    provider: 'test-provider',
    requiresOperationAdmission: false,
    reservationPrincipalKind: 'human',
    subjectTypes: ['user', 'api_key'],
    trustedAttesterPrincipalIds: [],
  }),
]);

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });

const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const relationship = (
  resourceType: string,
  resourceId: string,
  relation: string,
  subjectType: string,
  subjectId: string,
) =>
  v1.Relationship.create({
    relation,
    resource: v1.ObjectReference.create({
      objectId: resourceId,
      objectType: resourceType,
    }),
    subject: v1.SubjectReference.create({
      object: v1.ObjectReference.create({
        objectId: subjectId,
        objectType: subjectType,
      }),
    }),
  });

/** The stable refusal code a failure carries; anything else is a defect this suite never expects. */
const refusedCode = <Failure>(failure: Failure): string =>
  Schema.is(Schema.Struct({ code: Schema.String }))(failure) ? failure.code : 'untyped_failure';

const runIdentityRead = <Value, Failure, Requirements>(read: Effect.Effect<Value, Failure, Requirements>) =>
  read.pipe(Effect.provideService(AuthenticationNamespaceRegistry, authenticationNamespaceRegistry));

it.layer(NodeCrypto.layer, { excludeTestServices: true })('identity runtime', (suite) => {
  suite.effect('runs identity mutations and tenant-isolated administration through live Action and Read runtimes', () =>
    Effect.gen(function* identityRuntimeIntegration() {
      const connections = yield* loadDatabaseConnectionPair();
      const spiceDbConfiguration = yield* loadSpiceDbConfig();
      const admin = yield* makeTestDatabaseFromClient(
        yield* makeTestPgClient(connections.admin.connectionString),
        coreRelations,
      );
      const runtimeDatabase = yield* makeTestDatabaseFromClient(
        yield* makeTestPgClient(connections.runtime.connectionString),
        coreRelations,
      );
      const principalManagementRepository = principalManagementRepositoryFromTransaction(
        runtimeDatabase,
        staffAuthenticationNamespaceId,
      );
      const runIdentityAction = <Value, Failure>(
        action: Effect.Effect<Value, Failure, PrincipalManagementRepository>,
      ) =>
        action.pipe(
          Effect.provideService(AuthenticationNamespaceRegistry, authenticationNamespaceRegistry),
          Effect.provideService(PrincipalManagementRepository, principalManagementRepository),
        );
      const tenantId = yield* nextUuid;
      const foreignTenantId = yield* nextUuid;
      const administratorPrincipalId = yield* nextUuid;
      const administratorAuthBindingId = yield* nextUuid;
      const foreignPrincipalId = yield* nextUuid;
      const supportTargetPrincipalId = yield* nextUuid;
      const supportTargetAuthBindingId = yield* nextUuid;
      const systemPrincipalId = yield* nextUuid;
      const providerUserId = `identity-runtime-user-${yield* nextUuid}`;
      const providerKeyId = `identity-runtime-key-${yield* nextUuid}`;
      const selfProviderKeyId = `identity-runtime-self-key-${yield* nextUuid}`;
      const companyId = yield* nextUuid;
      // Core gives the created agent its id from this creation reference; the test never chooses it.
      const agentCreationReference = `identity-runtime-agent-${yield* nextUuid}`;
      const agentPrincipalId = actionCreatedPrincipalId({
        kind: 'agent',
        reference: agentCreationReference,
        tenantId,
      });
      // The platform's own principals: a module's internal workload in one company, the release actor, and a module
      // principal of the platform tenant. No tenant-managed key may be bound to any of them, nor changed.
      const workloadPrincipalId = yield* nextUuid;
      const workloadAuthBindingId = yield* nextUuid;
      const releaseActorPrincipalId = yield* nextUuid;
      const platformModulePrincipalId = yield* nextUuid;
      const agentProviderKeyId = `identity-runtime-agent-key-${yield* nextUuid}`;
      const supportTargetUserId = `identity-runtime-target-${yield* nextUuid}`;
      const spiceDbClient = newSpiceDbGrpcClient(spiceDbConfiguration);
      const permissionClient = createSpiceDbPermissionClient(spiceDbConfiguration, SPICEDB_CHECK_TIMEOUT_MS);
      const contextAccess = makeContextAccess(permissionClient);
      const actionPermission = makeActionPermissionService(permissionClient);
      const operationalScope = yield* makeOperationalScopeResolver(
        makeOperationalScopeRepository({ executor: runtimeDatabase }, FIXTURE_DATABASE_IDENTITY_ENROLLMENT),
        makeTestOperationalScopeAccess(),
      );
      // Identity administration is decided by the one gate (O37): the actor kind is read from
      // `core.principals`, and the suite grants exactly the identity capabilities the admin holds.
      const identityCapabilities = [
        'core.identity.bind-managed-api-key',
        'core.identity.bind-self-api-key',
        'core.identity.agent-profile.configure',
        'core.identity.change-principal-status',
        'core.identity.configure-agent',
        'core.identity.create-non-human-principal',
        'core.identity.managed-api-key.bind',
        'core.identity.managed-api-key.change-status',
        'core.identity.principal-binding.change-status',
        'core.identity.principal-binding.read',
        'core.identity.principal.change-status',
        'core.identity.principal.create-non-human',
        'core.identity.principal.list-managed',
        'core.identity.principal.read-authentication-metadata',
        'core.identity.principal.read-personal-data',
        'core.identity.record-support-impersonation',
        'core.identity.self-api-key.bind',
        'core.identity.self-api-key.change-status',
        'core.identity.self-api-key.list',
        'core.identity.set-managed-api-key-binding-status',
        'core.identity.set-self-api-key-binding-status',
        'core.identity.support.impersonate',
      ];
      const identityHolder = principalHolder(PrincipalIdSchema.make(administratorPrincipalId));
      const identityAuthority = {
        cells: identityCapabilities.map((capability) => cell({ capability, holder: identityHolder })),
      };
      const authority = makeAuthority(identityAuthority);
      const accessGate = bindFixedAccessGate({
        authorityFor: () => authority.port,
        check: makeCheck({ authority: identityAuthority }).port,
        executor: runtimeDatabase,
      });
      const actionRuntime = makeActionRuntime(
        { executor: runtimeDatabase },
        makeActionRepository(yield* SecureRandom.SecureRandom),
        actionPermission,
        operationalScope,
        { ...openActionRuntimeOptions, accessDecision: accessGate, contextAccess },
      );
      const readRuntime = makeReadRuntime(
        { executor: runtimeDatabase },
        openModuleEntrypointGateway,
        operationalScope,
        contextAccess,
        { accessDecision: accessGate, databaseIdentities: FIXTURE_DATABASE_IDENTITY_ENROLLMENT },
      );
      const principal = {
        authBindingId: administratorAuthBindingId,
        authContextRef: `better-auth-session:${yield* nextUuid}`,
        authenticationNamespaceId: staffAuthenticationNamespaceId,
        authMethod: 'session' as const,
        principalId: administratorPrincipalId,
        tenantId,
      };
      /** The same administrator acting in one exact company: agent keys are bound per company. */
      const companyPrincipal = { ...principal, legalEntityId: companyId };
      const identityActionKeys = [
        'core.identity.bind-managed-api-key',
        'core.identity.bind-self-api-key',
        'core.identity.change-principal-status',
        'core.identity.configure-agent',
        'core.identity.create-non-human-principal',
        'core.identity.record-support-impersonation',
        'core.identity.set-managed-api-key-binding-status',
        'core.identity.set-self-api-key-binding-status',
      ] as const;
      const spiceDbRelationships = [
        relationship('tenant', tenantId, 'member', 'principal', administratorPrincipalId),
        relationship('tenant', tenantId, 'identity_admin', 'principal', administratorPrincipalId),
        relationship('tenant', tenantId, 'support', 'principal', administratorPrincipalId),
        ...identityActionKeys.flatMap((actionKey) => {
          const objectId = toSpiceDbActionObjectId({ actionKey, tenantId });
          return [
            relationship('action', objectId, 'executor', 'principal', administratorPrincipalId),
            relationship('action', objectId, 'executor', 'principal', systemPrincipalId),
          ];
        }),
      ];
      const cleanup = Effect.gen(function* cleanIdentityRuntimeFixtures() {
        // The principal lifecycle Actions record domain events (and their outbox rows) on each invocation.
        yield* admin.delete(outboxMessages).where(eq(outboxMessages.tenantId, tenantId));
        yield* admin.delete(domainEvents).where(eq(domainEvents.tenantId, tenantId));
        yield* admin.delete(principalCompanyMemberships).where(eq(principalCompanyMemberships.tenantId, tenantId));
        yield* admin.delete(dataAccessEvents).where(inArray(dataAccessEvents.tenantId, [tenantId]));
        yield* admin.delete(auditEvents).where(inArray(auditEvents.tenantId, [tenantId]));
        yield* admin.delete(actionInvocations).where(inArray(actionInvocations.tenantId, [tenantId]));
        yield* admin
          .delete(principalAuthBindings)
          .where(inArray(principalAuthBindings.tenantId, [tenantId, foreignTenantId]));
        yield* admin
          .delete(accessWorkloadBindings)
          .where(inArray(accessWorkloadBindings.tenantId, [tenantId, foreignTenantId]));
        yield* admin.delete(principals).where(inArray(principals.tenantId, [tenantId, foreignTenantId]));
        yield* admin.delete(tenants).where(eq(tenants.tenantId, foreignTenantId));
        // Core retains access intent (D27): the Tenant's scope and fence, and so the Tenant, stay.
      });

      const exercise = Effect.gen(function* exerciseIdentityRuntime() {
        const initialRelationshipsRequest = v1.WriteRelationshipsRequest.create({
          updates: spiceDbRelationships.map((item) =>
            v1.RelationshipUpdate.create({
              operation: v1.RelationshipUpdate_Operation.TOUCH,
              relationship: item,
            }),
          ),
        });
        yield* Effect.promise(() => spiceDbClient.promises.writeRelationships(initialRelationshipsRequest));
        yield* admin.insert(tenants).values([
          {
            defaultLocale: 'en',
            name: 'Identity runtime tenant',
            slug: `identity-runtime-${tenantId}`,
            status: 'active',
            tenantId,
          },
          {
            defaultLocale: 'en',
            name: 'Foreign identity runtime tenant',
            slug: `identity-runtime-${foreignTenantId}`,
            status: 'active',
            tenantId: foreignTenantId,
          },
        ]);
        // The company an agent belongs to; Core retains it with the Tenant's access intent (D27).
        yield* admin.insert(legalEntities).values({
          legalEntityId: companyId,
          legalName: 'Identity runtime company',
          registrationCountry: 'CZ',
          registrationNumber: `IDENTITY-RUNTIME-${companyId}`,
          status: 'active',
          tenantId,
        });
        // The identity Actions run under the Tenant's real access fence.
        // Scopes are written through the shared runtime identity, the one role that installs a tenant scope.
        yield* writeTestTenantScopes(runtimeDatabase, {
          legalEntityIds: [companyId],
          principalId: administratorPrincipalId,
          tenantId,
        });
        yield* admin.insert(principals).values([
          {
            displayName: 'Identity administrator',
            kind: 'human',
            principalId: administratorPrincipalId,
            status: 'active',
            tenantId,
          },
          {
            displayName: 'Foreign managed service',
            kind: 'service',
            principalId: foreignPrincipalId,
            status: 'active',
            tenantId: foreignTenantId,
          },
          {
            displayName: 'Support target',
            kind: 'human',
            principalId: supportTargetPrincipalId,
            status: 'active',
            tenantId,
          },
          {
            displayName: 'Identity runtime system',
            kind: 'system',
            principalId: systemPrincipalId,
            status: 'active',
            systemWorkloadKey: 'core.identity.integration-job',
            tenantId,
          },
          {
            displayName: 'CRM · zakládání klientů · Firma',
            kind: 'service',
            platformRole: 'internal_workload',
            principalId: workloadPrincipalId,
            status: 'active',
            tenantId,
          },
          {
            displayName: 'OntOS · vydání oprávnění',
            kind: 'system',
            platformRole: 'access_release_actor',
            principalId: releaseActorPrincipalId,
            status: 'active',
            systemWorkloadKey: 'core.access-release',
            tenantId,
          },
        ]);
        yield* admin
          .insert(tenants)
          .values({ ...PLATFORM_TENANT, status: 'active' })
          .onConflictDoNothing();
        // Any principal of the platform tenant is refused; it is never named like a module principal, so it can never
        // stand beside the platform's own `module:<app id>` principals that other suites on this database resolve.
        yield* admin.insert(principals).values({
          displayName: `identity-runtime platform-tenant principal ${platformModulePrincipalId}`,
          kind: 'service',
          principalId: platformModulePrincipalId,
          status: 'active',
          tenantId: PLATFORM_TENANT.tenantId,
        });
        yield* admin.insert(principalAuthBindings).values({
          authenticationNamespaceId: staffAuthenticationNamespaceId,
          principalAuthBindingId: workloadAuthBindingId,
          principalId: workloadPrincipalId,
          provider: 'better_auth',
          providerSubjectId: `identity-runtime-workload-key-${workloadAuthBindingId}`,
          status: 'active',
          subjectType: 'api_key',
          tenantId,
        });
        yield* admin.insert(principalAuthBindings).values([
          {
            authenticationNamespaceId: staffAuthenticationNamespaceId,
            principalAuthBindingId: administratorAuthBindingId,
            principalId: administratorPrincipalId,
            provider: 'better_auth',
            providerSubjectId: providerUserId,
            status: 'active',
            subjectType: 'user',
            tenantId,
          },
          {
            authenticationNamespaceId: staffAuthenticationNamespaceId,
            principalAuthBindingId: supportTargetAuthBindingId,
            principalId: supportTargetPrincipalId,
            provider: 'better_auth',
            providerSubjectId: supportTargetUserId,
            status: 'active',
            subjectType: 'user',
            tenantId,
          },
        ]);

        const created = yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              displayName: 'Managed runtime service',
              kind: 'service',
            },
            principal,
            registration: createNonHumanPrincipalAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        const binding = yield* runIdentityAction(
          actionRuntime.runAction({
            // A service principal's key is tenant-managed; an agent's key is company-bound (below).
            payload: {
              principalId: created.principalId,
              providerSubjectId: providerKeyId,
              scope: 'tenant-managed',
            },
            principal,
            registration: bindManagedApiKeyAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              authBindingId: binding.authBindingId,
              expectedStatus: 'active',
              newStatus: 'disabled',
              principalId: created.principalId,
              scope: 'tenant-managed',
            },
            principal,
            registration: setManagedApiKeyBindingStatusAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              authBindingId: binding.authBindingId,
              expectedStatus: 'disabled',
              newStatus: 'active',
              principalId: created.principalId,
              scope: 'tenant-managed',
            },
            principal,
            registration: setManagedApiKeyBindingStatusAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        // A company agent's key is bound for its one company (company-agent), after its audited profile.
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              creationReference: agentCreationReference,
              description: null,
              displayName: 'Identity runtime agent',
              modules: [],
              operation: 'create-agent',
              ownerPrincipalId: null,
              writePolicy: 'approval',
            },
            principal: companyPrincipal,
            registration: configureAgentAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        const bindManaged = (
          caller: typeof principal | typeof companyPrincipal,
          payload: { readonly principalId: string; readonly scope: 'company-agent' | 'tenant-managed' },
          providerSubjectId: string,
          transport: { readonly correlationId: string; readonly idempotencyKey: string },
        ) =>
          runIdentityAction(
            actionRuntime.runAction({
              payload: { ...payload, providerSubjectId },
              principal: caller,
              registration: bindManagedApiKeyAction,
              transport,
            }),
          );
        const freshTransport = Effect.all({ correlationId: nextUuid, idempotencyKey: nextUuid });
        const agentBinding = yield* bindManaged(
          companyPrincipal,
          { principalId: agentPrincipalId, scope: 'company-agent' },
          agentProviderKeyId,
          yield* freshTransport,
        );
        expect(agentBinding.status).toBe('active');
        for (const [expectedStatus, newStatus] of [
          ['active', 'disabled'],
          ['disabled', 'active'],
        ] as const) {
          yield* runIdentityAction(
            actionRuntime.runAction({
              payload: {
                authBindingId: agentBinding.authBindingId,
                expectedStatus,
                newStatus,
                principalId: agentPrincipalId,
                scope: 'company-agent',
              },
              principal: companyPrincipal,
              registration: setManagedApiKeyBindingStatusAction,
              transport: {
                correlationId: yield* nextUuid,
                idempotencyKey: yield* nextUuid,
              },
            }),
          );
        }
        // The two key kinds keep their own fences: a service never gets an agent key, an agent never a
        // tenant-managed one, an agent key needs the exact company, and an agent key cannot manage a
        // tenant-managed binding.
        const refusals = [
          yield* Effect.flip(
            bindManaged(
              companyPrincipal,
              { principalId: created.principalId, scope: 'company-agent' },
              `${agentProviderKeyId}-service`,
              yield* freshTransport,
            ),
          ),
          yield* Effect.flip(
            bindManaged(
              principal,
              { principalId: agentPrincipalId, scope: 'tenant-managed' },
              `${agentProviderKeyId}-tenant`,
              yield* freshTransport,
            ),
          ),
          yield* Effect.flip(
            bindManaged(
              principal,
              { principalId: agentPrincipalId, scope: 'company-agent' },
              `${agentProviderKeyId}-tenantless`,
              yield* freshTransport,
            ),
          ),
          yield* Effect.flip(
            runIdentityAction(
              actionRuntime.runAction({
                payload: {
                  authBindingId: binding.authBindingId,
                  expectedStatus: 'active',
                  newStatus: 'disabled',
                  principalId: created.principalId,
                  scope: 'company-agent',
                },
                principal: companyPrincipal,
                registration: setManagedApiKeyBindingStatusAction,
                transport: {
                  correlationId: yield* nextUuid,
                  idempotencyKey: yield* nextUuid,
                },
              }),
            ),
          ),
        ];
        expect(refusals.map((failure) => refusedCode(failure))).toEqual([
          'identity_target_invalid',
          'identity_target_invalid',
          'identity_target_invalid',
          'identity_target_invalid',
        ]);
        // Only the platform keys and retires its own principals' keys: a tenant administrator binds no key to the
        // internal workload principal, the release actor or a platform-tenant principal, and changes none of their keys.
        const platformRefusals = [
          yield* Effect.flip(
            bindManaged(
              principal,
              { principalId: workloadPrincipalId, scope: 'tenant-managed' },
              `${providerKeyId}-platform-workload`,
              yield* freshTransport,
            ),
          ),
          yield* Effect.flip(
            bindManaged(
              principal,
              { principalId: releaseActorPrincipalId, scope: 'tenant-managed' },
              `${providerKeyId}-platform-release-actor`,
              yield* freshTransport,
            ),
          ),
          yield* Effect.flip(
            bindManaged(
              principal,
              { principalId: platformModulePrincipalId, scope: 'tenant-managed' },
              `${providerKeyId}-platform-module`,
              yield* freshTransport,
            ),
          ),
          yield* Effect.flip(
            runIdentityAction(
              actionRuntime.runAction({
                payload: {
                  authBindingId: workloadAuthBindingId,
                  expectedStatus: 'active',
                  newStatus: 'revoked',
                  principalId: workloadPrincipalId,
                  reason: 'Not a tenant key',
                  scope: 'tenant-managed',
                },
                principal,
                registration: setManagedApiKeyBindingStatusAction,
                transport: yield* freshTransport,
              }),
            ),
          ),
        ];
        expect(platformRefusals.map((failure) => refusedCode(failure))).toEqual([
          'identity_target_invalid',
          'identity_target_invalid',
          'identity_target_invalid',
          'identity_target_invalid',
        ]);
        const [workloadBinding] = yield* admin
          .select({ status: principalAuthBindings.status })
          .from(principalAuthBindings)
          .where(eq(principalAuthBindings.principalAuthBindingId, workloadAuthBindingId));
        expect(workloadBinding?.status).toBe('active');
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              expectedStatus: 'active',
              newStatus: 'disabled',
              principalId: created.principalId,
              reason: 'Exercise disabled managed-principal state',
            },
            principal,
            registration: changePrincipalStatusAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              expectedStatus: 'disabled',
              newStatus: 'active',
              principalId: created.principalId,
            },
            principal,
            registration: changePrincipalStatusAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        const selfBinding = yield* runIdentityAction(
          actionRuntime.runAction({
            payload: { providerSubjectId: selfProviderKeyId },
            principal,
            registration: bindSelfApiKeyAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              authBindingId: selfBinding.authBindingId,
              expectedStatus: 'active',
              newStatus: 'disabled',
            },
            principal,
            registration: setSelfApiKeyBindingStatusAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              authBindingId: selfBinding.authBindingId,
              expectedStatus: 'disabled',
              newStatus: 'active',
            },
            principal,
            registration: setSelfApiKeyBindingStatusAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: yield* nextUuid,
            },
          }),
        );
        const listed = yield* runIdentityRead(
          readRuntime.runRead({
            input: { limit: 100, offset: 0, scope: 'tenant-managed' },
            principal,
            registration: managedPrincipalsRead,
            transport: { correlationId: yield* nextUuid },
          }),
        );

        expect(binding.status).toBe('active');
        expect(
          listed.items.map(({ authBindingId, principalId: listedPrincipalId }) => ({
            // The binding fields are a governed field group (O58): the fixture's gate allows them, so
            // they are present; the accessor keeps the optional declared shape honest.
            authBindingId: Option.getOrThrow(Option.fromUndefinedOr(authBindingId).pipe(Option.flatten)),
            principalId: listedPrincipalId,
          })),
        ).toEqual([
          {
            authBindingId: binding.authBindingId,
            principalId: created.principalId,
          },
        ]);
        yield* runIdentityRead(
          readRuntime.runRead({
            input: { limit: 100, offset: 0, scope: 'tenant-managed' },
            principal: {
              authBindingId: selfBinding.authBindingId,
              authContextRef: `better-auth-api-key:${selfProviderKeyId}`,
              authenticationNamespaceId: staffAuthenticationNamespaceId,
              authMethod: 'api_key',
              principalId: administratorPrincipalId,
              tenantId,
            },
            registration: managedPrincipalsRead,
            transport: { correlationId: yield* nextUuid },
          }),
        );
        const committed = yield* admin
          .select({
            actionKey: actionInvocations.actionKey,
            status: actionInvocations.status,
          })
          .from(actionInvocations)
          .where(eq(actionInvocations.tenantId, tenantId));
        expect(
          [
            ...new Set(committed.filter(({ status }) => status === 'succeeded').map(({ actionKey }) => actionKey)),
          ].toSorted(),
        ).toEqual(identityActionKeys.filter((actionKey) => !actionKey.includes('support')).toSorted());
        const [readEvidence] = yield* admin
          .select({ resultCount: dataAccessEvents.resultCount })
          .from(dataAccessEvents)
          .where(
            and(
              eq(dataAccessEvents.tenantId, tenantId),
              eq(dataAccessEvents.evidencePolicyKey, 'core.identity.managed-principals.access.v1'),
            ),
          );
        expect(readEvidence?.resultCount).toBe(1);
        const [apiKeyReadEvidence] = yield* admin
          .select({ authBindingId: dataAccessEvents.authBindingId })
          .from(dataAccessEvents)
          .where(and(eq(dataAccessEvents.tenantId, tenantId), eq(dataAccessEvents.authMethod, 'api_key')));
        expect(apiKeyReadEvidence?.authBindingId).toBe(selfBinding.authBindingId);

        // A connector-partner integration (Symmy) names its partner when it is created, and its list row says so.
        const connector = yield* runIdentityAction(
          actionRuntime.runAction({
            payload: { displayName: 'Symmy', integrationKind: 'symmy', kind: 'integration' },
            principal,
            registration: createNonHumanPrincipalAction,
            transport: { correlationId: yield* nextUuid, idempotencyKey: yield* nextUuid },
          }),
        );
        const [connectorRow] = yield* admin
          .select({ integrationKind: principals.integrationKind, kind: principals.kind })
          .from(principals)
          .where(and(eq(principals.tenantId, tenantId), eq(principals.principalId, connector.principalId)));
        expect(connectorRow).toEqual({ integrationKind: 'symmy', kind: 'integration' });
        const connectors = yield* runIdentityRead(
          readRuntime.runRead({
            input: { limit: 100, offset: 0, scope: 'tenant-managed' },
            principal,
            registration: managedPrincipalsRead,
            transport: { correlationId: yield* nextUuid },
          }),
        );
        expect(
          connectors.items
            .filter(({ principalId: listedPrincipalId }) => listedPrincipalId === connector.principalId)
            .map(({ integrationKind }) => Option.getOrNull(integrationKind)),
        ).toEqual(['symmy']);
        // A partner is named only for an integration, never for a service (core_principals_integration_kind_ck).
        yield* Effect.flip(
          admin
            .insert(principals)
            .values({ displayName: 'Robot', integrationKind: 'symmy', kind: 'service', status: 'active', tenantId }),
        );

        yield* admin.insert(accessWorkloadBindings).values({
          bindingId: yield* nextUuid,
          createdAt: DateTime.toDateUtc(yield* DateTime.now),
          incarnation: yield* nextUuid,
          principalId: systemPrincipalId,
          status: 'active',
          tenantId,
          workloadKey: 'core.identity.integration-job',
        });
        const systemPrincipal = yield* makeSystemPrincipalContextResolver({
          executor: runtimeDatabase,
        }).resolveEnrolled({
          registration: registerSystemWorkload({
            jobKey: 'core.identity.integration-job',
          }),
          runReference: yield* nextUuid,
          tenantId,
        });
        const systemDenied = yield* runIdentityAction(
          Effect.flip(
            actionRuntime.runAction({
              payload: {
                displayName: 'Executor-only system integration',
                kind: 'integration',
              },
              principal: systemPrincipal,
              registration: createNonHumanPrincipalAction,
              transport: {
                correlationId: yield* nextUuid,
                idempotencyKey: yield* nextUuid,
              },
            }),
          ),
        );
        expect(Predicate.isTagged(systemDenied, 'ActionPermissionDenied')).toBe(true);
        // O29, O67-Q5: a trusted workload never gains a human capability, so no relationship or
        // assignment can make it run an identity declaration. It is refused on the read too.
        const systemReadDenied = yield* Effect.flip(
          runIdentityRead(
            readRuntime.runRead({
              input: { limit: 100, offset: 0, scope: 'tenant-managed' },
              principal: systemPrincipal,
              registration: managedPrincipalsRead,
              transport: { correlationId: yield* nextUuid },
            }),
          ),
        );
        expect(Predicate.isTagged(systemReadDenied, 'ReadPermissionDenied')).toBe(true);

        const supportReason = 'Investigate a live support incident';
        const supportSessionRef = `better-auth-session:${yield* nextUuid}`;
        const supportCheckpoints = [
          { checkpoint: 'requested', correlationId: yield* nextUuid, idempotencyId: yield* nextUuid },
          { checkpoint: 'started', correlationId: yield* nextUuid, idempotencyId: yield* nextUuid },
        ] as const;
        yield* runIdentityAction(
          Effect.forEach(
            supportCheckpoints,
            ({ checkpoint, correlationId, idempotencyId }) =>
              actionRuntime.runAction({
                payload: withOptionalProperty(
                  {
                    checkpoint,
                    originalPrincipalId: administratorPrincipalId,
                    reason: supportReason,
                  },
                  checkpoint === 'started',
                  'sessionRef',
                  supportSessionRef,
                  {
                    targetPrincipalId: supportTargetPrincipalId,
                  },
                ),
                principal,
                registration: recordSupportImpersonationAction,
                transport: {
                  correlationId,
                  idempotencyKey: `support-live-${checkpoint}-${idempotencyId}`,
                },
              }),
            { concurrency: 1, discard: true },
          ),
        );
        const supportRelationship = relationship('tenant', tenantId, 'support', 'principal', administratorPrincipalId);
        const removeSupportRelationshipRequest = v1.WriteRelationshipsRequest.create({
          updates: [
            v1.RelationshipUpdate.create({
              operation: v1.RelationshipUpdate_Operation.DELETE,
              relationship: supportRelationship,
            }),
          ],
        });
        yield* Effect.promise(() => spiceDbClient.promises.writeRelationships(removeSupportRelationshipRequest));
        yield* admin
          .update(principalAuthBindings)
          .set({
            revokedAt: DateTime.toDateUtc(DateTime.makeUnsafe('2026-08-09T00:00:00.000Z')),
            status: 'revoked',
          })
          .where(eq(principalAuthBindings.principalAuthBindingId, administratorAuthBindingId));
        yield* admin
          .update(principals)
          .set({ status: 'disabled' })
          .where(inArray(principals.principalId, [administratorPrincipalId, supportTargetPrincipalId]));
        const recoveryPrincipal = yield* makeSupportRecoveryPrincipalContextResolver(
          { executor: runtimeDatabase },
          { authenticationNamespaceId: staffAuthenticationNamespaceId },
        ).resolveStoppedImpersonation({
          originalAuthBindingId: administratorAuthBindingId,
          originalPrincipalId: administratorPrincipalId,
          originalSessionId: yield* nextUuid,
          tenantId,
        });
        const stopped = yield* runIdentityAction(
          actionRuntime.runAction({
            payload: {
              checkpoint: 'stopped',
              originalPrincipalId: administratorPrincipalId,
              reason: supportReason,
              sessionRef: supportSessionRef,
              targetPrincipalId: supportTargetPrincipalId,
            },
            principal: recoveryPrincipal,
            registration: recordSupportImpersonationAction,
            transport: {
              correlationId: yield* nextUuid,
              idempotencyKey: `support-live-stopped-${yield* nextUuid}`,
            },
          }),
        );
        expect(stopped).toEqual({ checkpoint: 'stopped', recorded: true });
        const supportAudits = yield* admin
          .select({ evidence: auditEvents.evidenceJson })
          .from(auditEvents)
          .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.eventType, 'action.executed')));
        expect(
          supportAudits
            .map(({ evidence }) =>
              Predicate.isObjectKeyword(evidence) && evidence !== null && 'checkpoint' in evidence
                ? evidence.checkpoint
                : undefined,
            )
            .filter((checkpoint): checkpoint is string => Predicate.isString(checkpoint))
            .toSorted(),
        ).toEqual(['requested', 'started', 'stopped']);
        const supportAccess = yield* admin
          .select({ count: dataAccessEvents.resultCount })
          .from(dataAccessEvents)
          .where(
            and(
              eq(dataAccessEvents.tenantId, tenantId),
              eq(dataAccessEvents.evidencePolicyKey, 'core.identity.record-support-impersonation.access.v1'),
            ),
          );
        expect(supportAccess.length).toBe(6);
        const succeededIdentityActions = yield* admin
          .select({ actionKey: actionInvocations.actionKey })
          .from(actionInvocations)
          .where(and(eq(actionInvocations.tenantId, tenantId), eq(actionInvocations.status, 'succeeded')));
        expect([...new Set(succeededIdentityActions.map(({ actionKey }) => actionKey))].toSorted()).toEqual(
          [...identityActionKeys].toSorted(),
        );
      });
      const cleanupRelationships = Effect.suspend(() => {
        const request = v1.WriteRelationshipsRequest.create({
          updates: spiceDbRelationships.map((item) =>
            v1.RelationshipUpdate.create({
              operation: v1.RelationshipUpdate_Operation.DELETE,
              relationship: item,
            }),
          ),
        });
        return Effect.promise(() => spiceDbClient.promises.writeRelationships(request));
      });
      const release = cleanup.pipe(
        Effect.ensuring(cleanupRelationships.pipe(Effect.orDie)),
        Effect.ensuring(
          Effect.sync(() => {
            permissionClient.close();
            spiceDbClient.close();
          }),
        ),
      );
      yield* Effect.addFinalizer(() => release.pipe(Effect.orDie));
      yield* exercise;
    }),
  );
});
