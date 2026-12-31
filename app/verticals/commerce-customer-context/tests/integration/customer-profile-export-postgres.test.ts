import { randomUUID } from 'node:crypto';
import { ContextAccessLive, makeActiveApplicationCompositionService, runAction } from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { CustomerProfileExportAvailableSchema } from '@app/party-registry/api/customer-profile-export';
import { pageEligibleCustomers } from '../../src/api/customer-profile-export-page.read.ts';
import { EnsureRetailCustomerProfilePayloadSchema } from '../../shared/actions/ensure-retail-customer-profile.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { ensureRetailCustomerProfileAction } from '../../src/actions/ensure-retail-customer-profile.action.ts';
import { PartyRegistryRetailPartyResolverFactory } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import { ProfileCounterpartyRoleEligibilityResolverFactory } from '../../src/profile-counterparty-role-eligibility.ts';
import {
  profileReactivationEligibilityEvaluatorFactoryLive,
  profileReconfirmationPolicyUnavailableLive,
} from '../../src/integrations/profile-reactivation-eligibility.ts';
import { partyRegistryGuestResolverFactoryLive } from '../../src/integrations/party-registry-guest-resolver.ts';
import {
  customerExportPageUnavailable,
  readCurrentCustomerExportCandidates,
  readCustomerExportCandidates,
  readCustomerExportEligibility,
} from '../../src/persistence/customer-profile-export-persistence.ts';
import type { CustomerExportCursor } from '../../src/persistence/customer-profile-export-persistence.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

/** CI-only PostgreSQL proof: the exact native Ensure used by completed shop enrollment has no import binding. */
it.layer(Layer.merge(platform, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'native shop profile enters company export candidates without changing source-only paging, and guests/foreign scopes do not',
    () =>
      Effect.gen(function* nativeProfileCandidates() {
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
          'party-registry',
          'privacy',
        ]);
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1096-profile-source',
        });
        const database = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const admin = Context.get(database, PgClient.PgClient);
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionExecutor: 'manager-only',
            actionKeys: [ensureRetailCustomerProfileAction.descriptor.actionKey],
            additionalLegalEntity: 'same-tenant',
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            allowedAudiences: ['commerce-customer-context'],
            applicationComposition: makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
            authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: snapshot.composition.revision,
            expectedDeployment: ultramodernApiMarker,
            moduleKeys: ['commerce.customer-context', 'party.registry', 'privacy.core'],
            ownerRegistration: commerceCustomerContextRegistration,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          }),
          (current) => current.close().pipe(Effect.orDie),
        );
        const ownerDependencies = Layer.mergeAll(
          Layer.succeed(PartyRegistryRetailPartyResolverFactory, {
            make:
              () =>
              ({ partyResourceId }) =>
                Effect.succeed({
                  outcome: 'CURRENT_PARTY_RESOLVED',
                  partyResourceId,
                  partyResourceRevision: 'synthetic-native-party-1',
                }),
          }),
          Layer.succeed(ProfileCounterpartyRoleEligibilityResolverFactory, {
            make: () => () =>
              Effect.succeed({
                managedLegalEntityId: fixture.legalEntityId,
                outcome: 'ELIGIBLE',
                partyResourceId: 'synthetic-native-party',
                roleResourceId: 'synthetic-customer-role',
                roleResourceRevision: '1',
              }),
          }),
          profileReactivationEligibilityEvaluatorFactoryLive,
          partyRegistryGuestResolverFactoryLive,
        ).pipe(Layer.provideMerge(ContextAccessLive), Layer.provide(profileReconfirmationPolicyUnavailableLive));
        const runtime = yield* Layer.build(
          ownerDependencies.pipe(Layer.provideMerge(fixture.layer), Layer.provideMerge(NodeCrypto.layer)),
        );
        const partyId = randomUUID();
        const payload = yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfilePayloadSchema)({
          effectiveAt: DateTime.formatIso(yield* DateTime.now),
          subject: {
            kind: 'RETAIL',
            partyRef: {
              moduleId: 'party.registry',
              resourceId: partyId,
              resourceType: 'party.registry.party',
              tenantId: fixture.tenantId,
            },
            sellingLegalEntityRef: {
              moduleId: 'core.identity',
              resourceId: fixture.legalEntityId,
              resourceType: 'core.identity.legal-entity',
              tenantId: fixture.tenantId,
            },
          },
          trigger: 'AUTHORIZED_ONBOARDING',
        });
        expect(payload.source).toBeUndefined();
        expect(payload.partySourceReference).toBeUndefined();
        const ensured = yield* runAction({
          payload,
          principal: { ...fixture.manager, legalEntityId: fixture.legalEntityId },
          registration: ensureRetailCustomerProfileAction,
          transport: {
            correlationId: randomUUID(),
            idempotencyKey: randomUUID(),
            targetModuleKey: 'commerce.customer-context',
          },
        }).pipe(Effect.provideContext(runtime));
        expect(ensured.outcome).toBe('PROFILE_CREATED');
        const secondary = fixture.secondaryLegalEntity;
        if (secondary === undefined) {
          return yield* Effect.die('The fixture must own a second real company');
        }
        const foreignPayload = yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfilePayloadSchema)({
          ...payload,
          subject: {
            ...payload.subject,
            partyRef: { ...payload.subject.partyRef, resourceId: randomUUID() },
            sellingLegalEntityRef: { ...payload.subject.sellingLegalEntityRef, resourceId: secondary.legalEntityId },
          },
        });
        const foreign = yield* runAction({
          payload: foreignPayload,
          principal: secondary.manager,
          registration: ensureRetailCustomerProfileAction,
          transport: {
            correlationId: randomUUID(),
            idempotencyKey: randomUUID(),
            targetModuleKey: 'commerce.customer-context',
          },
        }).pipe(Effect.provideContext(runtime));
        expect(foreign.outcome).toBe('PROFILE_CREATED');
        // Genuine non-bypass Core scoped transaction: production installs ONLY Tenant/company, never a principal GUC.
        const scan = (limit: number, after?: CustomerExportCursor) =>
          fixture
            .prepareOwner((transaction) => readCustomerExportCandidates(transaction, limit, after), 'required')
            .pipe(Effect.provideContext(runtime), Effect.mapError(customerExportPageUnavailable));
        const candidates = () => scan(32).pipe(Effect.map((window) => window.candidates));
        const eligible = () =>
          fixture
            .prepareOwner(
              (transaction) =>
                readCustomerExportEligibility(transaction, {
                  ...ensured.profileRef,
                  kind: 'RETAIL',
                }),
              'required',
            )
            .pipe(Effect.provideContext(runtime));
        const local = yield* candidates();
        expect(local).toHaveLength(1);
        expect(local[0]?.profileRef.resourceId).toBe(ensured.profileRef.resourceId);
        expect(local.some(({ profileRef }) => profileRef.resourceId === foreign.profileRef.resourceId)).toBe(false);
        expect(local[0]).not.toHaveProperty('sourceCorrelation');
        const sourceRoute = randomUUID();
        yield* admin`insert into commerce_customer_context.customer_profile_source_routes (tenant_id,legal_entity_id,route_id,route_revision,mapping_revision,issuer,namespace,record_type,principal_id,active) values (${fixture.tenantId}::uuid,${fixture.legalEntityId}::uuid,${sourceRoute},'1','1','synthetic-abra','customers','CUSTOMER',${fixture.manager.principalId}::uuid,true)`;
        const sourceAuthority = JSON.stringify({
          issuer: 'synthetic-abra',
          limit: 50,
          mappingRevision: '1',
          namespace: 'customers',
          offset: 0,
          recordType: 'CUSTOMER',
          route: { id: sourceRoute, revision: '1' },
        });
        const oldSourcePage = yield* admin.withTransaction(
          Effect.gen(function* sourceOnlyUnchanged() {
            yield* admin`select set_config('ontos.tenant_id', ${fixture.tenantId}, true), set_config('ontos.legal_entity_id', ${fixture.legalEntityId}, true)`;
            return yield* admin<{
              outcome: string;
              result: unknown;
            }>`select * from commerce_customer_context.read_customer_profile_source_page(${fixture.tenantId}::uuid, ${fixture.legalEntityId}::uuid, ${fixture.manager.principalId}::uuid, ${sourceAuthority}::jsonb)`;
          }),
        );
        expect(oldSourcePage[0]).toEqual({ outcome: 'AVAILABLE', result: { count: 0, items: [] } });
        // Stored guest-attribution profiles are not completed authenticated shop customers.
        yield* admin`update commerce_customer_context.retail_customer_profiles set attribution_kind='GUEST_ACCEPTANCE' where tenant_id=${fixture.tenantId}::uuid and retail_customer_profile_id=${ensured.profileRef.resourceId}::uuid`;
        const skipped = yield* scan(1);
        expect(skipped.candidates).toEqual([]);
        expect(skipped.next?.resourceId).toBe(ensured.profileRef.resourceId);
        expect((yield* scan(1, skipped.next)).next).toBeUndefined();
        const bindingId = randomUUID();
        yield* admin`insert into commerce_customer_context.retail_portal_profile_bindings (retail_portal_profile_binding_id,tenant_id,legal_entity_id,auth_binding_id,principal_id,retail_customer_profile_id,enrollment_evidence_ref,action_invocation_id,actor_principal_id) values (${bindingId}::uuid,${fixture.tenantId}::uuid,${fixture.legalEntityId}::uuid,${randomUUID()}::uuid,${randomUUID()}::uuid,${ensured.profileRef.resourceId}::uuid,'synthetic-completed-shop-enrollment',${randomUUID()}::uuid,${fixture.manager.principalId}::uuid)`;
        const scannedBeforeRevocation = yield* scan(2);
        expect(scannedBeforeRevocation.candidates).toHaveLength(1);
        expect(yield* eligible()).toBe(true);
        const projection = yield* Schema.decodeUnknownEffect(CustomerProfileExportAvailableSchema)({
          contacts: [],
          firstName: 'Previously selected',
          outcome: 'AVAILABLE',
          partyRef: payload.subject.partyRef,
          partyType: 'PERSON',
          profileExportValidUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
          revision: 1,
        });
        const raced = yield* pageEligibleCustomers(
          { limit: 1, offset: 0, q: 'Previously selected' },
          { legalEntityId: fixture.legalEntityId, tenantId: fixture.tenantId },
          scannedBeforeRevocation,
          {
            current: (requested) =>
              fixture
                .prepareOwner((tx) => readCurrentCustomerExportCandidates(tx, requested), 'required')
                .pipe(Effect.provideContext(runtime), Effect.mapError(customerExportPageUnavailable)),
            inspect: ({ profiles }) =>
              admin`update commerce_customer_context.retail_portal_profile_bindings set lifecycle='REVOKED',authorization_operation='revoke',authorization_state='REVOKED',revoked_at=now() where retail_portal_profile_binding_id=${bindingId}::uuid`.pipe(
                Effect.as({ profiles: profiles.map((request) => ({ request, result: projection })) }),
                Effect.mapError(customerExportPageUnavailable),
              ),
            scan: (after, limit) => scan(limit, after),
          },
        );
        expect(raced.customers).toEqual([]);
        expect(raced.hasMore).toBe(false);
        expect(yield* eligible()).toBe(false);
        expect(yield* candidates()).toEqual([]);
        yield* admin`update commerce_customer_context.retail_customer_profiles set attribution_kind='RECONCILED' where tenant_id=${fixture.tenantId}::uuid and retail_customer_profile_id=${ensured.profileRef.resourceId}::uuid`;
        expect(yield* candidates()).toHaveLength(1);
        return yield* Effect.void;
      }),
    180_000,
  );
});
