import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import {
  RegisteredGatewayRouteScopeSchema,
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  NativeOrganizationBusinessExportEvidenceSchema,
  PersonalProfileExportCoverageSchema,
  ProfileExportContentScopes,
  SourceProcessingEligibilityRequestSchema,
  SourceProcessingEligibilityResponseSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import { ConfigProvider, Effect, Logger, Option, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  evaluateSourceProcessingEligibility,
  nativeCustomerExportPrincipal,
  runSourceProcessingEligibility,
  sourceSubjectMatchesRequest,
} from '../../src/api/source-processing-eligibility.read.ts';
import type { SourceProcessingEligibilityServices } from '../../src/api/source-processing-eligibility.read.ts';
import { PrivacyOperationPersistenceError } from '../../src/persistence/privacy-operation-repository.ts';
import { ProcessingPurposePersistenceUnavailable } from '../../src/persistence/processing-purpose-repository.ts';
import type { ResolvePrivacyEligibilityInputsInput } from '../../shared/domain/privacy-processing-eligibility.ts';
import { resolvePrivacyApplicability } from '../../shared/domain/privacy-applicability.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import { AntiResurrectionProtectionSchema } from '../../shared/domain/anti-resurrection.ts';
import {
  makeProfileExportActivity,
  makeProfileExportFixture,
  profileExportBasisAssignmentId,
} from '../support/customer-profile-export-coverage.fixture.ts';
import { resolveCustomerProfileExportFields } from '../../src/services/customer-profile-export-coverage.service.ts';
import { evaluateNativeOrganizationProfileExport } from '../../src/services/organization-business-applicability.service.ts';
import type { OrganizationBusinessApplicabilityServices } from '../../src/services/organization-business-applicability.service.ts';
import { makeOrganizationBusinessApplicabilityFixture } from '../support/organization-business-applicability.fixture.ts';
import { NativeOrganizationProfileExportIntentSchema } from '../../shared/apis/organization-business-applicability.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000002';
const integrationId = '10000000-0000-4000-8000-000000000003';
const receiverId = '10000000-0000-4000-8000-000000000004';
const fixture = makeProfileExportFixture({
  authMethod: 'api_key',
  dataCategoryRefs: ['opaque-native-name-category'],
  legalEntityId,
  operation: 'PROFILE_EXPORT',
  principalId: integrationId,
  tenantId,
});
const request = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
  consumerModuleId: 'party.registry',
  operation: 'PROFILE_EXPORT',
  source: null,
  target: { kind: 'PARTY', resourceId: 'synthetic-local-party' },
});
const nativeScope = (actorAppId = 'party-registry', payload?: Schema.Json) => {
  const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:integration.symmy.route-read:run:10000000-0000-4000-8000-000000000005',
    authMethod: 'system',
    principalId: receiverId,
    tenantId,
  });
  const receiver = {
    bindingIncarnation: '10000000-0000-4000-8000-000000000007',
    enrollmentLegalEntityId: legalEntityId,
    originalPrincipalId: integrationId,
    originalWorkloadBindingIncarnation: '10000000-0000-4000-8000-000000000008',
    originalWorkloadKey: 'integration.symmy-customer-export',
    workloadKey: 'privacy.core.source-processing-check',
  };
  const route = Schema.decodeUnknownSync(RegisteredGatewayRouteScopeSchema)({
    legalEntityId,
    nativeReadReceiver:
      payload === undefined ? receiver : { ...receiver, requestHash: computeCanonicalValueHash(payload) },
    operations: [{ entrypointKey: 'privacy.core.api.source-processing-eligibility', schemaVersion: '1' }],
    principalId: receiverId,
    routeId: '10000000-0000-4000-8000-000000000006',
    routeKey: 'adminCustomerExport',
    routeRevision: '1',
    sourceRouteId: '10000000-0000-4000-8000-000000000006',
    sourceRouteRevision: '1',
    tenantId,
  });
  const trusted = trustVerifiedGatewayPrincipalContext(
    principal,
    'a'.repeat(64),
    undefined,
    { appId: actorAppId, buildMarker: 'synthetic-party-export', principalId: '10000000-0000-4000-8000-000000000009' },
    undefined,
    route,
  );
  return preserveSystemPrincipalContextTrust(trusted, {
    ...trusted,
    correlationId: 'synthetic-native-customer-export',
    legalEntityId: route.legalEntityId,
  });
};
const subject = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
  createdAt: fixture.from,
  subject: {
    kind: 'DATA_SUBJECT',
    partyRef: {
      moduleId: 'party.registry',
      resourceId: 'synthetic-local-party',
      resourceType: 'party.registry.party',
      tenantId,
    },
  },
  subjectRef: fixture.context.intendedScope.subjectRef,
  updatedAt: fixture.from,
});
const context = { ...fixture.context, request, resourceRefs: ['synthetic-local-party'] };
const currentness = { authoritative: true, observedAt: fixture.from, revision: '1', sourceRef: 'fixture:owner-ledger' };
const inputs: ResolvePrivacyEligibilityInputsInput = {
  applicability: fixture.decision,
  applicabilityCurrentness: currentness,
  applicabilityScope: fixture.context.applicabilityAuthority.scope,
  asOf: fixture.evaluatedAt,
  consent: null,
  consentCurrentness: null,
  intendedScope: context.intendedScope,
  legalBasis: {
    basisRef: 'legal-basis:contract',
    basisVersion: 'synthetic-test:explicit:1',
    currentness: { ...currentness, sourceRef: profileExportBasisAssignmentId },
    scope: context.intendedScope,
  },
  legalEntityId,
  objection: { currentness, objectionRef: 'fixture:objection:absent', scope: context.intendedScope, status: 'ABSENT' },
  restriction: {
    currentness,
    restrictionRef: 'fixture:restriction:absent',
    scope: context.intendedScope,
    status: 'ABSENT',
  },
  tenantId,
};
const activity = makeProfileExportActivity(fixture, [
  { categoryId: 'opaque-native-name-category', field: 'PERSON_NAME' },
]);
const services = (resolved = inputs): SourceProcessingEligibilityServices => ({
  contexts: [context],
  profileExportFields: (current, evidence, asOf, approval) =>
    resolveCustomerProfileExportFields([activity], current, evidence, asOf, approval, [fixture.controller]),
  protections: () => Effect.succeed({ items: [], sourceSubjectRefs: [] }),
  purposes: { get: () => Effect.succeed(Option.some(fixture.purpose)) },
  repository: {
    listApplicabilityDecisions: () => Effect.succeed([fixture.decision]),
    listApplicabilityPolicies: () => Effect.succeed([fixture.policy]),
    resolveEligibilityInputs: () =>
      Effect.succeed({
        authoritativeReferences: [
          {
            kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT',
            reference: profileExportBasisAssignmentId,
            revision: 'synthetic-test:explicit:1',
          },
        ],
        input: resolved,
        policyRevisions: [],
      }),
  },
  subjectExists: (_id, actual) => Effect.succeed(sourceSubjectMatchesRequest(subject, actual)),
});

const traceDecision = (current: SourceProcessingEligibilityServices, enabled: boolean) =>
  Effect.gen(function* observeClosedTrace() {
    const logged: unknown[] = [];
    const logger = Logger.make(({ message }) => logged.push(message));
    const decision = yield* evaluateSourceProcessingEligibility(
      request,
      nativeScope(),
      current,
      fixture.evaluatedAt,
    ).pipe(
      Effect.match({
        onFailure: (failure) => failure,
        onSuccess: (value) => value,
      }),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown(enabled ? { ONTOS_C14_TRACE_PROBLEMS: 'true' } : {}),
      ),
      Effect.provideService(Logger.CurrentLoggers, new Set([logger])),
    );
    return { decision, logged };
  });

it.layer(NodeCrypto.layer)('finite native company customer export Privacy', (suite) => {
  suite.effect('traces only closed context-selection causes without changing unavailable answers', () =>
    Effect.gen(function* closedSelectionTrace() {
      const cases: readonly {
        readonly current: SourceProcessingEligibilityServices;
        readonly stages: readonly string[];
      }[] = [
        { current: { ...services(), contexts: [] }, stages: ['configured-contexts-empty', 'not-evaluated:NO_CONTEXT'] },
        {
          current: { ...services(), contexts: [{ ...context, tenantId: 'private-test-tenant' }] },
          stages: ['tenant-contexts-missing', 'not-evaluated:NO_CONTEXT'],
        },
        {
          current: { ...services(), contexts: [{ ...context, legalEntityId: 'private-test-company' }] },
          stages: ['company-contexts-missing', 'not-evaluated:NO_CONTEXT'],
        },
        {
          current: { ...services(), contexts: [{ ...context, principalId: receiverId }] },
          stages: ['caller-contexts-missing', 'not-evaluated:NO_CONTEXT'],
        },
        {
          current: { ...services(), contexts: [{ ...context, request: { ...request, operation: 'CREATE' } }] },
          stages: ['request-contexts-missing', 'not-evaluated:NO_CONTEXT'],
        },
        { current: { ...services(), contexts: [context, context] }, stages: ['not-evaluated:MULTIPLE_CONTEXTS'] },
        {
          current: { ...services(), contexts: [{ ...context, validUntil: fixture.from }] },
          stages: ['not-evaluated:CONTEXT_NOT_CURRENT'],
        },
        {
          current: { ...services(), purposes: { get: () => Effect.succeed(Option.none()) } },
          stages: ['not-evaluated:PURPOSE_NOT_CURRENT'],
        },
        {
          current: {
            ...services(),
            repository: { ...services().repository, listApplicabilityDecisions: () => Effect.succeed([]) },
          },
          stages: ['applicability-selection-not-current', 'not-evaluated:APPLICABILITY_NOT_CURRENT'],
        },
        {
          current: {
            ...services(),
            repository: { ...services().repository, listApplicabilityPolicies: () => Effect.succeed([]) },
          },
          stages: ['applicability-reevaluation-not-current', 'not-evaluated:APPLICABILITY_NOT_CURRENT'],
        },
        {
          current: { ...services(), subjectExists: () => Effect.succeed(false) },
          stages: ['not-evaluated:SUBJECT_NOT_FOUND'],
        },
      ];
      for (const { current, stages } of cases) {
        const on = yield* traceDecision(current, true);
        const off = yield* traceDecision(current, false);
        expect(on.decision).toEqual(off.decision);
        expect(Schema.is(ReadHandlerUnavailable)(on.decision)).toBe(true);
        expect(off.logged).toEqual([]);
        expect(on.logged).toEqual(stages.map((stage) => [{ boundary: 'privacy-source-processing', stage }]));
      }
    }),
  );
  suite.effect('traces closed failing boundaries, never their private errors, and preserves every outcome', () =>
    Effect.gen(function* closedBoundaryTrace() {
      const failure = new ReadHandlerUnavailable({ code: 'read_handler_unavailable', reason: 'private-test-error' });
      const repositoryFailure = new PrivacyOperationPersistenceError({
        code: 'privacy_operation_persistence_unavailable',
        reason: 'private-test-repository-error',
      });
      const purposeFailure = new ProcessingPurposePersistenceUnavailable({
        code: 'privacy_processing_purpose_persistence_unavailable',
        reason: 'private-test-purpose-error',
      });
      const { profileExportFields: _profileExportFields, ...withoutCoverage } = services();
      const cases: readonly {
        readonly current: SourceProcessingEligibilityServices;
        readonly stage: string;
      }[] = [
        {
          current: { ...services(), nativeOrganizationExport: () => Effect.fail(failure) },
          stage: 'native-organization-unavailable',
        },
        {
          current: {
            ...services(),
            repository: { ...services().repository, listApplicabilityDecisions: () => Effect.fail(repositoryFailure) },
          },
          stage: 'applicability-history-unavailable',
        },
        {
          current: {
            ...services(),
            repository: { ...services().repository, listApplicabilityPolicies: () => Effect.fail(repositoryFailure) },
          },
          stage: 'applicability-policies-unavailable',
        },
        {
          current: { ...services(), purposes: { get: () => Effect.fail(purposeFailure) } },
          stage: 'purpose-read-unavailable',
        },
        { current: { ...services(), protections: () => Effect.fail(failure) }, stage: 'protections-read-unavailable' },
        { current: { ...services(), subjectExists: () => Effect.fail(failure) }, stage: 'subject-read-unavailable' },
        {
          current: {
            ...services(),
            repository: { ...services().repository, resolveEligibilityInputs: () => Effect.fail(repositoryFailure) },
          },
          stage: 'eligibility-inputs-unavailable',
        },
        { current: services({ ...inputs, legalBasis: null }), stage: 'eligibility-indeterminate' },
        { current: withoutCoverage, stage: 'profile-coverage-missing' },
        {
          current: { ...services(), profileExportFields: () => Effect.fail(failure) },
          stage: 'profile-coverage-unavailable',
        },
        {
          current: {
            ...services(),
            profileExportFields: () =>
              Effect.succeed(
                Schema.decodeUnknownSync(PersonalProfileExportCoverageSchema)({
                  profileExportFields: ['PERSON_NAME'],
                  profileExportValidUntil: fixture.from,
                }),
              ),
          },
          stage: 'profile-coverage-invalid',
        },
      ];
      for (const { current, stage } of cases) {
        const on = yield* traceDecision(current, true);
        const off = yield* traceDecision(current, false);
        expect(on.decision).toEqual(off.decision);
        expect(Schema.is(ReadHandlerUnavailable)(on.decision)).toBe(true);
        expect(off.logged).toEqual([]);
        expect(on.logged).toEqual([[{ boundary: 'privacy-source-processing', stage }]]);
      }
      for (const current of [
        services(),
        services({
          ...inputs,
          objection: {
            currentness,
            objectionRef: 'private-test-objection',
            scope: context.intendedScope,
            status: 'ACTIVE',
          },
        }),
      ]) {
        const on = yield* traceDecision(current, true);
        const off = yield* traceDecision(current, false);
        expect(on.decision).toEqual(off.decision);
        expect(on.logged).toEqual([]);
        expect(off.logged).toEqual([]);
      }
    }),
  );
  it('uses only the verified original integration identity and rejects unsealed caller claims or other uses', () => {
    const scope = nativeScope();
    expect(nativeCustomerExportPrincipal(scope, request)).toBe(integrationId);
    expect(nativeCustomerExportPrincipal({ ...scope }, request)).toBeNull();
    expect(nativeCustomerExportPrincipal(nativeScope('commerce-customer-context'), request)).toBeNull();
    for (const changed of [
      { ...request, operation: 'CREATE' },
      { ...request, consumerModuleId: 'commerce.customer-context' },
      { ...request, target: { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: 'synthetic-local-party' } },
      { ...request, source: fixture.request.source },
    ]) {
      expect(
        nativeCustomerExportPrincipal(
          scope,
          Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)(changed),
        ),
      ).toBeNull();
    }
  });
  suite.effect(
    'binds the original API principal to its configured durable recipient/use and the actual DATA_SUBJECT Party',
    () =>
      Effect.gen(function* originalBinding() {
        const decision = yield* evaluateSourceProcessingEligibility(
          request,
          nativeScope(),
          services(),
          fixture.evaluatedAt,
        );
        expect(decision.outcome).toBe('ALLOWED');
        if (decision.outcome === 'ALLOWED') {
          expect(decision.profileExportFields).toEqual(['PERSON_NAME']);
          expect(decision.profileExportValidUntil).toBe(fixture.until);
          expect(Schema.is(SourceProcessingEligibilityResponseSchema)(decision)).toBe(true);
          const { profileExportValidUntil: _end, ...unbounded } = decision;
          expect(Schema.is(SourceProcessingEligibilityResponseSchema)(unbounded)).toBe(false);
          expect(
            Schema.is(SourceProcessingEligibilityResponseSchema)({
              ...decision,
              profileExportValidUntil: decision.evaluatedAt,
            }),
          ).toBe(false);
        }
        const wrongReceiverBinding = { ...context, principalId: receiverId };
        const refused = yield* Effect.flip(
          evaluateSourceProcessingEligibility(
            request,
            nativeScope(),
            { ...services(), contexts: [wrongReceiverBinding] },
            fixture.evaluatedAt,
          ),
        );
        expect(Schema.is(ReadHandlerUnavailable)(refused)).toBe(true);
        const wrongParty = yield* Effect.flip(
          evaluateSourceProcessingEligibility(
            { ...request, target: { kind: 'PARTY', resourceId: 'someone-else' } },
            nativeScope(),
            services(),
            fixture.evaluatedAt,
          ),
        );
        expect(Schema.is(ReadHandlerUnavailable)(wrongParty)).toBe(true);
      }),
  );
  suite.effect(
    'absent, expired, ambiguous, revoked or incomplete authority is unavailable, not an empty eligible page',
    () =>
      Effect.gen(function* currentAuthority() {
        for (const contexts of [[], [context, context], [{ ...context, validUntil: fixture.from }]]) {
          const failure = yield* Effect.flip(
            evaluateSourceProcessingEligibility(
              request,
              nativeScope(),
              { ...services(), contexts },
              fixture.evaluatedAt,
            ),
          );
          expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
        }
        const indeterminate = { ...inputs, legalBasis: null };
        expect(
          Schema.is(ReadHandlerUnavailable)(
            yield* Effect.flip(
              evaluateSourceProcessingEligibility(request, nativeScope(), services(indeterminate), fixture.evaluatedAt),
            ),
          ),
        ).toBe(true);
      }),
  );
  suite.effect(
    'an earlier controller expiry stops personal release despite a current basis, Activity and context',
    () =>
      Effect.gen(function* controllerExpired() {
        const current: SourceProcessingEligibilityServices = {
          ...services(),
          profileExportFields: (personal, evidence, asOf, approval) =>
            resolveCustomerProfileExportFields([activity], personal, evidence, asOf, approval, [
              { ...fixture.controller, effectiveTo: Option.some(fixture.evaluatedAt) },
            ]),
        };
        expect(
          Schema.is(ReadHandlerUnavailable)(
            yield* Effect.flip(
              evaluateSourceProcessingEligibility(request, nativeScope(), current, fixture.evaluatedAt),
            ),
          ),
        ).toBe(true);
      }),
  );
  suite.effect('checks protections against selected owner scopes even when the configured category is opaque', () =>
    Effect.gen(function* selectedMaterialProtection() {
      const emailActivity = makeProfileExportActivity(fixture, [
        { categoryId: 'opaque-native-name-category', field: 'EMAIL' },
      ]);
      const emailServices: SourceProcessingEligibilityServices = {
        ...services(),
        profileExportFields: (current, evidence, asOf, approval) =>
          resolveCustomerProfileExportFields([emailActivity], current, evidence, asOf, approval, [fixture.controller]),
      };
      const allowed = yield* evaluateSourceProcessingEligibility(
        request,
        nativeScope(),
        emailServices,
        fixture.evaluatedAt,
      );
      expect(allowed).toMatchObject({ outcome: 'ALLOWED', profileExportFields: ['EMAIL'] });
      const protection = Schema.decodeUnknownSync(AntiResurrectionProtectionSchema)({
        contentScopeRefs: [ProfileExportContentScopes.EMAIL],
        enforcementReceipt: {
          authorityRef: 'synthetic-email-enforcement',
          contentScopeRefs: [ProfileExportContentScopes.EMAIL],
          evidenceRefs: ['synthetic-owner-enforced'],
          measure: 'DELETE',
          operations: ['IMPORT', 'REPLAY', 'PROJECTION_REBUILD', 'BACKUP_RECOVERY'],
          ownerModuleId: 'party.registry',
          receiptRef: 'synthetic-email-enforced',
          resourceRefs: context.resourceRefs,
          subjectRef: subject.subjectRef.resourceId,
          taskId: 'synthetic-email-task',
          tenantId,
        },
        evidenceRefs: ['synthetic-email-deletion'],
        measure: 'DELETE',
        outcomeStatus: 'SUCCEEDED',
        ownerExecutionOutcomeRef: 'synthetic-email-deleted',
        protectedAt: fixture.from,
        protectionId: 'synthetic-email-protection',
        resourceRefs: context.resourceRefs,
        sourceDecisionRef: 'synthetic-email-decision',
        sourceDecisionRevision: 1,
        subjectRef: subject.subjectRef.resourceId,
        tenantId,
      });
      const protections = () => Effect.succeed({ items: [protection], sourceSubjectRefs: [] });
      expect(
        yield* evaluateSourceProcessingEligibility(
          request,
          nativeScope(),
          { ...emailServices, protections },
          fixture.evaluatedAt,
        ),
      ).toMatchObject({ outcome: 'DENIED', reason: 'PROTECTED_MATERIAL' });
      // A retained EMAIL protection must not erase independently covered, unprotected PERSON_NAME material.
      expect(
        yield* evaluateSourceProcessingEligibility(
          request,
          nativeScope(),
          { ...services(), protections },
          fixture.evaluatedAt,
        ),
      ).toMatchObject({ outcome: 'ALLOWED', profileExportFields: ['PERSON_NAME'] });
    }),
  );
  suite.effect('native export cannot borrow a replacement legal basis absent from its approved Activity', () =>
    Effect.gen(function* nativeReplacementBasis() {
      const replacementId = '10000000-0000-4000-8000-000000000041';
      const replacementServices: SourceProcessingEligibilityServices = {
        ...services(),
        repository: {
          ...services().repository,
          resolveEligibilityInputs: () =>
            Effect.succeed({
              authoritativeReferences: [
                { kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT', reference: replacementId, revision: 'synthetic-basis:2' },
              ],
              input: {
                ...inputs,
                legalBasis: {
                  basisRef: 'legal-basis:contract',
                  basisVersion: 'synthetic-basis:2',
                  currentness: { ...currentness, sourceRef: replacementId },
                  scope: context.intendedScope,
                },
              },
              policyRevisions: [],
            }),
        },
      };
      expect(
        Schema.is(ReadHandlerUnavailable)(
          yield* Effect.flip(
            evaluateSourceProcessingEligibility(request, nativeScope(), replacementServices, fixture.evaluatedAt),
          ),
        ),
      ).toBe(true);
      const reapproved = {
        ...activity,
        legalBasisAssignmentRefs: activity.legalBasisAssignmentRefs.map((ref) => ({
          ...ref,
          resourceId: replacementId,
        })),
      };
      expect(
        yield* evaluateSourceProcessingEligibility(
          request,
          nativeScope(),
          {
            ...replacementServices,
            profileExportFields: (current, evidence, asOf, approval) =>
              resolveCustomerProfileExportFields([reapproved], current, evidence, asOf, approval, [fixture.controller]),
          },
          fixture.evaluatedAt,
        ),
      ).toMatchObject({ outcome: 'ALLOWED', profileExportFields: ['PERSON_NAME'] });
    }),
  );
  suite.effect('a wrong calling module is unavailable before owner data is resolved, not an empty export', () =>
    Effect.gen(function* wrongCaller() {
      const current = { ...services(), protections: () => Effect.die('must not resolve subjects or protections') };
      const failure = yield* Effect.flip(
        runSourceProcessingEligibility(request, { scope: nativeScope('commerce-customer-context'), services: current }),
      );
      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
    }),
  );
});

const makeNativeOrganization = Effect.fn('Test.nativeOrganizationExport')(function* make() {
  const org = yield* makeOrganizationBusinessApplicabilityFixture('NATIVE_EXPORT', {
    authMethod: 'api_key',
    evaluatedAt: fixture.evaluatedAt,
    legalEntityId,
    partyId: 'synthetic-local-party',
    principalId: integrationId,
    tenantId,
  });
  const intent = Schema.decodeUnknownSync(NativeOrganizationProfileExportIntentSchema)(org.intent);
  const publication = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
    ...request,
    nativeOrganizationFacts: org.nativeFacts,
  });
  const sealedScope = nativeScope('party-registry', publication);
  const businessServices: OrganizationBusinessApplicabilityServices = {
    ...org.services,
    nativeExportProtections: () => Effect.succeed([]),
    proof: () => Effect.die('Privacy is terminal; native owner facts must never cause a remote owner read'),
  };
  const ports = (business = businessServices, currentScope = sealedScope): SourceProcessingEligibilityServices => ({
    ...services(),
    contexts: [],
    nativeOrganizationExport: (actual, original, asOf) =>
      evaluateNativeOrganizationProfileExport(actual, currentScope, original, business, asOf),
    profileExportFields: () => Effect.die('Business authority must not borrow personal eligibility'),
    subjectExists: () => Effect.die('A native organization must not be admitted as a PERSON Data Subject'),
  });
  const run = (business = businessServices, actual: Schema.Json = publication, currentScope = sealedScope) =>
    Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema, { onExcessProperty: 'error' })(actual).pipe(
      Effect.mapError(
        () =>
          new ReadHandlerUnavailable({
            code: 'read_handler_unavailable',
            reason: 'Native fixture publication is invalid',
          }),
      ),
      Effect.flatMap((decoded) =>
        evaluateSourceProcessingEligibility(decoded, currentScope, ports(business, currentScope), org.evaluatedAt),
      ),
    );
  return { businessServices, intent, org, ports, publication, run, sealedScope };
});

it.layer(NodeCrypto.layer)('native name-only organization export authority', (suite) => {
  suite.effect(
    'uses explicit current nonpersonal business authority without a PERSON subject or personal Activity/basis',
    () =>
      Effect.gen(function* positive() {
        const { intent, org, run } = yield* makeNativeOrganization();
        const result = yield* run();
        expect(result).toMatchObject({ outcome: 'ALLOWED', profileExportFields: ['ORGANIZATION_NAME'] });
        if (result.outcome !== 'ALLOWED') {
          throw new Error('Expected native organization authority');
        }
        expect(Schema.is(NativeOrganizationBusinessExportEvidenceSchema)(result.evidence)).toBe(true);
        expect(result.evidence).toMatchObject({
          allowedFields: ['ORGANIZATION_NAME'],
          applicabilityOutcome: 'NOT_APPLICABLE',
          classification: 'CANONICAL_ORGANIZATION',
          contentScopeRefs: [ProfileExportContentScopes.ORGANIZATION_NAME],
          currentControllerAssignmentRef: org.responsibility.assignmentRef,
          currentRecipientAssignmentRef: org.recipient?.assignmentRef,
          hold: 'CLEAR',
          legalEntityId,
          operation: 'PROFILE_EXPORT',
          originalIntegrationPrincipalId: integrationId,
          partyRef: org.nativeFacts.partyRef,
          partyRevision: org.nativeFacts.partyRevision,
          recipientRef: intent.recipientRef,
          source: null,
        });
        expect(org.business.scope.facts.some((fact) => fact.dimension === 'PRIVACY_SUBJECT')).toBe(false);
        expect(org.business.scope.facts).toContainEqual({ dimension: 'RECIPIENT', value: intent.recipientRef });
        expect(result.evidence).not.toHaveProperty('currentActivityRef');
        expect(result.evidence).not.toHaveProperty('currentLegalBasisAssignmentRef');
        for (const allowedFields of [['EMAIL'], ['PHONE'], ['ORGANIZATION_NAME', 'EMAIL']]) {
          expect(Schema.is(NativeOrganizationBusinessExportEvidenceSchema)({ ...result.evidence, allowedFields })).toBe(
            false,
          );
        }
        expect(
          Schema.is(SourceProcessingEligibilityResponseSchema)({
            ...result,
            profileExportFields: ['ORGANIZATION_NAME', 'EMAIL'],
          }),
        ).toBe(false);
      }),
  );
  suite.effect(
    'missing, ambiguous, stale, foreign-company/type/recipient authority is unavailable, never an empty page',
    () =>
      Effect.gen(function* authorityFailures() {
        const { businessServices, org, publication, run } = yield* makeNativeOrganization();
        const changedRecipient = {
          ...org.context,
          request: { ...org.context.request, recipientRef: 'another-recipient' },
        };
        for (const contexts of [
          [],
          [org.context, org.context],
          [{ ...org.context, validUntil: org.evaluatedAt }],
          [{ ...org.context, principalId: receiverId }],
          [changedRecipient],
        ]) {
          expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(run({ ...businessServices, contexts })))).toBe(
            true,
          );
        }
        for (const nativeOrganizationFacts of [
          {
            ...org.nativeFacts,
            legalEntityRef: { ...org.nativeFacts.legalEntityRef, resourceId: '20000000-0000-4000-8000-000000000002' },
          },
          { ...org.nativeFacts, typeValidTo: org.evaluatedAt },
          { ...org.nativeFacts, typeValidFrom: org.context.validUntil },
          { ...org.nativeFacts, typeRecordedAt: org.context.validUntil },
          { ...org.nativeFacts, partyRevision: org.nativeFacts.partyRevision + 1 },
          { ...org.nativeFacts, typeAssertionRevision: '1'.repeat(64) },
          { ...org.nativeFacts, counterpartyRevision: '2'.repeat(64) },
          { ...org.nativeFacts, currentCustomerRoleRevision: '3'.repeat(64) },
          {
            ...org.nativeFacts,
            counterpartyRef: { ...org.nativeFacts.counterpartyRef, resourceId: 'another-counterparty' },
          },
        ]) {
          const changed = { ...publication, nativeOrganizationFacts };
          expect(
            Schema.is(ReadHandlerUnavailable)(
              yield* Effect.flip(run(businessServices, changed, nativeScope('party-registry', changed))),
            ),
          ).toBe(true);
        }
        for (const current of [
          { ...businessServices, purposes: { get: () => Effect.succeed(Option.none()) } },
          {
            ...businessServices,
            repository: { ...businessServices.repository, listResponsibilities: () => Effect.succeed([]) },
          },
          {
            ...businessServices,
            repository: { ...businessServices.repository, listApplicabilityPolicies: () => Effect.succeed([]) },
          },
          { ...businessServices, holds: () => Effect.succeed('INDETERMINATE' as const) },
        ]) {
          expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(run(current)))).toBe(true);
        }
      }),
  );
  suite.effect(
    'rejects unsealed/direct-original/wrong-publisher/hash and extra-field publications before authority reads',
    () =>
      Effect.gen(function* publicationAuthority() {
        const { businessServices, org, ports, publication, run, sealedScope } = yield* makeNativeOrganization();
        const directOriginal = {
          ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
            authBindingId: '10000000-0000-4000-8000-000000000004',
            authContextRef: 'synthetic-direct-original',
            authMethod: 'api_key',
            principalId: integrationId,
            tenantId,
          }),
          correlationId: 'synthetic-direct-original',
          legalEntityId,
        };
        const forbidden = {
          ...ports(),
          nativeOrganizationExport: () => Effect.die('Invalid publication reached authority'),
        };
        for (const currentScope of [
          { ...sealedScope },
          directOriginal,
          nativeScope('commerce-customer-context', publication),
          nativeScope('party-registry'),
          nativeScope('party-registry', request),
        ]) {
          expect(
            Schema.is(ReadHandlerUnavailable)(
              yield* Effect.flip(
                evaluateSourceProcessingEligibility(publication, currentScope, forbidden, org.evaluatedAt),
              ),
            ),
          ).toBe(true);
        }
        for (const changed of [
          { ...publication, unexpectedAuthority: 'not-accepted' },
          { ...publication, nativeOrganizationFacts: { ...org.nativeFacts, businessName: 'not-published' } },
        ]) {
          expect(
            Schema.is(ReadHandlerUnavailable)(
              yield* Effect.flip(run(businessServices, changed, nativeScope('party-registry', changed))),
            ),
          ).toBe(true);
        }
        expect(
          Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(run(businessServices, request, nativeScope()))),
        ).toBe(true);
        for (const changed of [
          { ...publication, source: fixture.request.source },
          { ...publication, consumerModuleId: 'commerce.customer-context' },
          { ...publication, target: { kind: 'PARTY', resourceId: 'another-party' } },
          { ...publication, nativeOrganizationFacts: { ...org.nativeFacts, outcome: 'CURRENT_ORGANIZATION_CUSTOMER' } },
          { ...publication, nativeOrganizationFacts: { ...org.nativeFacts, sourceCitation: { source: 'not-native' } } },
          { ...publication, nativeOrganizationFacts: { ...org.nativeFacts, partyType: 'PERSON' } },
          { ...publication, nativeOrganizationFacts: { ...org.nativeFacts, partyRevision: 0 } },
        ]) {
          const decoded = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema, {
            onExcessProperty: 'error',
          })(changed).pipe(Effect.result);
          expect(Result.isFailure(decoded)).toBe(true);
        }
      }),
  );
  suite.effect(
    'a sealed business publication conflicts with personal authority for the same caller, company and Party use',
    () =>
      Effect.gen(function* collidingAuthorities() {
        const { org, ports, publication, sealedScope } = yield* makeNativeOrganization();
        const evaluate = (personal: typeof context) =>
          evaluateSourceProcessingEligibility(
            publication,
            sealedScope,
            { ...ports(), contexts: [personal] },
            org.evaluatedAt,
          );
        expect(Schema.is(ReadHandlerUnavailable)(yield* Effect.flip(evaluate(context)))).toBe(true);
        for (const unrelated of [
          { ...context, principalId: receiverId },
          { ...context, legalEntityId: receiverId },
          { ...context, request: { ...request, target: { kind: 'PARTY', resourceId: 'another-party' } } },
          { ...context, request: { ...request, operation: 'CREATE' } },
        ] satisfies (typeof context)[]) {
          expect(yield* evaluate(unrelated)).toMatchObject({
            outcome: 'ALLOWED',
            profileExportFields: ['ORGANIZATION_NAME'],
          });
        }
        const noBusiness: SourceProcessingEligibilityServices = {
          ...ports(),
          contexts: [context],
          nativeOrganizationExport: () => Effect.succeed(Option.none()),
        };
        expect(
          Schema.is(ReadHandlerUnavailable)(
            yield* Effect.flip(
              evaluateSourceProcessingEligibility(publication, sealedScope, noBusiness, org.evaluatedAt),
            ),
          ),
        ).toBe(true);
      }),
  );
  suite.effect('current holds and actual selected organization-name protections stop release', () =>
    Effect.gen(function* holdsAndProtection() {
      const { businessServices, org, run } = yield* makeNativeOrganization();
      expect(yield* run({ ...businessServices, holds: () => Effect.succeed('BLOCKED') })).toMatchObject({
        outcome: 'DENIED',
        reason: 'PROCESSING_NOT_ALLOWED',
      });
      const protection = {
        ...org.protection,
        contentScopeRefs: [ProfileExportContentScopes.ORGANIZATION_NAME],
        resourceRefs: [org.profileProof.organization.partyRef.resourceId],
      };
      expect(
        yield* run({ ...businessServices, nativeExportProtections: () => Effect.succeed([protection]) }),
      ).toMatchObject({ outcome: 'DENIED', reason: 'PROTECTED_MATERIAL' });
      // An unrelated contact-only protection confers no contact permission and does not blacklist a business name.
      expect(
        yield* run({
          ...businessServices,
          nativeExportProtections: () =>
            Effect.succeed([{ ...protection, contentScopeRefs: [ProfileExportContentScopes.EMAIL] }]),
        }),
      ).toMatchObject({ outcome: 'ALLOWED', profileExportFields: ['ORGANIZATION_NAME'] });
    }),
  );
  suite.effect('canonical organization type alone cannot substitute for explicit nonpersonal classification', () =>
    Effect.gen(function* explicitClassification() {
      const { businessServices, org, run } = yield* makeNativeOrganization();
      const { nonPersonalApplicability: _marker, ...personalPolicy } = org.policy;
      const decision = resolvePrivacyApplicability({
        authority: org.business.authority,
        authorityEvidenceRefs: org.business.evidenceRefs,
        authorityReceiptRef: org.business.receiptRef,
        evaluatedAt: org.evaluatedAt,
        policies: [personalPolicy],
        proposedActivity: false,
        responsibilityAssignmentRefs: [org.responsibility.assignmentRef],
        scope: org.business.scope,
      });
      expect(
        Schema.is(ReadHandlerUnavailable)(
          yield* Effect.flip(
            run({
              ...businessServices,
              decision: () => Effect.succeed(Option.some(decision)),
              repository: {
                ...businessServices.repository,
                listApplicabilityDecisions: () => Effect.succeed([decision]),
                listApplicabilityPolicies: () => Effect.succeed([personalPolicy]),
              },
            }),
          ),
        ),
      ).toBe(true);
      if (org.recipient === undefined) {
        throw new Error('Expected explicit current recipient authority');
      }
      for (const controllers of [
        [org.responsibility, org.responsibility, org.recipient],
        [
          {
            ...org.responsibility,
            assignmentRef: { ...org.responsibility.assignmentRef, resourceId: 'replacement-controller' },
          },
          org.recipient,
        ],
        [org.responsibility],
        [org.responsibility, org.recipient, org.recipient],
        [org.responsibility, { ...org.recipient, effectiveTo: Option.some(org.evaluatedAt) }],
        [
          org.responsibility,
          { ...org.recipient, assignmentRef: { ...org.recipient.assignmentRef, resourceId: 'replacement-recipient' } },
        ],
      ]) {
        expect(
          Schema.is(ReadHandlerUnavailable)(
            yield* Effect.flip(
              run({
                ...businessServices,
                repository: { ...businessServices.repository, listResponsibilities: () => Effect.succeed(controllers) },
              }),
            ),
          ),
        ).toBe(true);
      }
    }),
  );
});
