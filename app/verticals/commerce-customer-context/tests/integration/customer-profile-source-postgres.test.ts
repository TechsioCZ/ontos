import { randomUUID } from 'node:crypto';
import { SourceProcessingEligibilityRequestSchema } from '@app/privacy-contracts/source-processing-eligibility';
import {
  ContextAccessLive,
  ReadHandlerUnavailable,
  ReadPermissionDenied,
  ReadRuntime,
  runAction,
  makeActiveApplicationCompositionService,
} from '@app/core-runtime';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';
import { EnsureRetailCustomerProfilePayloadSchema } from '../../shared/actions/ensure-retail-customer-profile.ts';
import { CreateCounterpartyPurchasingProfilePayloadSchema } from '../../shared/actions/create-counterparty-purchasing-profile.ts';
import { CustomerProfileSourceResponseSchema } from '../../shared/apis/customer-profile-source.ts';
import type { CustomerProfileSourceRequest } from '../../shared/apis/customer-profile-source.ts';
import { CustomerProfileSourcePageTargetSchema } from '../../shared/apis/customer-profile-source-page.ts';
import type { CustomerProfileSourcePageRequest } from '../../shared/apis/customer-profile-source-page.ts';
import type { CustomerProfileSourcePartiesRequest } from '../../shared/apis/customer-profile-source-parties.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import type { CustomerProfilePartySourceReference } from '../../shared/domain/customer-profile-source.ts';
import { ensureRetailCustomerProfileAction } from '../../src/actions/ensure-retail-customer-profile.action.ts';
import { createCounterpartyPurchasingProfileAction } from '../../src/actions/create-counterparty-purchasing-profile.action.ts';
import { customerProfileSourcePageRead } from '../../src/api/customer-profile-source-page.read.ts';
import { customerProfileSourcePartiesRead } from '../../src/api/customer-profile-source-parties.read.ts';
import { customerProfileSourceRead } from '../../src/api/customer-profile-source.read.ts';
import {
  CommerceSourceProcessingEligibility,
  CommerceSourceProcessingRejected,
} from '../../src/integrations/source-processing-eligibility.ts';
import { CommerceSourceProfileOwnerProof } from '../../src/integrations/source-profile-owner-proof.ts';
import { PartyRegistryRetailPartyResolverFactory } from '../../src/integrations/party-registry-retail-party-resolver.ts';
import { ProfileCounterpartyRoleEligibilityResolverFactory } from '../../src/profile-counterparty-role-eligibility.ts';
import {
  profileReactivationEligibilityEvaluatorFactoryLive,
  profileReconfirmationPolicyUnavailableLive,
} from '../../src/integrations/profile-reactivation-eligibility.ts';
import { partyRegistryGuestResolverFactoryLive } from '../../src/integrations/party-registry-guest-resolver.ts';
import {
  commerceCustomerContextRelations,
  customerProfileSourceBindings,
  customerProfileSourceReceipts,
  customerProfileSourceRoutes,
  customerProfiles,
} from '../../src/database/schema.ts';
import { ProfilePersistenceDependencyFailure } from '../../src/persistence/profile-persistence.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';
import { makeEnrollmentApplicationCompositionSnapshot } from '../support/enrollment-application-composition.ts';

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const transport = () => ({
  correlationId: randomUUID(),
  idempotencyKey: randomUUID(),
  targetModuleKey: 'commerce.customer-context',
});

const recordIds = (items: readonly { readonly source: { readonly recordId: string } }[]) =>
  items.map((item) => item.source.recordId);
const partyReferenceKey = (reference: CustomerProfilePartySourceReference) =>
  JSON.stringify([
    reference.source.issuer,
    reference.source.namespace,
    reference.source.recordType,
    reference.source.routeRef,
    reference.recordId,
    reference.occurrenceId,
  ]);
const unavailablePartyOwner = () =>
  new ProfilePersistenceDependencyFailure({ reason: 'Fixture Party owner is unreachable' });

it.live(
  'atomically recovers source Profile effects and pages only current authorized source bindings',
  () =>
    Effect.scoped(
      Effect.gen(function* sourceProfileNative() {
        const snapshot = yield* makeEnrollmentApplicationCompositionSnapshot(ultramodernApiMarker.buildMarker, [
          'party-registry',
          'privacy',
        ]);
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: snapshot,
          mode: 'schema-only',
          purpose: 'implementation-1096-profile-source',
        });
        const adminContext = yield* Layer.build(
          PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
            Layer.provideMerge(Reactivity.layer),
          ),
        );
        const admin = yield* makeWithDefaults({ relations: commerceCustomerContextRelations }).pipe(
          Effect.provide(adminContext),
        );
        const coreEvidenceExecutor = yield* testCoreDatabase.pipe(Effect.provide(adminContext));
        const adminSql = Context.get(adminContext, PgClient.PgClient);
        const [migrationProof] = yield* adminSql<{
          proof_preserved: boolean;
        }>`select position('owner_evidence' in pg_get_functiondef('commerce_customer_context.ensure_source_customer_profile(uuid,uuid,uuid,uuid,timestamptz,jsonb)'::regprocedure))>0 proof_preserved`;
        expect(migrationProof).toEqual({ proof_preserved: true });
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            actionExecutor: 'manager-only',
            actionKeys: [
              ensureRetailCustomerProfileAction.descriptor.actionKey,
              createCounterpartyPurchasingProfileAction.descriptor.actionKey,
            ],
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
          (resource) => resource.close().pipe(Effect.orDie),
        );
        const partyId = randomUUID();
        const counterpartyId = randomUUID();
        const customerRoleId = randomUUID();
        const counterpartyEffectId = 'profile-effect-3';
        const admittedPartyReferences = new Map<string, string>();
        let privacyDenied = false;
        let profileTargetDenied = false;
        let partyUnavailable = false;
        let privacyChecks = 0;
        let currentAdmissionRevision = 1;
        const currentDecisionId = randomUUID();
        const sourceAdmissionInvocationId = randomUUID();
        const observedPrivacy: { operation: string; targetKind: string | null }[] = [];
        const observedPartyCitations: unknown[] = [];
        const observedPrivacyRequirements = new Set<string>();
        const observedPartyRequirements = new Set<string>();
        const now = DateTime.formatIso(yield* DateTime.now);
        // INTERNAL_CONTRACT: Party and Privacy prove their own receivers separately; this fixture
        // provides exact current decisions to exercise Commerce's actual transactional owner boundary.
        const ordinary = Layer.mergeAll(
          Layer.succeed(CommerceSourceProfileOwnerProof, {
            admissionSet: () => Effect.die('Ordinary profile reads must not use source-sync admission'),
            counterparty: (scope, requestedCounterparty, _source, reference, operationRequirementKey) =>
              Effect.sync(() => {
                observedPartyRequirements.add(operationRequirementKey);
                return scope.tenantId !== fixture.tenantId ||
                  requestedCounterparty !== counterpartyId ||
                  admittedPartyReferences.get(partyReferenceKey(reference)) !== partyId
                  ? { outcome: 'INELIGIBLE' as const }
                  : {
                      currentAdmission: {
                        counterpartyRef: {
                          moduleId: 'party.registry',
                          resourceId: counterpartyId,
                          resourceType: 'party.registry.counterparty',
                          tenantId: fixture.tenantId,
                        },
                        counterpartyRevision: 'b'.repeat(64),
                        currentCustomerRoleRef: {
                          moduleId: 'party.registry',
                          resourceId: customerRoleId,
                          resourceType: 'party.registry.counterparty-role-period',
                          tenantId: fixture.tenantId,
                        },
                        currentCustomerRoleRevision: 'c'.repeat(64),
                        legalEntityRef: {
                          moduleId: 'core.identity',
                          resourceId: fixture.legalEntityId,
                          resourceType: 'core.identity.legal-entity',
                          tenantId: fixture.tenantId,
                        },
                        outcome: 'CUSTOMER_CURRENT',
                        partyRef: {
                          moduleId: 'party.registry',
                          resourceId: partyId,
                          resourceType: 'party.registry.party',
                          tenantId: fixture.tenantId,
                        },
                        partyRevision: currentAdmissionRevision,
                        sourceReference: reference,
                      } as const,
                      managedLegalEntityId: fixture.legalEntityId,
                      outcome: 'ELIGIBLE' as const,
                      partyResourceId: partyId,
                      roleResourceId: customerRoleId,
                      roleResourceRevision: '2026-11-07T00:00:00.000Z',
                    };
              }).pipe(Effect.filterOrFail(() => !partyUnavailable, unavailablePartyOwner)),
            retail: (scope, ref, _source, reference, operationRequirementKey) =>
              Effect.sync(() => {
                observedPartyRequirements.add(operationRequirementKey);
                return scope.tenantId !== fixture.tenantId ||
                  admittedPartyReferences.get(partyReferenceKey(reference)) !== ref.resourceId
                  ? { outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE' as const }
                  : {
                      currentAdmission: {
                        outcome: 'SOURCE_PERSON_CURRENT',
                        partyRef: ref,
                        partyRevision: currentAdmissionRevision,
                        sourceActionInvocationId: sourceAdmissionInvocationId,
                        sourceDecisionRef: {
                          moduleId: 'party.registry',
                          resourceId: currentDecisionId,
                          resourceType: 'party.registry.party-match-decision',
                          tenantId: fixture.tenantId,
                        },
                        sourceReference: reference,
                      } as const,
                      outcome: 'CURRENT_PARTY_RESOLVED' as const,
                      partyResourceId: ref.resourceId,
                      partyResourceRevision: 'internal-party-revision-1',
                    };
              }).pipe(Effect.filterOrFail(() => !partyUnavailable, unavailablePartyOwner)),
          }),
          Layer.succeed(PartyRegistryRetailPartyResolverFactory, {
            make:
              () =>
              ({ partyResourceId, tenantId }) =>
                tenantId === fixture.tenantId && !partyUnavailable
                  ? Effect.succeed({
                      outcome: 'CURRENT_PARTY_RESOLVED' as const,
                      partyResourceId,
                      partyResourceRevision: 'internal-party-revision-1',
                    })
                  : Effect.succeed({ outcome: 'INVALID_OR_INSUFFICIENT_EVIDENCE' as const }),
          }),
          Layer.succeed(ProfileCounterpartyRoleEligibilityResolverFactory, {
            make: () => () =>
              Effect.succeed(
                partyUnavailable
                  ? { outcome: 'INDETERMINATE' as const }
                  : {
                      managedLegalEntityId: fixture.legalEntityId,
                      outcome: 'ELIGIBLE' as const,
                      partyResourceId: partyId,
                      roleResourceId: customerRoleId,
                      roleResourceRevision: '2026-11-07T00:00:00.000Z',
                    },
              ),
          }),
          Layer.succeed(CommerceSourceProcessingEligibility, {
            check: (scope, input, operationRequirementKey) => {
              Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema, { onExcessProperty: 'error' })({
                ...input,
                consumerModuleId: 'commerce.customer-context',
              });
              observedPrivacyRequirements.add(operationRequirementKey);
              privacyChecks += 1;
              observedPrivacy.push({ operation: input.operation, targetKind: input.target?.kind ?? null });
              if (input.operation === 'PROFILE_CREATE') {
                observedPartyCitations.push(input.partySourceReference);
              }
              return scope.tenantId !== fixture.tenantId ||
                privacyDenied ||
                (profileTargetDenied && input.target?.kind === 'RETAIL_CUSTOMER_PROFILE')
                ? Effect.fail(
                    new CommerceSourceProcessingRejected({
                      code: 'DENIED',
                      reason: 'Internal current protected-material decision',
                    }),
                  )
                : Effect.succeed({
                    authorityIncarnation: 'internal-current-protected-material',
                    authorityRevision: '1',
                    evaluatedAt: now,
                    evidence: {
                      authoritativeReferences: [],
                      currentnessConditions: [],
                      evaluatedScope: {
                        controllerRef: fixture.legalEntityId,
                        dataCategoryRefs: ['customer-profile'],
                        operation: input.operation,
                        processingScopeRef: {
                          scopeId: operationRequirementKey,
                          scopeType: 'privacy.processing-scope',
                        },
                        purposeRef: 'customer-profile-source',
                        purposeVersionId: '1',
                        recipientRefs: [],
                        subjectRef: {
                          moduleId: 'privacy.core',
                          resourceId: partyId,
                          resourceType: 'privacy.core.privacy-subject',
                          tenantId: fixture.tenantId,
                        },
                      },
                      outcome: 'ALLOWED',
                      policyRevisions: [],
                      reasonCodes: ['internal-current-protected-material'],
                      trustedDecisionTime: now,
                    },
                    outcome: 'ALLOWED',
                  } as const);
            },
            checkSet: () => Effect.die('Ordinary profile reads must not use source-sync processing'),
          }),
          profileReactivationEligibilityEvaluatorFactoryLive,
          partyRegistryGuestResolverFactoryLive,
        ).pipe(Layer.provideMerge(ContextAccessLive), Layer.provide(profileReconfirmationPolicyUnavailableLive));
        const context = yield* Layer.build(ordinary.pipe(Layer.provideMerge(fixture.layer)));
        const principal = { ...fixture.manager, legalEntityId: fixture.legalEntityId };
        const source = {
          effectId: 'profile-effect-1',
          issuer: 'internal-ebs',
          mappingRevision: 'mapping-1',
          namespace: 'customers',
          occurrenceId: 'customer-001-r1',
          order: 1,
          recordId: 'customer-001',
          recordType: 'customer',
          revision: 'r1',
          route: { id: 'source-profiles', revision: 'route-1' },
        };
        const authority = {
          issuer: source.issuer,
          mappingRevision: source.mappingRevision,
          namespace: source.namespace,
          recordType: source.recordType,
          route: source.route,
        };
        const partySourceReference = {
          occurrenceId: 'person-001-r1',
          recordId: 'person-001',
          source: {
            issuer: 'internal-party-source',
            namespace: 'identity',
            recordType: 'person',
            routeRef: 'party-source-route',
          },
        };
        admittedPartyReferences.set(partyReferenceKey(partySourceReference), partyId);
        const payload = yield* Schema.decodeUnknownEffect(EnsureRetailCustomerProfilePayloadSchema)({
          effectiveAt: now,
          partySourceReference,
          source,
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
        const readPage = (input: CustomerProfileSourcePageRequest) =>
          Context.get(context, ReadRuntime)
            .runRead({ input, principal, registration: customerProfileSourcePageRead, transport: transport() })
            .pipe(Effect.provideContext(context));
        const readParties = (input: CustomerProfileSourcePartiesRequest) =>
          Context.get(context, ReadRuntime)
            .runRead({ input, principal, registration: customerProfileSourcePartiesRead, transport: transport() })
            .pipe(Effect.provideContext(context));
        const ensure = (input = payload) =>
          runAction({
            payload: input,
            principal,
            registration: ensureRetailCustomerProfileAction,
            transport: transport(),
          }).pipe(Effect.provideContext(context));
        const read = (input: CustomerProfileSourceRequest) =>
          Context.get(context, ReadRuntime)
            .runRead({ input, principal, registration: customerProfileSourceRead, transport: transport() })
            .pipe(Effect.provideContext(context));
        expect(yield* Effect.flip(ensure())).toMatchObject({ code: 'SOURCE_AUTHORITY_DENIED' });
        expect(
          yield* admin.select().from(customerProfiles).where(eq(customerProfiles.tenantId, fixture.tenantId)),
        ).toHaveLength(0);
        yield* admin.insert(customerProfileSourceRoutes).values({
          active: true,
          issuer: source.issuer,
          legalEntityId: fixture.legalEntityId,
          mappingRevision: source.mappingRevision,
          namespace: source.namespace,
          principalId: fixture.manager.principalId,
          recordType: source.recordType,
          routeId: source.route.id,
          routeRevision: source.route.revision,
          tenantId: fixture.tenantId,
        });
        expect(
          Schema.is(CustomerProfileSourceResponseSchema.members[0])(
            yield* read({ ...authority, mode: 'CURRENT', recordId: source.recordId }),
          ),
        ).toBe(true);
        profileTargetDenied = true;
        const [first, retry] = yield* Effect.all([ensure(), ensure()], { concurrency: 2 });
        const minimal = yield* read({ ...authority, effectId: source.effectId, mode: 'MINIMAL_RECEIPT' });
        expect(minimal).toMatchObject({
          receipt: { intent: payload, result: { outcome: 'PROFILE_CREATED' } },
        });
        expect('current' in minimal).toBe(false);
        currentAdmissionRevision = 2;
        const freshMinimal = yield* read({ ...authority, effectId: source.effectId, mode: 'MINIMAL_RECEIPT' });
        expect(freshMinimal).toMatchObject({
          currentAdmission: {
            partyRevision: 2,
            sourceDecisionRef: { resourceId: currentDecisionId },
            sourceReference: partySourceReference,
          },
        });
        expect(freshMinimal).toMatchObject({ receipt: { result: { revision: 1 } } });
        profileTargetDenied = false;
        expect(first.profileRef).toEqual(retry.profileRef);
        expect(first.outcome).toBe('PROFILE_CREATED');
        expect(retry.outcome).toBe('PROFILE_CREATED');
        expect([first.sourceEffect?.replayed, retry.sourceEffect?.replayed].filter(Boolean)).toHaveLength(1);
        const original = first.sourceEffect?.replayed === false ? first : retry;
        const associationTarget = yield* Schema.decodeUnknownEffect(CustomerProfileSourcePageTargetSchema)({
          partyRef: payload.subject.partyRef,
          profileRef: { ...original.profileRef, kind: 'RETAIL' },
        });
        const associationRequest = { ...authority, limit: 1, offset: 0, targets: [associationTarget] };
        expect(yield* readPage(associationRequest)).toMatchObject({
          count: 1,
          items: [
            {
              partyRef: associationTarget.partyRef,
              profile: { profileRef: associationTarget.profileRef },
              source: {
                issuer: source.issuer,
                namespace: source.namespace,
                recordId: source.recordId,
                recordType: source.recordType,
              },
            },
          ],
        });
        expect(
          Schema.is(ReadHandlerUnavailable)(
            yield* Effect.flip(
              readPage({
                ...associationRequest,
                targets: [
                  { ...associationTarget, partyRef: { ...associationTarget.partyRef, resourceId: randomUUID() } },
                ],
              }),
            ),
          ),
        ).toBe(true);
        expect(
          Schema.is(ReadPermissionDenied)(
            yield* Effect.flip(readPage({ ...associationRequest, issuer: 'another-source' })),
          ),
        ).toBe(true);
        expect(
          yield* readPage({
            ...associationRequest,
            targets: [
              {
                partyRef: { ...associationTarget.partyRef, resourceId: randomUUID() },
                profileRef: { ...associationTarget.profileRef, resourceId: randomUUID() },
              },
            ],
          }),
        ).toEqual({ count: 0, items: [] });
        expect(observedPrivacy).toContainEqual({ operation: 'PROFILE_CREATE', targetKind: 'PARTY' });
        expect(observedPartyCitations).toContainEqual(partySourceReference);

        const receipt = yield* read({ ...authority, effectId: source.effectId, mode: 'RECEIPT' });
        expect(receipt).toMatchObject({
          current: {
            partyRef: payload.subject.partyRef,
            profile: { profileRef: { ...original.profileRef, kind: 'RETAIL' } },
          },
          receipt: { intent: payload, result: original },
        });
        const revisedPartyReference = { ...partySourceReference, occurrenceId: 'another-original-party-admission' };
        admittedPartyReferences.set(partyReferenceKey(revisedPartyReference), partyId);
        yield* ensure({
          ...payload,
          partySourceReference: revisedPartyReference,
          source: {
            ...source,
            effectId: 'profile-effect-4',
            occurrenceId: 'customer-001-r2',
            order: 2,
            revision: 'r2',
          },
        });
        expect(yield* read({ ...authority, mode: 'CURRENT', recordId: source.recordId })).toMatchObject({
          item: { icoAuthority: 'PERSONAL', partySourceReference, source: { order: 2, revision: 'r2' } },
        });
        expect(
          yield* Effect.flip(
            ensure({ ...payload, source: { ...source, effectId: 'late-r1', occurrenceId: 'late-r1' } }),
          ),
        ).toMatchObject({ code: 'SOURCE_STALE' });
        expect((yield* ensure()).sourceEffect?.replayed).toBe(true);
        expect(yield* Effect.flip(ensure({ ...payload, trigger: 'ENSURE_BEFORE_ORDER_ACCEPTANCE' }))).toMatchObject({
          code: 'SOURCE_CONFLICT',
        });
        const second = yield* ensure({
          ...payload,
          source: {
            ...source,
            effectId: 'profile-effect-2',
            occurrenceId: 'customer-002-r1',
            recordId: 'customer-002',
          },
        });
        expect(second.outcome).toBe('PROFILE_ALREADY_EXISTS_ACTIVE');
        expect(second.profileRef).toEqual(original.profileRef);
        expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(readPage(associationRequest)))).toBe(true);
        const page = yield* read({ ...authority, cursor: null, limit: 1, mode: 'LIST' });
        expect(page).toMatchObject({
          items: [{ icoAuthority: 'PERSONAL', source: { recordId: 'customer-001' } }],
          nextCursor: 'customer-001',
        });
        expect(yield* read({ ...authority, cursor: 'customer-001', limit: 1, mode: 'LIST' })).toMatchObject({
          items: [{ icoAuthority: 'PERSONAL', source: { recordId: 'customer-002' } }],
          nextCursor: null,
        });
        const beforeRollbackProfiles = yield* admin
          .select()
          .from(customerProfiles)
          .where(eq(customerProfiles.tenantId, fixture.tenantId));
        profileTargetDenied = true;
        expect(
          yield* Effect.flip(
            ensure({
              ...payload,
              source: { ...source, effectId: 'rollback-effect', recordId: 'rollback-customer' },
            }),
          ),
        ).toMatchObject({ code: 'PRIVACY_DENIED' });
        profileTargetDenied = false;
        expect(
          yield* admin.select().from(customerProfiles).where(eq(customerProfiles.tenantId, fixture.tenantId)),
        ).toEqual(beforeRollbackProfiles);
        expect(
          Schema.is(CustomerProfileSourceResponseSchema.members[0])(
            yield* read({ ...authority, mode: 'CURRENT', recordId: 'rollback-customer' }),
          ),
        ).toBe(true);
        const cp = yield* Schema.decodeUnknownEffect(CreateCounterpartyPurchasingProfilePayloadSchema)({
          effectiveAt: now,
          partySourceReference,
          source: {
            ...source,
            effectId: counterpartyEffectId,
            occurrenceId: 'customer-003-r1',
            recordId: 'customer-003',
          },
          subject: {
            counterpartyRef: {
              moduleId: 'party.registry',
              resourceId: counterpartyId,
              resourceType: 'party.registry.counterparty',
              tenantId: fixture.tenantId,
            },
            kind: 'COUNTERPARTY',
          },
          trigger: 'AUTHORIZED_ONBOARDING',
        });
        const counterparty = () =>
          runAction({
            payload: cp,
            principal,
            registration: createCounterpartyPurchasingProfileAction,
            transport: transport(),
          }).pipe(Effect.provideContext(context));
        const createdCounterparty = yield* counterparty();
        expect(createdCounterparty.outcome).toBe('PROFILE_CREATED');
        const counterpartyReceipt = yield* read({ ...authority, effectId: counterpartyEffectId, mode: 'RECEIPT' });
        expect(counterpartyReceipt).toMatchObject({
          currentAdmission: {
            counterpartyRef: cp.subject.counterpartyRef,
            outcome: 'CUSTOMER_CURRENT',
            partyRevision: 2,
            sourceReference: partySourceReference,
          },
        });
        expect((yield* counterparty()).sourceEffect?.replayed).toBe(true);
        expect(yield* read({ ...authority, mode: 'CURRENT', recordId: 'customer-003' })).toMatchObject({
          item: {
            icoAuthority: 'PERSONAL',
            partyRef: payload.subject.partyRef,
            profile: { profileRef: { ...createdCounterparty.profileRef, kind: 'COUNTERPARTY' } },
          },
        });
        const sourceKeys = ['customer-001', 'customer-002', 'customer-003'];
        // Further records are answered in one statement and in their order, each as a read of it alone is.
        const [firstCustomer, thirdCustomer] = yield* Effect.all([
          read({ ...authority, mode: 'CURRENT', recordId: 'customer-001' }),
          read({ ...authority, mode: 'CURRENT', recordId: 'customer-003' }),
        ]);
        expect(
          yield* read({
            ...authority,
            furtherRecordIds: ['never-bound', 'customer-003'],
            mode: 'CURRENT',
            recordId: 'customer-001',
          }),
        ).toEqual({ ...firstCustomer, furtherResults: [{ _tag: 'ABSENT' }, thirdCustomer] });
        const firstPage = yield* readPage({ ...authority, limit: 2, offset: 0 });
        expect(firstPage.count).toBe(3);
        expect(recordIds(firstPage.items)).toEqual(sourceKeys.slice(0, 2));
        const lastPage = yield* readPage({ ...authority, limit: 2, offset: 2 });
        expect(lastPage.count).toBe(3);
        expect(recordIds(lastPage.items)).toEqual(['customer-003']);
        expect(lastPage.items[0]?.profile.profileRef.kind).toBe('COUNTERPARTY');
        const wholePage = yield* readPage({ ...authority, limit: 100, offset: 0 });
        const wholeList = yield* read({ ...authority, cursor: null, limit: 100, mode: 'LIST' });
        expect(wholeList).toMatchObject({ items: wholePage.items, nextCursor: null });
        expect(recordIds(wholePage.items)).toEqual(sourceKeys);
        expect(yield* readPage({ ...authority, limit: 1, offset: 1 })).toMatchObject({
          count: 3,
          items: [{ source: { recordId: 'customer-002' } }],
        });
        // The candidate list carries identifiers only, in the same order, and its total is the whole route.
        const candidates = yield* readParties({ ...authority, limit: 2 });
        expect(candidates.count).toBe(3);
        expect(candidates.items.map(({ recordId }) => recordId)).toEqual(sourceKeys.slice(0, 2));
        expect(candidates.items[0]).toEqual({
          partyRef: payload.subject.partyRef,
          partySourceReference,
          recordId: 'customer-001',
        });
        // A search filters before count, offset and limit: by key (ignoring case, literally) or by matched Party.
        const searched = (terms: readonly { readonly partyIds: readonly string[]; readonly term: string }[]) =>
          readPage({ ...authority, limit: 100, offset: 0, search: { terms } });
        const searchedKeys = (result: { readonly items: Parameters<typeof recordIds>[0] }) => recordIds(result.items);
        const byKey = yield* searched([{ partyIds: [], term: 'CUSTOMER-002' }]);
        expect([byKey.count, searchedKeys(byKey)]).toEqual([1, ['customer-002']]);
        const byAll = yield* searched([{ partyIds: [], term: 'customer-00' }]);
        expect([byAll.count, searchedKeys(byAll)]).toEqual([3, sourceKeys]);
        for (const literal of ['_', '%', '\\', 'customer-0_2', 'customer-%']) {
          expect((yield* searched([{ partyIds: [], term: literal }])).count, literal).toBe(0);
        }
        // Retail customers 001 and 002 share one Party; matching the Party matches both, whatever the key says.
        const byParty = yield* searched([{ partyIds: [payload.subject.partyRef.resourceId], term: 'ada' }]);
        expect(searchedKeys(byParty)).toEqual(['customer-001', 'customer-002', 'customer-003']);
        const mixed = yield* searched([
          { partyIds: [], term: 'customer-003' },
          { partyIds: [payload.subject.partyRef.resourceId], term: 'ada' },
        ]);
        expect([mixed.count, searchedKeys(mixed)]).toEqual([1, ['customer-003']]);
        const pagedSearch = yield* readPage({
          ...authority,
          limit: 1,
          offset: 1,
          search: { terms: [{ partyIds: [], term: 'customer' }] },
        });
        expect([pagedSearch.count, searchedKeys(pagedSearch)]).toEqual([3, ['customer-002']]);
        expect(
          yield* readPage({
            ...authority,
            limit: 5,
            offset: 3,
            search: { terms: [{ partyIds: [], term: 'customer' }] },
          }),
        ).toEqual({ count: 3, items: [] });
        expect(yield* readPage({ ...authority, limit: 50, offset: 3 })).toEqual({ count: 3, items: [] });
        expect(yield* readPage({ ...authority, limit: 50, offset: 100 })).toEqual({ count: 3, items: [] });
        expect(
          yield* Effect.flip(
            readPage({ ...authority, limit: 1, offset: 0, route: { id: 'other', revision: 'route-1' } }),
          ),
        ).toMatchObject({ code: 'read_permission_denied' });
        const callsBefore = privacyChecks;
        privacyDenied = true;
        expect(
          yield* Effect.flip(read({ ...authority, effectId: source.effectId, mode: 'MINIMAL_RECEIPT' })),
        ).toMatchObject({
          code: 'read_handler_unavailable',
        });
        expect(yield* Effect.flip(read({ ...authority, effectId: source.effectId, mode: 'RECEIPT' }))).toMatchObject({
          code: 'read_handler_unavailable',
        });
        // Privacy's own refusal of an exact current source Profile is the owner's distinct REFUSED result, never a
        // problem of the endpoint: for a retail Profile, and for a Counterparty read as its person, where the same
        // refusal must not come back as unavailable evidence.
        const isRefused = Schema.is(Schema.TaggedStruct('REFUSED', {}));
        expect(isRefused(yield* read({ ...authority, mode: 'CURRENT', recordId: source.recordId }))).toBe(true);
        expect(isRefused(yield* read({ ...authority, mode: 'CURRENT', recordId: 'customer-003' }))).toBe(true);
        // A page has no answer per item, so the refusal of one of its items leaves the page unavailable.
        expect(yield* Effect.flip(read({ ...authority, cursor: null, limit: 10, mode: 'LIST' }))).toMatchObject({
          code: 'read_handler_unavailable',
        });
        expect(yield* Effect.flip(ensure())).toMatchObject({ code: 'PRIVACY_DENIED' });
        expect(privacyChecks).toBeGreaterThan(callsBefore);
        expect(observedPrivacyRequirements).toEqual(
          new Set([
            'commerce.customer-context.requirement.create-counterparty-profile-source-privacy',
            'commerce.customer-context.requirement.customer-profile-source-privacy',
            'commerce.customer-context.requirement.customer-profile-source-page-privacy',
            'commerce.customer-context.requirement.ensure-retail-profile-source-privacy',
          ]),
        );
        expect(observedPartyRequirements).toEqual(
          new Set([
            'commerce.customer-context.requirement.create-counterparty-profile-source-role',
            'commerce.customer-context.requirement.create-counterparty-profile-source-person',
            'commerce.customer-context.requirement.customer-profile-source-counterparty',
            'commerce.customer-context.requirement.customer-profile-source-counterparty-person',
            'commerce.customer-context.requirement.customer-profile-source-page-counterparty',
            'commerce.customer-context.requirement.customer-profile-source-page-counterparty-person',
            'commerce.customer-context.requirement.customer-profile-source-page-party',
            'commerce.customer-context.requirement.customer-profile-source-party',
            'commerce.customer-context.requirement.ensure-retail-profile-source-person',
          ]),
        );
        expect(yield* Effect.flip(readPage({ ...authority, limit: 10, offset: 0 }))).toMatchObject({
          code: 'read_handler_unavailable',
        });
        privacyDenied = false;
        // A definitive negative Party decision omits its rows; an unavailable Party owner must fail the page.
        const originalPartyKey = partyReferenceKey(partySourceReference);
        admittedPartyReferences.delete(originalPartyKey);
        expect(yield* readPage({ ...authority, limit: 10, offset: 0 })).toEqual({ count: 3, items: [] });
        admittedPartyReferences.set(originalPartyKey, partyId);
        partyUnavailable = true;
        expect(yield* Effect.flip(read({ ...authority, cursor: null, limit: 10, mode: 'LIST' }))).toMatchObject({
          code: 'read_handler_unavailable',
        });
        expect(yield* Effect.flip(readPage({ ...authority, limit: 10, offset: 0 }))).toMatchObject({
          code: 'read_handler_unavailable',
        });
        partyUnavailable = false;
        yield* admin
          .update(customerProfileSourceRoutes)
          .set({ active: false })
          .where(eq(customerProfileSourceRoutes.tenantId, fixture.tenantId));
        expect(yield* Effect.flip(read({ ...authority, effectId: source.effectId, mode: 'RECEIPT' }))).toMatchObject({
          code: 'read_permission_denied',
        });
        expect(yield* Effect.flip(readPage({ ...authority, limit: 10, offset: 0 }))).toMatchObject({
          code: 'read_permission_denied',
        });
        const [bindings, receipts] = yield* Effect.all([
          admin
            .select()
            .from(customerProfileSourceBindings)
            .where(eq(customerProfileSourceBindings.tenantId, fixture.tenantId)),
          admin
            .select()
            .from(customerProfileSourceReceipts)
            .where(eq(customerProfileSourceReceipts.tenantId, fixture.tenantId)),
        ]);
        expect(bindings).toHaveLength(3);
        expect(receipts).toHaveLength(4);
        expect(receipts.every((entry) => entry.ownerEvidence !== null)).toBe(true);
        const durableEvidence = yield* fixture.evidence(coreEvidenceExecutor);
        expect(
          durableEvidence.events.filter(
            (event) => event.eventType === 'commerce.customer-context.retail-customer-profile-created.v1',
          ),
        ).toHaveLength(1);
        const [evidence] = yield* adminSql<{
          helper: boolean;
          raw: boolean;
        }>`select has_table_privilege('ontos_runtime','commerce_customer_context.customer_profile_source_receipts','SELECT') raw,has_function_privilege('ontos_runtime','commerce_customer_context.customer_profile_source_item(uuid,uuid,jsonb)','EXECUTE') helper`;
        expect(evidence).toEqual({ helper: false, raw: false });

        // The owner proof of a profile for Privacy. customer-001 and customer-002 are two source records of one person:
        // two bindings of one retail profile that agree on its Party. One more valid binding must not break the proof.
        const personRecord = (recordId: string) => JSON.stringify({ recordId, source: partySourceReference.source });
        const profileSubject = (person: string | null) =>
          adminSql.withTransaction(
            Effect.gen(function* readProfileSubject() {
              yield* adminSql`select set_config('ontos.tenant_id', ${fixture.tenantId}, true), set_config('ontos.legal_entity_id', ${fixture.legalEntityId}, true)`;
              const rows = yield* adminSql<{
                proof: {
                  partyRef: { resourceId: string };
                  profileRef: { resourceId: string };
                  sourceReference: { recordId: string };
                };
              }>`select proof from commerce_customer_context.read_source_profile_subject(${fixture.tenantId}::uuid, ${fixture.legalEntityId}::uuid, ${original.profileRef.resourceId}::uuid, 'RETAIL', ${person}::jsonb)`;
              return rows.map(({ proof }) => ({
                partyId: proof.partyRef.resourceId,
                personRecordId: proof.sourceReference.recordId,
                profileId: proof.profileRef.resourceId,
              }));
            }),
          );
        const provenAs = (personRecordId: string) => [
          { partyId, personRecordId, profileId: original.profileRef.resourceId },
        ];
        // Both bindings cite the same Party admission here; the proof of that person holds with or without its record.
        expect(yield* profileSubject(personRecord('person-001'))).toEqual(provenAs('person-001'));
        expect(yield* profileSubject(null)).toEqual(provenAs('person-001'));
        // The second record was admitted by the Party owner under its own person record: each locator proves itself and
        // a request that names none gets the canonical owner binding, the one recorded first.
        yield* adminSql`update commerce_customer_context.customer_profile_source_bindings
          set source_intent = jsonb_set(source_intent, '{partySourceReference,recordId}', '"person-002"'::jsonb)
          where tenant_id = ${fixture.tenantId} and record_id = 'customer-002'`;
        expect(yield* profileSubject(personRecord('person-001'))).toEqual(provenAs('person-001'));
        expect(yield* profileSubject(personRecord('person-002'))).toEqual(provenAs('person-002'));
        expect(yield* profileSubject(null)).toEqual(provenAs('person-001'));
        expect(yield* profileSubject(personRecord('person-unknown'))).toEqual([]);
        // Put one exact locator and then a conflict beyond both the former 64-binding cap and its 65th-row sentinel.
        yield* adminSql`insert into commerce_customer_context.customer_profile_source_bindings (
          tenant_id, legal_entity_id, customer_profile_id, profile_kind, party_resource_id, party_resource_revision,
          issuer, namespace, record_type, record_id, source_order, source_revision, source_occurrence_id, source_intent, recorded_at
        )
        select tenant_id, legal_entity_id, customer_profile_id, profile_kind, party_resource_id, party_resource_revision,
          issuer, namespace, record_type, 'extra-customer-' || n, source_order, source_revision, 'extra-occurrence-' || n,
          source_intent || jsonb_build_object(
            'source', (source_intent->'source') || jsonb_build_object(
              'recordId', 'extra-customer-' || n, 'occurrenceId', 'extra-occurrence-' || n, 'effectId', 'extra-effect-' || n),
            'partySourceReference', (source_intent->'partySourceReference') || jsonb_build_object(
              'recordId', 'extra-person-' || n, 'occurrenceId', 'extra-person-occurrence-' || n)),
          recorded_at + n * interval '1 second'
        from commerce_customer_context.customer_profile_source_bindings cross join generate_series(3, 66) n
        where tenant_id = ${fixture.tenantId} and record_id = 'customer-002'`;
        expect(yield* profileSubject(null)).toEqual(provenAs('person-001'));
        expect(yield* profileSubject(personRecord('extra-person-66'))).toEqual(provenAs('extra-person-66'));

        // A late conflict invalidates even the earliest matching binding.
        yield* adminSql`update commerce_customer_context.customer_profile_source_bindings
          set party_resource_id = ${randomUUID()}
          where tenant_id = ${fixture.tenantId} and record_id = 'extra-customer-66'`;
        expect(yield* profileSubject(personRecord('person-001'))).toEqual([]);
        expect(yield* profileSubject(personRecord('extra-person-66'))).toEqual([]);
        expect(yield* profileSubject(null)).toEqual([]);
      }),
    ).pipe(Effect.provide(platform)),
  { timeout: 180_000 },
);
