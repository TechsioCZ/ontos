import {
  ActionAuthorizationPreflightDatabaseLive,
  ContextAccessLive,
  DatabaseIdentityEnrollmentContext,
  makeActiveApplicationCompositionService,
  TenantModuleStateServiceLive,
} from '@app/core-runtime';
import type { ActiveApplicationCompositionSnapshot, TrustedPrincipalContext } from '@app/core-runtime';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import {
  ActionRepositoryLive,
  ModuleEntrypointGatewayLive,
  ModuleStateGateLive,
} from '@app/core-runtime/actions/runtime-wiring';
import {
  isVerifiedGatewayPrincipalContext,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { defineDatabaseIdentityEnrollment } from '@app/core-runtime/db/database-identity-manifest';
import { makeScriptedBoundAccessGate } from '@app/core-runtime/testing/access-gate';
import { ActionRepository, makeActionRuntime } from '@app/core-runtime/testing/actions';
import { CoreDatabase, deleteTestCoreOutbox } from '@app/core-runtime/testing/owner-evidence';
import { PgClient } from '@effect/sql-pg';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Context, Effect, Layer, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { allowOwnerAuthorizationOverlay } from '../../../../packages/core-runtime/src/access/enforcement/owner-overlay.ts';
import { preserveSystemPrincipalContextTrust } from '../../../../packages/core-runtime/src/auth/system-principal-context-provenance.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { guardPoolAcquisition } from '../../../../packages/core-runtime/src/db/transaction-io-guard.ts';
import { openGovernedTransaction } from '../../../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { ModuleEntrypointGateway } from '../../../../packages/core-runtime/src/modules/module-entrypoint-gateway.ts';
import { ModuleStateGate } from '../../../../packages/core-runtime/src/modules/module-state-gate.ts';
import { testDatabaseClients } from '../../../../packages/core-runtime/tests/support/database.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { PartyRegistryGuestResolverFactory } from '../../src/integrations/party-registry-guest-resolver.ts';
import { PartyRegistryRetailPartyResolverFactory } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import { ProfileReactivationEligibilityEvaluatorFactory } from '../../src/integrations/profile-reactivation-eligibility.ts';
import {
  CommerceSourceProcessingEligibility,
  CommerceSourceProcessingRejected,
} from '../../src/integrations/source-processing-eligibility.ts';
import type { CommerceSourceProcessingRequest } from '../../src/integrations/source-processing-eligibility.ts';
import { CommerceSourceProfileOwnerProof } from '../../src/integrations/source-profile-owner-proof.ts';
import type { SourceProfileAdmission } from '../../src/integrations/source-profile-owner-proof.ts';
import { ProfilePersistenceDependencyFailure } from '../../src/persistence/profile-persistence.ts';
import { ProfileCounterpartyRoleEligibilityResolverFactory } from '../../src/profile-counterparty-role-eligibility.ts';
import { sourceProfileItemSavepointsLive } from '../../src/services/source-profile-item-savepoints.service.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { allowFixtureSourceProcessing, allowFixtureSourceSync } from './source-processing-allowance.fixture.ts';

/** The events an owner call leaves among the statements, one per call over the wire. */
export const OWNER_CALLS = ['party', 'party-set', 'privacy', 'privacy-set'] as const;
type OwnerCall = (typeof OWNER_CALLS)[number];

export const profileRegister = {
  issuer: 'internal-bulk-profile',
  mappingRevision: 'mapping-1',
  namespace: 'customer-register',
  recordType: 'customer',
  route: { id: 'internal-bulk-profile-route', revision: 'route-1' },
};

const PARTY_MODULE = 'party.registry' as const;
const enrollment = defineDatabaseIdentityEnrollment([]);
const permitsEveryRecord = (_recordId: string) => true;
const unused = (service: string) => () => Effect.die(`A source Profile asks no ${service}`);

/**
 * The real Action runtime of Customer Context on PostgreSQL, for a source integration of a tenant of its own, with the
 * given composition installed. Party and Privacy answer from a script and every call to them lands in
 * `events` between the statements, so a suite can compare what one bulk call costs with what its single calls cost. The
 * access gate is scripted: authorization has its own suites.
 */
export const makeSourceProfileActionRuntime = Effect.fn('SourceProfileActionRuntime.make')(
  function* makeSourceProfileActionRuntime(snapshot: ActiveApplicationCompositionSnapshot, sourceSync: boolean) {
    const crypto = yield* SecureRandom.SecureRandom;
    const [tenantId, legalEntityId, principalId] = yield* Effect.all(
      [crypto.uuidV4(), crypto.uuidV4(), crypto.uuidV4()] as const,
      { concurrency: 1 },
    );
    const { revision: compositionRevision } = snapshot.composition;
    const { admin, runtime: client } = yield* testDatabaseClients;
    yield* admin`insert into core.tenants (tenant_id, slug, name, status, default_locale)
      values (${tenantId}::uuid, ${tenantId}, 'Bulk profiles', 'active', 'en')`;
    yield* admin`insert into core.legal_entities (legal_entity_id, tenant_id, legal_name, registration_country, registration_number, status)
      values (${legalEntityId}::uuid, ${tenantId}::uuid, 'Bulk profiles', 'CZ', ${legalEntityId}, 'active')`;
    yield* admin`insert into core.principals (principal_id, tenant_id, kind, display_name, status)
      values (${principalId}::uuid, ${tenantId}::uuid, 'service', 'Bulk profiles', 'active')`;
    yield* admin`insert into core.principal_auth_bindings
      (principal_auth_binding_id, tenant_id, principal_id, provider, subject_type, provider_subject_id, status, authentication_namespace_id)
      values (${principalId}::uuid, ${tenantId}::uuid, ${principalId}::uuid, 'internal-bulk', 'api_key', ${principalId}, 'active', 'core-identity')`;
    // Both fences an Action of this company holds: the tenant context's and the company's own.
    yield* Effect.forEach(
      [null, legalEntityId],
      Effect.fn(function* openAccessScope(company) {
        const scopeId = yield* crypto.uuidV4();
        yield* admin`insert into core.access_scopes (scope_id, tenant_id, tenant_context_id, legal_entity_id)
          values (${scopeId}::uuid, ${tenantId}::uuid, ${company === null ? tenantId : null}::uuid, ${company}::uuid)`;
        yield* admin`insert into core.access_scope_fences (tenant_id, scope_id, state, revision)
          values (${tenantId}::uuid, ${scopeId}::uuid, 'Ready', 1)`;
      }),
      { concurrency: 1, discard: true },
    );
    yield* Effect.forEach(
      ['commerce.customer-context', PARTY_MODULE, 'privacy.core'],
      (moduleKey) => admin`insert into core.tenant_module_states (tenant_id, module_key, state)
        values (${tenantId}::uuid, ${moduleKey}, 'active')`,
      { concurrency: 1, discard: true },
    );
    yield* admin`insert into commerce_customer_context.customer_profile_source_routes
      (tenant_id, legal_entity_id, route_id, route_revision, mapping_revision, issuer, namespace, record_type, principal_id, active)
      values (${tenantId}::uuid, ${legalEntityId}::uuid, ${profileRegister.route.id}, ${profileRegister.route.revision},
        ${profileRegister.mappingRevision}, ${profileRegister.issuer}, ${profileRegister.namespace},
        ${profileRegister.recordType}, ${principalId}::uuid, true)`;
    // Core keeps its append-only evidence; only the dispatch queue of this disposable tenant is released.
    yield* Effect.addFinalizer(() => deleteTestCoreOutbox(admin, tenantId).pipe(Effect.orDie));

    const events: string[] = [];
    let partyAdmits = permitsEveryRecord;
    let privacyAllows = permitsEveryRecord;
    const called = (owner: OwnerCall) => Effect.sync(() => events.push(owner));
    const executor = yield* make({ relations: coreRelations }).pipe(
      Effect.provideService(PgClient.PgClient, guardPoolAcquisition(client)),
      Effect.provideService(EffectLogger, { logQuery: (query) => Effect.sync(() => events.push(query)) }),
      Effect.provideContext(yield* Layer.build(DefaultServices)),
    );
    const principal: TrustedPrincipalContext = trustVerifiedGatewayPrincipalContext(
      yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
        authBindingId: principalId,
        authContextRef: 'api_key:internal-bulk-profile',
        authMethod: 'api_key',
        legalEntityId,
        principalId,
        tenantId,
      }),
      compositionRevision,
    );
    const database = Layer.succeed(CoreDatabase, { executor });
    const core = yield* Layer.build(
      Layer.mergeAll(ActionRepositoryLive, ModuleEntrypointGatewayLive).pipe(
        Layer.provideMerge(ModuleStateGateLive),
        Layer.provide(TenantModuleStateServiceLive),
        Layer.provide(database),
      ),
    );
    const runtime = makeActionRuntime(
      { executor },
      Context.get(core, ActionRepository),
      { checkActionPermission: () => Effect.succeed('allowed') },
      {
        resolve: ({ correlationId }) =>
          Effect.succeed(
            preserveSystemPrincipalContextTrust(principal, { ...principal, correlationId, legalEntityId }),
          ),
      },
      {
        accessDecision: makeScriptedBoundAccessGate('allowed').bound,
        applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
        databaseIdentities: enrollment,
        expectedDeployment: ultramodernApiMarker,
        moduleEntrypointGateway: Context.get(core, ModuleEntrypointGateway),
        moduleStateGate: Context.get(core, ModuleStateGate),
        openGovernedTransaction: (transaction, scope, identities) =>
          openGovernedTransaction(transaction, scope, identities),
        ownerAuthorizationOverlay: allowOwnerAuthorizationOverlay,
        ownerRegistration: commerceCustomerContextRegistration,
        resolveCompositionRevision: () => Effect.succeed(compositionRevision),
      },
    );
    /** Party answers for a person whose record it admits; any other person is one it cannot answer for. */
    const admittedPerson = (
      partyResourceId: string,
      recordId: string,
    ): ReturnType<(typeof CommerceSourceProfileOwnerProof.Service)['retail']> =>
      partyAdmits(recordId)
        ? Effect.succeed({
            currentAdmission: {
              outcome: 'SOURCE_PERSON_CURRENT' as const,
              partyRef: {
                moduleId: PARTY_MODULE,
                resourceId: partyResourceId,
                resourceType: 'party.registry.party' as const,
                tenantId,
              },
              partyRevision: 1,
              sourceActionInvocationId: principalId,
              sourceDecisionRef: {
                moduleId: PARTY_MODULE,
                resourceId: principalId,
                resourceType: 'party.registry.party-match-decision' as const,
                tenantId,
              },
              sourceReference: {
                occurrenceId: `${recordId}-a`,
                recordId,
                source: { issuer: 'party', namespace: 'party', recordType: 'person', routeRef: 'party' },
              },
            },
            outcome: 'CURRENT_PARTY_RESOLVED' as const,
            partyResourceId,
            partyResourceRevision: '1',
          })
        : Effect.fail(new ProfilePersistenceDependencyFailure({ reason: 'scripted' }));
    /** Party answers for a Counterparty whose record it admits as this company's current customer. */
    const admittedCounterparty = (
      counterpartyResourceId: string,
      recordId: string,
    ): ReturnType<(typeof CommerceSourceProfileOwnerProof.Service)['counterparty']> => {
      const partyResourceId = `party-${counterpartyResourceId}`;
      const roleResourceId = `role-${counterpartyResourceId}`;
      const partyResource = <const Type extends string>(resourceType: Type, resourceId: string) => ({
        moduleId: PARTY_MODULE,
        resourceId,
        resourceType,
        tenantId,
      });
      return partyAdmits(recordId)
        ? Effect.succeed({
            counterpartyResourceRevision: '1',
            currentAdmission: {
              counterpartyRef: partyResource('party.registry.counterparty', counterpartyResourceId),
              counterpartyRevision: '1',
              currentCustomerRoleRef: partyResource('party.registry.counterparty-role-period', roleResourceId),
              currentCustomerRoleRevision: '1',
              legalEntityRef: {
                moduleId: 'core.identity' as const,
                resourceId: legalEntityId,
                resourceType: 'core.identity.legal-entity' as const,
                tenantId,
              },
              outcome: 'CUSTOMER_CURRENT' as const,
              partyRef: partyResource('party.registry.party', partyResourceId),
              partyRevision: 1,
              sourceReference: {
                occurrenceId: `${recordId}-a`,
                recordId,
                source: { issuer: 'party', namespace: 'party', recordType: 'organization', routeRef: 'party' },
              },
            },
            managedLegalEntityId: legalEntityId,
            outcome: 'ELIGIBLE' as const,
            partyResourceId,
            partyResourceRevision: '1',
            roleResourceId,
            roleResourceRevision: '1',
          })
        : Effect.fail(new ProfilePersistenceDependencyFailure({ reason: 'scripted' }));
    };
    /** Privacy knows the workload by the call's verified scope object; a copy of it proves nothing, as on the wire. */
    const decide = (
      scope: Parameters<typeof allowFixtureSourceProcessing>[0],
      input: CommerceSourceProcessingRequest,
      requirementKey: string,
    ) =>
      isVerifiedGatewayPrincipalContext(scope) && privacyAllows(input.source?.recordId ?? '')
        ? (sourceSync ? allowFixtureSourceSync : allowFixtureSourceProcessing)(scope, input, requirementKey)
        : Effect.fail(new CommerceSourceProcessingRejected({ code: 'DENIED', reason: 'scripted' }));
    const services = yield* Layer.build(
      Layer.mergeAll(
        ContextAccessLive,
        // The production composition: the savepoints run on the database the Action runtime holds its transaction on.
        sourceProfileItemSavepointsLive.pipe(
          Layer.provide(ActionAuthorizationPreflightDatabaseLive),
          Layer.provide(database),
          Layer.provide(Layer.succeed(DatabaseIdentityEnrollmentContext, enrollment)),
        ),
        Layer.succeed(CommerceSourceProfileOwnerProof, {
          // As Party's set read does: one person it cannot answer for fails the whole set.
          admissionSet: (_scope, items) =>
            called('party-set').pipe(
              Effect.andThen(
                Effect.forEach(
                  items,
                  (item): Effect.Effect<SourceProfileAdmission, ProfilePersistenceDependencyFailure> =>
                    item.kind === 'RETAIL'
                      ? admittedPerson(item.partyRef.resourceId, item.partySourceReference.recordId).pipe(
                          Effect.map((proof) => ({ kind: 'RETAIL' as const, proof })),
                        )
                      : admittedCounterparty(item.counterpartyResourceId, item.partySourceReference.recordId).pipe(
                          Effect.map((proof) => ({ kind: 'COUNTERPARTY' as const, proof })),
                        ),
                  { concurrency: 1 },
                ),
              ),
            ),
          counterparty: (_scope, counterpartyResourceId, _source, { recordId }) =>
            called('party').pipe(Effect.andThen(admittedCounterparty(counterpartyResourceId, recordId))),
          retail: (_scope, partyRef, _source, { recordId }) =>
            called('party').pipe(Effect.andThen(admittedPerson(partyRef.resourceId, recordId))),
        }),
        Layer.succeed(CommerceSourceProcessingEligibility, {
          check: (scope, input, requirementKey) =>
            called('privacy').pipe(Effect.andThen(decide(scope, input, requirementKey))),
          checkSet: (scope, inputs, requirementKey) =>
            called('privacy-set').pipe(
              Effect.andThen(
                Effect.forEach(inputs, (input) => decide(scope, input, requirementKey).pipe(Effect.result), {
                  concurrency: 1,
                }),
              ),
            ),
        }),
        Layer.succeed(PartyRegistryRetailPartyResolverFactory, { make: () => unused('Retail Party') }),
        Layer.succeed(PartyRegistryGuestResolverFactory, { make: () => unused('guest Party') }),
        Layer.succeed(ProfileCounterpartyRoleEligibilityResolverFactory, { make: () => unused('Counterparty role') }),
        Layer.succeed(ProfileReactivationEligibilityEvaluatorFactory, {
          make: () => unused('reactivation'),
          observe: unused('reactivation'),
        }),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ONTOS_PRIVACY_SOURCE_SYNC_PROCESSING_ENABLED: String(sourceSync) }),
        ),
      ),
    );
    return {
      admin,
      events,
      legalEntityId,
      principal,
      runtime,
      /** Names the source records Party can admit and Privacy allows; both answer for every record until then. */
      scriptOwners: (answers: { readonly party?: typeof partyAdmits; readonly privacy?: typeof privacyAllows }) => {
        partyAdmits = answers.party ?? permitsEveryRecord;
        privacyAllows = answers.privacy ?? permitsEveryRecord;
      },
      services,
      tenantId,
    };
  },
);
