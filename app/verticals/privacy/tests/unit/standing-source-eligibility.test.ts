import {
  preserveSystemPrincipalContextTrust,
  RegisteredGatewayWorkloadSchema,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { testCoreDatabase } from '@app/core-runtime/testing/owner-evidence';
import { getReadHandler } from '@app/core-runtime/testing/reads';
import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { APP_DATABASE_IDENTITY_ENROLLMENT } from '../../../../database/identity-enrollment.ts';
import { installOperationalScopeAt } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import {
  DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  GATEWAY_ASSERTION_TTL_SECONDS,
  SupportedGatewayContextClaimsSchema,
  originalAdmissionCustodyFromClaims,
} from '@app/shared-contracts';
import { NodeCrypto } from '@effect/platform-node';
import { Context, ConfigProvider, Effect, Layer, Option, Predicate, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { SourceProcessingEligibilityRequestSchema } from '@app/privacy-contracts/source-processing-eligibility';
import type { SourceProcessingEligibilityRequest } from '@app/privacy-contracts/source-processing-eligibility';
import {
  evaluateSourceProcessingEligibility,
  runSourceProcessingEligibility,
  sourceProcessingEligibilityServices,
  sourceSubjectMatchesRequest,
} from '../../src/api/source-processing-eligibility.read.ts';
import type { SourceProcessingEligibilityServices } from '../../src/api/source-processing-eligibility.read.ts';
import { sourceProcessingEligibilitySetRead } from '../../src/api/source-processing-eligibility-set.read.ts';
import { OrganizationRecordFactsRequestSchema } from '@app/party-registry/apis/organization-record-facts';
import { CustomerProfileOrganizationIcoFactsRequestSchema } from '@app/commerce-customer-context/api/customer-profile-organization-ico-facts';
import { organizationProofDelegation } from '../../src/services/customer-intake-organization-proof.ts';
import { profileSubjectDelegation } from '../../src/services/source-profile-subject.ts';
import { sourceProcessingAuthorizationRepositoryForScope } from '../../src/persistence/source-processing-authorization-postgres-repository.ts';
import { sourceChildBindingCommitment } from '../../src/services/source-child-binding-commitment.ts';
import {
  PrivacySubjectPartyCredentials,
  PrivacySubjectPartyOwner,
  PrivacySubjectPartyOwnerLive,
} from '../../src/persistence/privacy-subject-party-owner.ts';
import {
  currentProcessingIntervention,
  evaluatePrivacyEligibility,
} from '../../shared/domain/privacy-processing-eligibility.ts';
import type {
  IntendedProcessingScope,
  PrivacyProcessingIntervention,
  ResolvePrivacyEligibilityInputsInput,
} from '../../shared/domain/privacy-processing-eligibility.ts';
import {
  AdmitSourceProcessingSubjectsPayloadSchema,
  CreateSourceProcessingAuthorizationPayloadSchema,
  SourceProcessingGrantSchema,
  sourceIsOnRoute,
  sourceProcessingIdentityKey,
  sourceProcessingIntendedScope,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import type { SourceProcessingAuthorization } from '../../shared/domain/privacy-source-processing-authorization.ts';
import { CreatePrivacySubjectPayloadSchema } from '../../shared/actions/create-privacy-subject.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import { AntiResurrectionProtectionSchema } from '../../shared/domain/anti-resurrection.ts';
import {
  PrivacyApplicabilityPolicySchema,
  resolvePrivacyApplicability,
} from '../../shared/domain/privacy-applicability.ts';
import { makeSourceProcessingFixture } from '../support/source-processing-fixture.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const ids = {
  legalEntityId: '10000000-0000-4000-8000-000000000002',
  principalId: '10000000-0000-4000-8000-000000000003',
  tenantId: '10000000-0000-4000-8000-000000000001',
};
const fixture = makeStandingSourceFixture({
  ...ids,
  recipientRefs: ['commerce.customer-context', 'integration.symmy', 'party.registry'],
});
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    ...ids,
    authBindingId: '10000000-0000-4000-8000-000000000004',
    authContextRef: 'fixture:source-processing',
    authenticationNamespaceId: 'core.staff',
    authMethod: 'api_key',
  }),
  correlationId: 'fixture:source-processing',
};
const currentness = { authoritative: true, observedAt: fixture.from, revision: '1', sourceRef: 'fixture:owner-ledger' };
/** The ledgers resolve for whichever subject the request resolved to; nothing here names a configured subject. */
const trustedInputs = (intendedScope: IntendedProcessingScope): ResolvePrivacyEligibilityInputsInput => ({
  ...ids,
  applicability: fixture.decision,
  applicabilityCurrentness: currentness,
  applicabilityScope: fixture.decision.evaluatedScope,
  asOf: fixture.evaluatedAt,
  consent: null,
  consentCurrentness: null,
  intendedScope,
  legalBasis: {
    basisRef: 'legal-basis:contract',
    basisVersion: 'fixture:explicit:1',
    currentness,
    scope: intendedScope,
  },
  objection: { currentness, objectionRef: 'fixture:objection:absent', scope: intendedScope, status: 'ABSENT' },
  restriction: { currentness, restrictionRef: 'fixture:restriction:absent', scope: intendedScope, status: 'ABSENT' },
});
/** Each admitted source record resolves to its own subject; no subject is configured or shared. */
const admitted = new Map([
  ['client:one', '20000000-0000-4000-8000-000000000001'],
  ['client:two', '20000000-0000-4000-8000-000000000002'],
]);
const services = (
  authorizations: readonly SourceProcessingAuthorization[] = [fixture.authorization],
  inputs: (intendedScope: IntendedProcessingScope) => ResolvePrivacyEligibilityInputsInput = trustedInputs,
): SourceProcessingEligibilityServices => ({
  authorizations: (source) =>
    Effect.succeed(authorizations.filter((authorization) => sourceIsOnRoute(authorization.source, source))),
  contexts: [],
  protections: (subjectRef) => Effect.succeed({ items: [], sourceSubjectRefs: [subjectRef] }),
  purposes: { get: () => Effect.succeed(Option.some(fixture.purpose)) },
  repository: {
    listApplicabilityDecisions: () => Effect.succeed([fixture.decision]),
    listApplicabilityPolicies: () => Effect.succeed([fixture.policy]),
    listResponsibilities: () => Effect.succeed([fixture.controller]),
    resolveEligibilityInputs: (_tenant, _legalEntity, intendedScope) =>
      Effect.succeed({ authoritativeReferences: [], input: inputs(intendedScope), policyRevisions: [] }),
  },
  resolveSubject: (request) =>
    Effect.succeed(
      Option.map(Option.fromNullishOr(admitted.get(request.source?.recordId ?? '')), (subjectId) => ({
        admittedAs: 'SUBJECT' as const,
        otherSubjectIds: [],
        subjectId,
      })),
    ),
  subjectExists: () => Effect.succeed(true),
});
const subjectRefOne = {
  moduleId: 'privacy.core' as const,
  resourceId: admitted.get('client:one') ?? '',
  resourceType: 'privacy.core.privacy-subject' as const,
  tenantId: ids.tenantId,
};
const intendedScope = sourceProcessingIntendedScope(fixture.authorization.scopeTemplate, subjectRefOne);
const oneSource = { ...fixture.route, occurrenceId: 'occurrence:one', recordId: 'client:one' };
const delegated = (appId: string) =>
  trustVerifiedGatewayPrincipalContext({ ...scope }, 'e'.repeat(64), undefined, {
    appId,
    buildMarker: 'fixture',
    principalId: ids.principalId,
  });
const worker = (sourceAppId: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...ids,
      authContextRef: `job:integration.symmy.execute-symmy-job:run:${ids.principalId}`,
      authMethod: 'system' as const,
      correlationId: scope.correlationId,
    },
    'e'.repeat(64),
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: ids.principalId,
      bindingIncarnation: ids.principalId,
      declarationKey: 'privacy.core.source-processing-eligibility.read',
      entrypointKey: 'privacy.core.api.source-processing-eligibility',
      jobKey: 'integration.symmy.execute-symmy-job',
      legalEntityId: ids.legalEntityId,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: ids.principalId,
      originalPrincipalId: ids.principalId,
      originalWorkloadBindingIncarnation: ids.principalId,
      originalWorkloadKey: 'integration.symmy-admit',
      runReference: ids.principalId,
      schemaVersion: '2',
      sourceAppId,
      sourceBuildMarker: 'fixture',
      sourceMode: 'worker',
      workloadKey: 'privacy.core.source-processing-check',
    }),
  );
const run = (value = services(), request: SourceProcessingEligibilityRequest = fixture.request) =>
  evaluateSourceProcessingEligibility(
    request,
    delegated(
      request.consumerModuleId === 'commerce.customer-context' ? 'commerce-customer-context' : 'party-registry',
    ),
    value,
    fixture.evaluatedAt,
  );
const subjectOf = (result: Effect.Success<ReturnType<typeof run>>) =>
  result.outcome === 'ALLOWED' && 'evaluatedScope' in result.evidence
    ? result.evidence.evaluatedScope.subjectRef.resourceId
    : undefined;
const protectionFor = (subjectRef: string, resourceRefs: readonly string[]) =>
  Schema.decodeUnknownSync(AntiResurrectionProtectionSchema)({
    contentScopeRefs: ['party:name'],
    enforcementReceipt: {
      authorityRef: 'fixture:enforcement',
      contentScopeRefs: ['party:name'],
      evidenceRefs: ['fixture:owner-enforced'],
      measure: 'DELETE',
      operations: ['IMPORT', 'REPLAY', 'PROJECTION_REBUILD', 'BACKUP_RECOVERY'],
      ownerModuleId: 'party.registry',
      receiptRef: 'fixture:enforced',
      resourceRefs,
      subjectRef,
      taskId: 'fixture:task',
      tenantId: ids.tenantId,
    },
    evidenceRefs: ['fixture:deletion'],
    measure: 'DELETE',
    outcomeStatus: 'SUCCEEDED',
    ownerExecutionOutcomeRef: 'fixture:deleted',
    protectedAt: fixture.from,
    protectionId: 'fixture:protection',
    resourceRefs,
    sourceDecisionRef: 'fixture:decision',
    sourceDecisionRevision: 1,
    subjectRef,
    tenantId: ids.tenantId,
  });

const assertedId = admitted.get('client:one') ?? '';
const reconciledId = '20000000-0000-4000-8000-000000000009';
const renewed = makeStandingSourceFixture({
  ...ids,
  authorizationId: '10000000-0000-4000-8000-000000000040',
  basisId: '10000000-0000-4000-8000-000000000041',
  responsibilityId: '10000000-0000-4000-8000-000000000042',
});
const refOf = (resourceId: string) => ({ ...subjectRefOne, resourceId });
const restrictionFor = (
  authorization: SourceProcessingAuthorization,
  subjectId: string,
): PrivacyProcessingIntervention => ({
  currentness,
  interventionRef: `fixture:restriction:${authorization.authorizationRef.resourceId}:${subjectId}`,
  kind: 'RESTRICTION',
  scope: sourceProcessingIntendedScope(authorization.scopeTemplate, refOf(subjectId)),
  status: 'ACTIVE',
});
/** The real intervention resolution over the scopes the evaluator hands to the ledger, as PostgreSQL does. */
const person = (
  selected: string,
  other: string,
  interventions: readonly PrivacyProcessingIntervention[],
  current = fixture,
  history: readonly SourceProcessingAuthorization[] = [fixture.authorization],
): SourceProcessingEligibilityServices => {
  const base = services(history);
  return {
    ...base,
    purposes: { get: () => Effect.succeed(Option.some(current.purpose)) },
    repository: {
      listApplicabilityDecisions: () => Effect.succeed([current.decision]),
      listApplicabilityPolicies: () => Effect.succeed([current.policy]),
      listResponsibilities: () => Effect.succeed([current.controller]),
      resolveEligibilityInputs: (_tenant, _legalEntity, intended, asOf, _authority, standing) => {
        const restriction = currentProcessingIntervention(interventions, 'RESTRICTION', intended, asOf, standing);
        return Effect.succeed({
          authoritativeReferences: [],
          input: {
            ...trustedInputs(intended),
            applicability: current.decision,
            applicabilityScope: current.decision.evaluatedScope,
            restriction: {
              currentness: restriction.currentness,
              restrictionRef: restriction.interventionRef,
              scope: restriction.scope,
              status: restriction.status,
            },
          },
          policyRevisions: [],
        });
      },
    },
    resolveSubject: () =>
      Effect.succeed(Option.some({ admittedAs: 'SUBJECT' as const, otherSubjectIds: [other], subjectId: selected })),
  };
};

const receiverId = '10000000-0000-4000-8000-000000000005';
const routeRef = '10000000-0000-4000-8000-000000000006';
const customerSource = { ...fixture.route, recordType: 'CUSTOMER', routeRef };
const intake = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
  consumerModuleId: 'integration.symmy',
  operation: 'CUSTOMER_SOURCE_INTAKE',
  source: { ...oneSource, ...customerSource },
  target: null,
});
const receiver = { authMethod: 'system' as const, principalId: receiverId };
const intakeAuthorization: SourceProcessingAuthorization = {
  ...fixture.authorization,
  grants: [
    {
      allowTargetless: true,
      consumerModuleId: 'integration.symmy',
      operation: intake.operation,
      targetKinds: ['RETAIL_CUSTOMER_PROFILE', 'PARTY_CONTACT_POINT'],
    },
  ],
  principals: [...fixture.authorization.principals, receiver],
  source: { ...fixture.authorization.source, recordTypes: ['CUSTOMER'], routeRef },
};
const selectedGroup = { routeCode: 'selected-group', routeKey: 'customerGroupCustomersBatch' };
const outcomeOf = ({ outcome }: { readonly outcome: string }) => outcome;
const nativeIntakeScope = (
  request: SourceProcessingEligibilityRequest | { readonly requests: readonly SourceProcessingEligibilityRequest[] },
  carrier: { routeCode?: string; routeKey: string; sourceRouteId?: string } = selectedGroup,
  appId = 'symmy-integration',
  originalPrincipalId = ids.principalId,
  originalWorkloadKey = 'integration.symmy-admit',
) => {
  const claims = Schema.decodeUnknownSync(SupportedGatewayContextClaimsSchema)({
    act: { appId, buildMarker: 'fixture', principalId: '10000000-0000-4000-8000-000000000010' },
    aud: 'privacy',
    compositionRevision: 'e'.repeat(64),
    exp: 1 + GATEWAY_ASSERTION_TTL_SECONDS,
    iat: 1,
    iss: 'fixture',
    jti: '10000000-0000-4000-8000-000000000011',
    principal: {
      tenantId: ids.tenantId,
      ...receiver,
      authContextRef: 'job:integration.symmy.route-read:run:10000000-0000-4000-8000-000000000011',
    },
    routeScope: {
      legalEntityId: ids.legalEntityId,
      nativeReadReceiver: {
        bindingIncarnation: '10000000-0000-4000-8000-000000000007',
        enrollmentLegalEntityId: ids.legalEntityId,
        originalPrincipalId,
        originalWorkloadBindingIncarnation: '10000000-0000-4000-8000-000000000008',
        originalWorkloadKey,
        requestHash: computeCanonicalValueHash(request),
        workloadKey: 'privacy.core.source-processing-check',
      },
      operations:
        'requests' in request
          ? [{ entrypointKey: 'privacy.core.api.source-processing-eligibility-set', schemaVersion: '1' }]
          : [{ entrypointKey: 'privacy.core.api.source-processing-eligibility', schemaVersion: '2' }],
      principalId: receiverId,
      routeId: '10000000-0000-4000-8000-000000000009',
      routeRevision: '1',
      sourceRouteId: routeRef,
      sourceRouteRevision: '1',
      tenantId: ids.tenantId,
      ...carrier,
    },
    sub: receiverId,
    targetBuildMarker: 'fixture',
    ver: DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION,
  });
  if (claims.ver !== DELEGATED_NATIVE_ROUTE_READ_GATEWAY_ASSERTION_VERSION) {
    throw new Error('Expected delegated native route claims');
  }
  const trusted = trustVerifiedGatewayPrincipalContext(
    claims.principal,
    claims.compositionRevision,
    { assertion: Redacted.make('fixture'), audience: claims.aud },
    claims.act,
    undefined,
    claims.routeScope,
    undefined,
    undefined,
    originalAdmissionCustodyFromClaims(claims),
  );
  return preserveSystemPrincipalContextTrust(trusted, {
    ...trusted,
    correlationId: scope.correlationId,
    legalEntityId: ids.legalEntityId,
  });
};

const withStandingScope = <A, E, R>(
  caller: OperationalScope,
  read: (scoped: ScopedTransactionExecutor) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* scopedLookup() {
    const db = yield* testCoreDatabase;
    return yield* db.transaction((transaction) =>
      installOperationalScopeAt(transaction, caller, APP_DATABASE_IDENTITY_ENROLLMENT).pipe(
        Effect.flatMap(({ scoped }) => read(scoped)),
      ),
    );
  });

const checkPreparedSubject = Effect.fn('Privacy.testPreparedSubject')(function* preparedSubject() {
  const membership = { ...customerSource, recordId: 'member:one', recordType: 'CUSTOMER_GROUP_MEMBERSHIP' };
  const key = sourceProcessingIdentityKey(membership);
  const row = {
    authorizationId: intakeAuthorization.authorizationRef.resourceId,
    id: assertedId,
    invocation: routeRef,
  };
  const preparation = {
    bindingCommitment: sourceChildBindingCommitment(row.authorizationId, row.invocation, key, row.id),
    invocationId: '10000000-0000-4000-8000-000000000022',
    preparationId: '10000000-0000-4000-8000-000000000023',
  };
  const request = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
    ...intake,
    preparation,
    source: { ...membership, occurrenceId: 'occurrence:membership' },
    target: { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: receiverId },
  });
  const connection = testSqlConnection((sql, params) => {
    if (sql.includes('current_user')) {
      return Effect.succeed([
        {
          legal_entity_id: ids.legalEntityId,
          operation_at: new Date(fixture.evaluatedAt),
          role: 'ontos_runtime',
          tenant_id: ids.tenantId,
        },
      ]);
    }
    if (sql.includes('source_processing_admissions')) {
      const matches = [
        ids.tenantId,
        ids.legalEntityId,
        ids.principalId,
        'ACTIVE',
        'CHILD',
        key,
        preparation.invocationId,
        preparation.preparationId,
      ].every((value) => params.includes(value));
      expect(params).not.toContain(receiverId);
      return Effect.succeed(matches ? [row] : []);
    }
    return Effect.succeed([]);
  });
  const database = yield* Layer.build(
    scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
  );
  const lookup = (caller: OperationalScope, candidate = preparation) =>
    withStandingScope(caller, (scoped) =>
      sourceProcessingAuthorizationRepositoryForScope(scoped, caller).pipe(
        Effect.flatMap((repo) => repo.preparedSubject(membership, candidate)),
      ),
    ).pipe(Effect.provideContext(database));
  const native = nativeIntakeScope(request);
  const required = yield* withStandingScope(native, (scoped) =>
    sourceProcessingEligibilityServices(scoped, native).pipe(
      Effect.flatMap((current) => current.resolveSubject(request, intakeAuthorization.grants[0]?.targetAdmission)),
      Effect.catchTag('StandingProofRequired', ({ question }) => Effect.succeed(question)),
    ),
  ).pipe(
    Effect.provideContext(database),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({})),
  );
  expect(required).toEqual({ kind: 'membership', target: request.target });
  expect(yield* lookup(native)).toEqual(Option.some(assertedId));
  expect(yield* lookup(native, { ...preparation, bindingCommitment: 'a'.repeat(64) })).toEqual(Option.none());
  expect(yield* lookup(nativeIntakeScope(request, selectedGroup, 'symmy-integration', routeRef))).toEqual(
    Option.none(),
  );
  expect(yield* lookup(nativeIntakeScope(request, selectedGroup, 'party-registry'))).toEqual(Option.none());
  expect(yield* lookup({ ...native })).toEqual(Option.none());
});

it.layer(NodeCrypto.layerSecureRandom)('standing source processing authorization', (suite) => {
  suite.effect('finds only the child candidate prepared by the signed original API principal', checkPreparedSubject);
  suite.effect('hashes each decoded owner request, not the incoming Privacy request or an unbound assertion', () =>
    Effect.gen(function* onwardProofs() {
      const source = { ...customerSource, recordId: oneSource.recordId };
      const target = { kind: 'RETAIL_CUSTOMER_PROFILE' as const, resourceId: receiverId };
      const membership = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
        ...intake,
        source: { ...intake.source, recordType: 'CUSTOMER_GROUP_MEMBERSHIP' },
        target,
      });
      const native = nativeIntakeScope(membership);
      const requirement = 'privacy.core.requirement.source-processing-profile-subject';
      for (const record of [undefined, source]) {
        const { request, subject } = yield* profileSubjectDelegation(native, target, requirement, record);
        expect(request.personRecord).toEqual(record && { recordId: record.recordId, source: customerSource });
        expect(Predicate.isTagged(subject, 'NativeRouteRead')).toBe(true);
        const { _tag: _kind, ...binding } = subject;
        expect(binding).toEqual({
          operationRequirementKey: requirement,
          requestHash: computeCanonicalValueHash(request),
          scope: native,
        });
      }
      const admit = yield* profileSubjectDelegation(scope, target, 'privacy.core.requirement.admit-profile-subject');
      expect(Predicate.isTagged(admit.subject, 'Assertion')).toBe(true);
      const membershipScope = trustVerifiedGatewayPrincipalContext(
        { ...scope },
        'e'.repeat(64),
        {
          assertion: Redacted.make('fixture'),
          audience: 'privacy',
          prerequisiteRoute: {
            ...ids,
            ...selectedGroup,
            operations: [{ entrypointKey: 'privacy.core.admit-source-processing-subjects', schemaVersion: '1' }],
            routeId: '10000000-0000-4000-8000-000000000009',
            routeRevision: '1',
            sourceRouteId: routeRef,
            sourceRouteRevision: '1',
          },
        },
        { appId: 'symmy-integration', buildMarker: 'fixture', principalId: receiverId },
      );
      const prerequisite = yield* profileSubjectDelegation(
        membershipScope,
        target,
        'privacy.core.requirement.admit-profile-subject',
      );
      expect(Predicate.isTagged(prerequisite.subject, 'NativeRouteRead')).toBe(true);
      const { _tag: _admitTag, ...admissionBinding } = prerequisite.subject;
      expect(admissionBinding).toEqual({
        operationRequirementKey: 'privacy.core.requirement.admit-profile-subject',
        requestHash: computeCanonicalValueHash(prerequisite.request),
        scope: membershipScope,
      });
      const copy = yield* profileSubjectDelegation(
        { ...membershipScope },
        target,
        'privacy.core.requirement.admit-profile-subject',
      );
      expect(Predicate.isTagged(copy.subject, 'Assertion')).toBe(true);
      const registered = yield* profileSubjectDelegation(worker('commerce-customer-context'), target, requirement);
      expect(Predicate.isTagged(registered.subject, 'RegisteredAssertion')).toBe(true);
      const organization = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
        ...intake,
        organizationBusinessUse: 'GROUP_MEMBERSHIP',
        target: { kind: 'COUNTERPARTY_PURCHASING_PROFILE', resourceId: receiverId },
      });
      const caller = nativeIntakeScope(organization);
      const profile = yield* Schema.decodeUnknownEffect(CustomerProfileOrganizationIcoFactsRequestSchema)({
        profileRef: {
          moduleId: 'commerce.customer-context',
          resourceId: receiverId,
          resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
          tenantId: ids.tenantId,
        },
      });
      const party = yield* Schema.decodeUnknownEffect(OrganizationRecordFactsRequestSchema)({
        partyRef: {
          moduleId: 'party.registry',
          resourceId: ids.principalId,
          resourceType: 'party.registry.party',
          tenantId: ids.tenantId,
        },
        sourceRecord: { recordId: source.recordId, source: customerSource },
        target: 'PARTY',
      });
      for (const [body, audience, owner] of [
        [profile, 'commerce-customer-context', 'profile'],
        [party, 'party-registry', 'party'],
      ] as const) {
        const delegation = organizationProofDelegation(body, caller);
        expect(Predicate.isTagged(delegation.subject, 'NativeRouteRead')).toBe(true);
        expect(delegation).toMatchObject({
          audience,
          subject: {
            operationRequirementKey: `privacy.core.requirement.customer-intake-organization-${owner}`,
            requestHash: computeCanonicalValueHash(body),
            scope: caller,
          },
        });
      }
    }),
  );
  suite.effect('binds a native contact proof to the exact admitted customer record and contact point', () =>
    Effect.gen(function* contactProof() {
      const contactPointId = receiverId;
      const admittedRecord = { recordId: oneSource.recordId, source: customerSource };
      const native = nativeIntakeScope(
        yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
          ...intake,
          describedSubjectSource: { ...customerSource, recordId: oneSource.recordId },
          source: { ...intake.source, recordId: 'contact:one' },
          target: { kind: 'PARTY_CONTACT_POINT', resourceId: contactPointId },
        }),
      );
      const requirement = 'privacy.core.requirement.source-processing-source-person';
      const credentials = Layer.succeed(PrivacySubjectPartyCredentials, {
        acquire: (caller, declaration, operation, hash) => {
          expect(caller).toBe(native);
          expect(declaration).toBe('party.registry.source-person-admission.read');
          expect(operation).toBe(requirement);
          expect(hash).toBe(computeCanonicalValueHash({ admittedRecord, contactPointId }));
          return Effect.succeed({
            authorization: Redacted.make('Bearer fixture'),
            baseUrl: 'https://party.example.test',
            compositionRevision: 'e'.repeat(64),
          });
        },
      });
      const owner = Context.get(
        yield* Layer.build(PrivacySubjectPartyOwnerLive.pipe(Layer.provide(credentials))),
        PrivacySubjectPartyOwner,
      );
      let calls = 0;
      const fakeFetch: typeof globalThis.fetch = async (input, init) => {
        calls += 1;
        const request = new Request(input, init);
        expect(await request.json()).toEqual({ admittedRecord, contactPointId });
        return Response.json({ outcome: 'NOT_ADMISSIBLE' });
      };
      const check = (revision: string) =>
        owner
          .contactPointParty(contactPointId, admittedRecord, native, requirement, revision)
          .pipe(Effect.provideService(FetchHttpClient.Fetch, fakeFetch));
      expect(Option.isNone(yield* check('e'.repeat(64)))).toBe(true);
      expect((yield* Effect.flip(check('d'.repeat(64)))).code).toBe('privacy_operation_persistence_unavailable');
      expect(calls).toBe(1);
    }),
  );
  suite.effect('revalidates the original integration and native receiver against the same current intake grant', () =>
    Effect.gen(function* nativeStandingIntake() {
      yield* TestClock.setTime(Date.parse(fixture.evaluatedAt));
      const caller = nativeIntakeScope(intake, { routeKey: 'customersBatch' });
      const check = (grants: readonly SourceProcessingAuthorization[], authority: OperationalScope = caller) =>
        runSourceProcessingEligibility(intake, { scope: authority, services: services(grants) }).pipe(
          Effect.map(({ result }) => result),
        );
      expect(subjectOf(yield* check([intakeAuthorization]))).toBe(assertedId);
      for (const grants of [
        [],
        [intakeAuthorization, intakeAuthorization],
        [intakeAuthorization, { ...intakeAuthorization, principals: [receiver] }],
        [
          { ...intakeAuthorization, principals: [receiver] },
          { ...intakeAuthorization, principals: fixture.authorization.principals },
        ],
        [{ ...intakeAuthorization, principals: [receiver] }],
        [{ ...intakeAuthorization, principals: fixture.authorization.principals }],
        [
          {
            ...intakeAuthorization,
            principals: [receiver, { authMethod: 'system' as const, principalId: ids.principalId }],
          },
        ],
        [
          {
            ...intakeAuthorization,
            authorizationRef: { ...intakeAuthorization.authorizationRef, tenantId: receiverId },
          },
        ],
        [{ ...intakeAuthorization, legalEntityId: receiverId }],
        [
          {
            ...intakeAuthorization,
            scopeTemplate: { ...intakeAuthorization.scopeTemplate, recipientRefs: ['party.registry'] },
          },
        ],
        [{ ...intakeAuthorization, lifecycle: 'ENDED' as const }],
      ]) {
        expect((yield* check(grants)).outcome).toBe('DENIED');
      }
      for (const unproven of [{ ...caller }, worker('symmy-integration'), delegated('symmy-integration')]) {
        expect((yield* check([intakeAuthorization], unproven)).outcome).toBe('DENIED');
      }
    }).pipe(withStandInDatabaseClock),
  );
  suite.effect('binds customer list, search and export to both principals and the signed customer source', () =>
    Effect.gen(function* customerPage() {
      yield* TestClock.setTime(Date.parse(fixture.evaluatedAt));
      const source = { ...oneSource, ...customerSource };
      const evidence = {
        consumerModuleId: 'party.registry',
        operation: 'EVIDENCE_READ',
        source,
        target: null,
      } as const;
      const party = { kind: 'PARTY', resourceId: 'party:one' };
      const profile = {
        consumerModuleId: 'commerce.customer-context',
        operation: 'customer-profile-source.read',
        partySourceReference: { occurrenceId: 'original', recordId: source.recordId, source: customerSource },
        source,
        target: { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: 'profile:one' },
      } as const;
      const grant: SourceProcessingAuthorization = {
        ...intakeAuthorization,
        grants: [
          {
            allowTargetless: true,
            consumerModuleId: 'party.registry',
            operation: 'EVIDENCE_READ',
            targetKinds: ['PARTY'],
          },
          {
            allowTargetless: false,
            consumerModuleId: 'party.registry',
            operation: 'PROFILE_EXPORT',
            targetKinds: ['PARTY'],
          },
          {
            allowTargetless: false,
            consumerModuleId: 'commerce.customer-context',
            operation: 'customer-profile-source.read',
            targetKinds: ['RETAIL_CUSTOMER_PROFILE'],
          },
        ],
      };
      const page = { routeKey: 'adminCustomers' };
      const decode = Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema);
      const first = yield* decode(evidence);
      const second = yield* decode({ ...evidence, source: { ...source, occurrenceId: 'another-occurrence' } });
      const checkPage = (authority: OperationalScope, requests: readonly SourceProcessingEligibilityRequest[]) =>
        getReadHandler(sourceProcessingEligibilitySetRead)(
          { requests },
          {
            readKey: sourceProcessingEligibilitySetRead.descriptor.readKey,
            scope: authority,
            services: services([grant]),
          },
        ).pipe(Effect.map(({ result }) => result.decisions.map(outcomeOf)));
      const singleSet = nativeIntakeScope({ requests: [first] }, page, 'party-registry');
      expect(yield* checkPage(singleSet, [first])).toEqual(['ALLOWED']);
      const batch = nativeIntakeScope({ requests: [first, second] }, page, 'party-registry');
      expect(yield* checkPage(batch, [first, second])).toEqual(['ALLOWED', 'ALLOWED']);
      expect(yield* checkPage(batch, [second, first])).toEqual(['DENIED', 'DENIED']);
      expect(yield* checkPage(batch, [first])).toEqual(['DENIED']);
      const mixed = [first, yield* decode({ ...evidence, source: { ...source, routeRef: receiverId } })];
      expect(yield* checkPage(nativeIntakeScope({ requests: mixed }, page, 'party-registry'), mixed)).toEqual([
        'ALLOWED',
        'DENIED',
      ]);
      expect(yield* checkPage(nativeIntakeScope(first, page, 'party-registry'), [first])).toEqual(['DENIED']);
      for (const [body, actor] of [
        [evidence, 'party-registry'],
        [{ ...evidence, target: party }, 'party-registry'],
        [{ ...evidence, operation: 'PROFILE_EXPORT', target: party }, 'party-registry'],
        [profile, 'commerce-customer-context'],
      ] as const) {
        const request = yield* decode(body);
        const caller = nativeIntakeScope(request, page, actor);
        const check = (authority: OperationalScope, current = grant, input = request) =>
          runSourceProcessingEligibility(input, { scope: authority, services: services([current]) }).pipe(
            Effect.map(({ result }) => result),
          );
        expect(subjectOf(yield* check(caller))).toBe(assertedId);
        expect(
          subjectOf(yield* check(nativeIntakeScope(request, page, actor, ids.principalId, 'integration.symmy-poll'))),
        ).toBe(assertedId);
        expect((yield* check(caller, intakeAuthorization)).outcome).toBe('DENIED');
        expect((yield* check(caller, { ...grant, lifecycle: 'ENDED' })).outcome).toBe('DENIED');
        expect((yield* check(caller, { ...grant, principals: [receiver] })).outcome).toBe('DENIED');
        expect((yield* check(caller, { ...grant, principals: fixture.authorization.principals })).outcome).toBe(
          'DENIED',
        );
        expect(
          (yield* check(caller, grant, yield* decode({ ...body, source: { ...source, recordId: 'client:two' } })))
            .outcome,
        ).toBe('DENIED');
        for (const wrong of [
          { ...page, routeCode: 'group' },
          { ...page, sourceRouteId: receiverId },
          { routeKey: 'adminProducts' },
        ]) {
          expect((yield* check(nativeIntakeScope(request, wrong, actor))).outcome).toBe('DENIED');
        }
      }
      const other = yield* decode({
        ...profile,
        partySourceReference: { ...profile.partySourceReference, recordId: 'client:two' },
      });
      expect(
        (yield* runSourceProcessingEligibility(other, {
          scope: nativeIntakeScope(other, page, 'commerce-customer-context'),
          services: services([grant]),
        })).result.outcome,
      ).toBe('DENIED');
    }).pipe(withStandInDatabaseClock),
  );
  suite.effect('requires a separate customer grant for both owner reads on the selected membership route', () =>
    Effect.gen(function* membershipPrerequisites() {
      yield* TestClock.setTime(Date.parse(fixture.evaluatedAt));
      const membership = { ...selectedGroup, sourceRouteId: '10000000-0000-4000-8000-000000000020' };
      const evidence = {
        consumerModuleId: 'party.registry',
        operation: 'EVIDENCE_READ',
        source: { ...oneSource, ...customerSource },
        target: null,
      } satisfies SourceProcessingEligibilityRequest;
      const profile = {
        consumerModuleId: 'commerce.customer-context',
        operation: 'customer-profile-source.read',
        partySourceReference: { occurrenceId: 'original', recordId: oneSource.recordId, source: customerSource },
        source: evidence.source,
        target: { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: 'profile:one' },
      } satisfies SourceProcessingEligibilityRequest;
      const customerGrant: SourceProcessingAuthorization = {
        ...intakeAuthorization,
        grants: [evidence, profile].map(({ consumerModuleId, operation, target }) =>
          Schema.decodeUnknownSync(SourceProcessingGrantSchema)({
            allowTargetless: target === null,
            consumerModuleId,
            operation,
            targetKinds: target === null ? [] : [target.kind],
          }),
        ),
      };
      const check = (body: SourceProcessingEligibilityRequest, actor: string, grant = customerGrant) => {
        const request = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)(body);
        return runSourceProcessingEligibility(request, {
          scope: nativeIntakeScope(request, membership, actor),
          services: services([grant]),
        }).pipe(Effect.map(({ result }) => result));
      };
      for (const [body, actor] of [
        [evidence, 'party-registry'],
        [profile, 'commerce-customer-context'],
      ] as const) {
        expect(subjectOf(yield* check(body, actor))).toBe(assertedId);
        expect((yield* check(body, 'symmy-integration')).outcome).toBe('DENIED');
        expect((yield* check(body, actor, intakeAuthorization)).outcome).toBe('DENIED');
        expect((yield* check(body, actor, { ...customerGrant, principals: [receiver] })).outcome).toBe('DENIED');
        expect(
          (yield* check({ ...body, source: { ...body.source, routeRef: membership.sourceRouteId } }, actor)).outcome,
        ).toBe('DENIED');
      }
      const other = { ...profile.partySourceReference, recordId: 'client:two' };
      expect((yield* check({ ...profile, partySourceReference: other }, 'commerce-customer-context')).outcome).toBe(
        'DENIED',
      );
      expect((yield* check(intake, 'symmy-integration', intakeAuthorization)).outcome).toBe('DENIED');
      // As a set, Party's evidence before a target is granted as each is alone; a target needs its individual proof.
      const checkSet = (
        carrier: typeof membership | { readonly routeKey: string },
        actor: string,
        bodies: unknown[],
      ) => {
        const requests = bodies.map((body) => Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)(body));
        return getReadHandler(sourceProcessingEligibilitySetRead)(
          { requests },
          {
            readKey: sourceProcessingEligibilitySetRead.descriptor.readKey,
            scope: nativeIntakeScope({ requests }, carrier, actor),
            services: services([customerGrant]),
          },
        ).pipe(Effect.map(({ result }) => result.decisions.map(outcomeOf)));
      };
      const unknownCustomer = { ...evidence, source: { ...evidence.source, recordId: 'client:unknown' } };
      const second = { ...evidence, source: { ...evidence.source, recordId: 'client:two' } };
      for (const carrier of [membership, { routeKey: 'customersBatch' }]) {
        expect(yield* checkSet(carrier, 'party-registry', [evidence, unknownCustomer, second])).toEqual([
          'ALLOWED',
          'DENIED',
          'ALLOWED',
        ]);
        expect(yield* checkSet(carrier, 'commerce-customer-context', [evidence])).toEqual(['DENIED']);
        for (const [actor, body] of [
          ['party-registry', { ...evidence, target: { kind: 'PARTY', resourceId: 'party:one' } }],
          ['commerce-customer-context', profile],
        ] as const) {
          expect((yield* checkSet(carrier, actor, [body]).pipe(Effect.flip)).code).toBe('read_handler_unavailable');
        }
      }
    }).pipe(withStandInDatabaseClock),
  );
  suite.effect(
    'distinguishes selected CUSTOMER records, described children and profile memberships from their group selector',
    () =>
      Effect.gen(function* selectedIntake() {
        yield* TestClock.setTime(Date.parse(fixture.evaluatedAt));
        const check = (
          request: SourceProcessingEligibilityRequest,
          current = services([intakeAuthorization]),
          caller = nativeIntakeScope(request),
        ) =>
          runSourceProcessingEligibility(request, { scope: caller, services: current }).pipe(
            Effect.map(({ result }) => result),
          );
        expect(subjectOf(yield* check(intake))).toBe(assertedId);
        expect(
          (yield* check(
            intake,
            services([intakeAuthorization]),
            nativeIntakeScope(intake, { routeKey: selectedGroup.routeKey }),
          )).outcome,
        ).toBe('DENIED');
        const decode = Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema);
        const membership = yield* decode({
          ...intake,
          source: { ...intake.source, recordType: 'CUSTOMER_GROUP_MEMBERSHIP' },
          target: { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: 'profile:one' },
        });
        const contact = yield* decode({
          ...intake,
          describedSubjectSource: { ...customerSource, recordId: 'client:one' },
          source: { ...intake.source, recordId: 'contact:one' },
          target: { kind: 'PARTY_CONTACT_POINT', resourceId: 'contact-point:one' },
        });
        const address = yield* decode({
          ...contact,
          source: { ...intake.source, recordId: 'address:one' },
          target: { kind: 'RETAIL_CUSTOMER_PROFILE', resourceId: 'profile:one' },
        });
        const preparation = {
          bindingCommitment: 'b'.repeat(64),
          invocationId: ids.principalId,
          preparationId: receiverId,
        };
        for (const child of [membership, contact, address]) {
          const grant = {
            ...intakeAuthorization,
            source: {
              ...intakeAuthorization.source,
              recordTypes: [child === membership ? 'CUSTOMER_GROUP_MEMBERSHIP' : 'CUSTOMER'],
            },
          };
          const current: SourceProcessingEligibilityServices = {
            ...services([grant]),
            resolveSubject: () =>
              Effect.succeed(Option.some({ admittedAs: 'CHILD' as const, otherSubjectIds: [], subjectId: assertedId })),
          };
          const prepared = yield* decode({ ...child, preparation });
          expect(subjectOf(yield* check(child, current))).toBe(assertedId);
          expect(subjectOf(yield* check(prepared, current))).toBe(assertedId);
          expect(
            (yield* check(child, {
              ...current,
              resolveSubject: () =>
                Effect.succeed(
                  Option.some({ admittedAs: 'SUBJECT' as const, otherSubjectIds: [], subjectId: assertedId }),
                ),
            })).outcome,
          ).toBe('DENIED');
          expect((yield* check(prepared, current, nativeIntakeScope(child))).outcome).toBe('DENIED');
          expect(
            (yield* check(child, { ...current, resolveSubject: () => Effect.succeed(Option.none()) })).outcome,
          ).toBe('DENIED');
          expect((yield* check(child, { ...current, subjectExists: () => Effect.succeed(false) })).outcome).toBe(
            'DENIED',
          );
          expect(
            (yield* check(child, { ...current, authorizations: () => Effect.succeed([{ ...grant, grants: [] }]) }))
              .outcome,
          ).toBe('DENIED');
        }
        for (const wrong of [
          yield* decode({ ...membership, target: null }),
          yield* decode({ ...membership, describedSubjectSource: contact.describedSubjectSource }),
          yield* decode({
            ...contact,
            describedSubjectSource: { ...contact.describedSubjectSource, recordType: 'CUSTOMER_GROUP' },
          }),
          yield* decode({ ...intake, source: { ...intake.source, recordType: 'PRICE_GROUP' } }),
        ]) {
          expect(
            (yield* check(wrong, { ...services(), authorizations: () => Effect.die('invalid carrier reached policy') }))
              .outcome,
          ).toBe('DENIED');
        }
        expect(
          (yield* check(
            membership,
            { ...services(), authorizations: () => Effect.die('membership reached the wrong route') },
            nativeIntakeScope(membership, { routeKey: 'customersBatch' }),
          )).outcome,
        ).toBe('DENIED');
      }).pipe(withStandInDatabaseClock),
  );
  suite.effect(
    'requires the exact original API context and current owner proof for a selected organization customer',
    () =>
      Effect.gen(function* selectedOrganization() {
        const company = makeSourceProcessingFixture({ ...ids, authMethod: 'api_key' });
        const authority = company.context.applicabilityAuthority;
        const organizationScope = {
          ...company.context.intendedScope,
          operation: intake.operation,
          recipientRefs: [intake.consumerModuleId],
        };
        const applicabilityScope = {
          ...authority.scope,
          facts: authority.scope.facts.map((fact) =>
            fact.dimension === 'RECIPIENT' ? { ...fact, value: intake.consumerModuleId } : fact,
          ),
          operation: intake.operation,
        };
        const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
          ...company.policy,
          scopeKey: company.policy.scopeKey.replace(/:CREATE$/u, `:${intake.operation}`),
        });
        const decision = resolvePrivacyApplicability({
          authority: authority.authority,
          authorityEvidenceRefs: authority.evidenceRefs,
          authorityReceiptRef: authority.receiptRef,
          evaluatedAt: company.from,
          policies: [policy],
          proposedActivity: true,
          scope: applicabilityScope,
        });
        yield* TestClock.setTime(Date.parse(company.evaluatedAt));
        for (const organizationBusinessUse of [
          'COMPANY_NAME',
          'COMPANY_ICO',
          'PRICE_GROUP_ASSIGNMENT',
          'GROUP_MEMBERSHIP',
        ]) {
          const target = {
            kind: organizationBusinessUse === 'COMPANY_NAME' ? 'PARTY' : 'COUNTERPARTY_PURCHASING_PROFILE',
            resourceId: 'target:one',
          };
          const request = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
            ...intake,
            organizationBusinessUse,
            target,
          });
          const exact = {
            ...company.context,
            applicabilityAuthority: { ...authority, scope: applicabilityScope },
            intendedScope: organizationScope,
            request,
            resourceRefs: [target.resourceId],
          };
          const ordinary = services();
          const current: SourceProcessingEligibilityServices = {
            ...ordinary,
            authorizations: () => Effect.die('A personal grant cannot authorize a business use'),
            contexts: [exact],
            purposes: { get: () => Effect.succeed(Option.some(company.purpose)) },
            repository: {
              ...ordinary.repository,
              listApplicabilityDecisions: () => Effect.succeed([decision]),
              listApplicabilityPolicies: () => Effect.succeed([policy]),
              resolveEligibilityInputs: () =>
                Effect.succeed({
                  authoritativeReferences: [],
                  input: { ...trustedInputs(organizationScope), applicability: decision, applicabilityScope },
                  policyRevisions: [],
                }),
            },
          };
          const check = (ports: SourceProcessingEligibilityServices) =>
            runSourceProcessingEligibility(request, { scope: nativeIntakeScope(request), services: ports }).pipe(
              Effect.map(({ result }) => result.outcome),
            );
          expect(yield* check(current)).toBe('ALLOWED');
          expect(yield* check({ ...current, subjectExists: () => Effect.succeed(false) })).toBe('DENIED');
          for (const contexts of [
            [],
            [exact, exact],
            [{ ...exact, authMethod: 'system', principalId: receiverId }],
            [{ ...exact, principalId: receiverId }],
            [
              {
                ...exact,
                request: { ...request, source: { ...oneSource, ...customerSource, recordType: 'CUSTOMER_GROUP' } },
              },
            ],
          ]) {
            expect(yield* check({ ...current, contexts })).toBe('DENIED');
          }
        }
      }).pipe(withStandInDatabaseClock),
  );
  suite.effect('checks both verified owner transports, rejecting ambiguous, missing or wrong provenance', () =>
    Effect.gen(function* callerCases() {
      for (const [consumer, app, other] of [
        ['party.registry', 'party-registry', 'commerce-customer-context'],
        ['commerce.customer-context', 'commerce-customer-context', 'party-registry'],
      ] as const) {
        const request = { ...fixture.request, consumerModuleId: consumer };
        const authorization = {
          ...fixture.authorization,
          grants: fixture.authorization.grants.map((grant) => ({ ...grant, consumerModuleId: consumer })),
          principals: [
            ...fixture.authorization.principals,
            { authMethod: 'system' as const, principalId: ids.principalId },
          ],
        };
        for (const [caller, allowed] of [
          [delegated(app), true],
          [worker(app), true],
          [delegated(other), false],
          [worker(other), false],
          [scope, false],
          [{ ...scope, authMethod: 'system' as const }, false],
        ] as const) {
          expect(
            (yield* evaluateSourceProcessingEligibility(
              request,
              caller,
              services([authorization]),
              fixture.evaluatedAt,
            )).outcome,
            `${consumer} ${caller.authMethod} ${allowed}`,
          ).toBe(allowed ? 'ALLOWED' : 'DENIED');
        }
      }
    }),
  );
  suite.effect('expires with its sole controller while the purpose, policy, basis and grant remain active', () =>
    Effect.gen(function* expired() {
      const s = services();
      const at = fixture.evaluatedAt;
      const c = { ...fixture.controller, effectiveTo: Option.some(at) };
      for (const assignments of [
        [c],
        [
          fixture.controller,
          {
            ...fixture.controller,
            assignmentRef: { ...fixture.controller.assignmentRef, resourceId: ids.principalId },
          },
        ],
      ]) {
        expect(
          (yield* run({
            ...s,
            repository: { ...s.repository, listResponsibilities: () => Effect.succeed(assignments) },
          })).outcome,
        ).toBe('DENIED');
      }
    }),
  );
  suite.effect('admits two customers sent under two idempotency keys with one authorization and no setting', () =>
    Effect.gen(function* twoCustomers() {
      const first = yield* run(services(), fixture.requestFor('client:one', 'occurrence:key-one:customer-0'));
      const second = yield* run(services(), fixture.requestFor('client:two', 'occurrence:key-two:customer-0'));
      expect(first.outcome).toBe('ALLOWED');
      expect(second.outcome).toBe('ALLOWED');
      expect(subjectOf(first)).toBe(admitted.get('client:one'));
      expect(subjectOf(second)).toBe(admitted.get('client:two'));
      expect(first).toMatchObject({
        authorityIncarnation: fixture.authorization.authorizationRef.resourceId,
        authorityRevision: '1',
      });
    }),
  );
  suite.effect('keeps a replay of the same occurrence stable', () =>
    Effect.gen(function* replay() {
      const request = fixture.requestFor('client:one', 'occurrence:replayed');
      const original = yield* run(services(), request);
      const replayed = yield* run(services(), request);
      expect(original.outcome).toBe('ALLOWED');
      expect(replayed).toEqual(original);
    }),
  );
  suite.effect('denies a wrong route, an unlisted record kind, issuer or principal before resolving any subject', () =>
    Effect.gen(function* wrongRoute() {
      const strict = {
        ...services(),
        resolveSubject: () => Effect.die('A request outside the authorization must not resolve a subject'),
      };
      for (const source of [
        { ...oneSource, routeRef: 'route:other' },
        { ...oneSource, recordType: 'supplier' },
        { ...oneSource, issuer: 'internal:other' },
      ]) {
        expect(yield* run(strict, { ...fixture.request, source })).toMatchObject({
          outcome: 'DENIED',
          reason: 'AUTHORITY_NOT_CURRENT',
        });
      }
      expect(yield* run(strict, { ...fixture.request, operation: 'MATCH' })).toMatchObject({ outcome: 'DENIED' });
      expect(
        yield* evaluateSourceProcessingEligibility(
          fixture.request,
          trustVerifiedGatewayPrincipalContext(
            { ...scope, principalId: '10000000-0000-4000-8000-000000000099' },
            'a'.repeat(64),
            undefined,
            { appId: 'party-registry', buildMarker: 'fixture', principalId: '10000000-0000-4000-8000-000000000099' },
          ),
          strict,
          fixture.evaluatedAt,
        ),
      ).toMatchObject({ outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' });
    }),
  );
  suite.effect('denies every request once the authorization has ended', () =>
    run(services([fixture.ended])).pipe(
      Effect.map((result) => expect(result).toMatchObject({ outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' })),
    ),
  );
  suite.effect('denies a source record the route never admitted and a native request without a route', () =>
    Effect.gen(function* unadmitted() {
      expect((yield* run(services(), fixture.requestFor('client:unknown', 'occurrence:one'))).outcome).toBe('DENIED');
      expect(
        (yield* run(services(), { ...fixture.request, source: null, target: { kind: 'PARTY', resourceId: 'p' } }))
          .outcome,
      ).toBe('DENIED');
    }),
  );
  suite.effect('blocks the protected material of one subject without touching another customer', () =>
    Effect.gen(function* protectedSubject() {
      const protectedId = admitted.get('client:one') ?? '';
      const protectedServices: SourceProcessingEligibilityServices = {
        ...services(),
        protections: (subjectRef) =>
          Effect.succeed({
            items: subjectRef === protectedId ? [protectionFor(protectedId, [protectedId])] : [],
            sourceSubjectRefs: [subjectRef],
          }),
      };
      expect(yield* run(protectedServices, fixture.requestFor('client:one', 'occurrence:later'))).toMatchObject({
        outcome: 'DENIED',
        reason: 'PROTECTED_MATERIAL',
      });
      expect((yield* run(protectedServices, fixture.requestFor('client:two', 'occurrence:later'))).outcome).toBe(
        'ALLOWED',
      );
    }),
  );
  suite.effect(
    'denies missing legal basis, an active restriction and a changed policy under an active authorization',
    () =>
      Effect.gen(function* governance() {
        expect(
          (yield* run(services(undefined, (intended) => ({ ...trustedInputs(intended), legalBasis: null })))).outcome,
        ).toBe('DENIED');
        expect(
          (yield* run(
            services(undefined, (intended) => ({
              ...trustedInputs(intended),
              restriction: {
                currentness,
                restrictionRef: 'fixture:restriction:active',
                scope: intended,
                status: 'ACTIVE',
              },
            })),
          )).outcome,
        ).toBe('DENIED');
        const noPolicy = services();
        expect(
          (yield* run({
            ...noPolicy,
            repository: { ...noPolicy.repository, listApplicabilityPolicies: () => Effect.succeed([]) },
          })).outcome,
        ).toBe('DENIED');
      }),
  );
  suite.effect('admits the Retail profile Party only through the granted current source person admission', () =>
    Effect.gen(function* profileCreation() {
      const partySourceReference = {
        occurrenceId: 'party-create:one',
        recordId: 'client:one',
        source: fixture.route,
      };
      const grant = yield* Schema.decodeUnknownEffect(SourceProcessingGrantSchema)({
        allowTargetless: false,
        consumerModuleId: 'commerce.customer-context',
        operation: 'PROFILE_CREATE',
        targetAdmission: 'CURRENT_SOURCE_PERSON',
        targetKinds: ['PARTY'],
      });
      const authorization = { ...fixture.authorization, grants: [...fixture.authorization.grants, grant] };
      const request: SourceProcessingEligibilityRequest = {
        consumerModuleId: 'commerce.customer-context',
        operation: 'PROFILE_CREATE',
        partySourceReference,
        source: fixture.request.source,
        target: { kind: 'PARTY', resourceId: '20000000-0000-4000-8000-000000000025' },
      };
      const observed: unknown[] = [];
      const profileServices: SourceProcessingEligibilityServices = {
        ...services([authorization]),
        subjectExists: (_subject, _request, mode) => Effect.sync(() => observed.push(mode)).pipe(Effect.as(true)),
      };
      expect((yield* run(profileServices, request)).outcome).toBe('ALLOWED');
      expect(observed).toEqual(['CURRENT_SOURCE_PERSON']);
      expect((yield* run(services(), request)).outcome).toBe('DENIED');
      expect(
        (yield* run(profileServices, {
          ...request,
          partySourceReference: { ...partySourceReference, source: { ...fixture.route, routeRef: 'route:other' } },
        })).outcome,
      ).toBe('DENIED');
    }),
  );
  suite.effect('binds a recovery hash to the decoded native request and rejects extra control fields', () =>
    Effect.gen(function* normalizedRecoveryInput() {
      const decode = Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema, {
        onExcessProperty: 'error',
      });
      const decodedInput = yield* decode(fixture.request);
      expect(computeCanonicalValueHash(decodedInput)).not.toBe(computeCanonicalValueHash({ payload: decodedInput }));
      const rejected = yield* decode({ ...fixture.request, principalId: ids.principalId }).pipe(Effect.result);
      expect(Result.isFailure(rejected)).toBe(true);
    }),
  );
  it('never infers consent and keeps child records on their subject route', () => {
    const decodeCreate = Schema.decodeUnknownResult(CreateSourceProcessingAuthorizationPayloadSchema);
    const decodeSet = Schema.decodeUnknownResult(AdmitSourceProcessingSubjectsPayloadSchema);
    const decodeAdmit = (item: (typeof AdmitSourceProcessingSubjectsPayloadSchema.Encoded)['items'][number]) =>
      decodeSet({ items: [item] });
    const { recordType, ...route } = fixture.route;
    const payload = {
      applicabilityDecisionId: 'decision:one',
      authorizationId: '10000000-0000-4000-8000-000000000030',
      dataCategoryRefs: ['party:name'],
      grants: fixture.authorization.grants,
      legalBasis: {
        assignmentId: '10000000-0000-4000-8000-000000000031',
        basis: 'CONTRACT',
        basisVersion: 'v1',
        evidenceRefs: ['contract:symmy-integration'],
        policyRef: 'source:internal-test',
        policyVersion: '1',
        reason: 'Contract with the ERP customer',
      },
      principals: fixture.authorization.principals,
      proposedActivity: true,
      purposeRef: fixture.purpose.purposeRef,
      purposeVersionId: '10000000-0000-4000-8000-000000000011',
      responsibilityAssignmentRefs: fixture.authorization.responsibilityAssignmentRefs,
      source: { ...route, recordTypes: [recordType] },
    };
    expect(Result.isSuccess(decodeCreate(payload))).toBe(true);
    expect(
      Result.isFailure(decodeCreate({ ...payload, legalBasis: { ...payload.legalBasis, basis: 'CONSENT' } })),
    ).toBe(true);
    const customer = { ...fixture.route, recordId: 'client:one' };
    expect(
      Result.isSuccess(decodeAdmit({ childSources: [{ ...customer, recordId: 'contact:one' }], source: customer })),
    ).toBe(true);
    expect(
      Result.isFailure(
        decodeAdmit({
          childSources: [{ ...customer, recordId: 'contact:one', routeRef: 'route:other' }],
          source: customer,
        }),
      ),
    ).toBe(true);
    expect(Result.isFailure(decodeAdmit({ childSources: [customer], source: customer }))).toBe(true);
  });
  it('never uses the company ICO applicability marker as permission for personal processing', () => {
    const outcome = evaluatePrivacyEligibility({
      ...trustedInputs(intendedScope),
      applicability: {
        ...fixture.decision,
        nonPersonalApplicability: {
          allowedFields: ['normalizedValue'],
          fieldContractVersion: 'party.registry.organization-ico-business-fields.v1',
          holdBehavior: 'NO_ACTIVE_SCOPE_HOLD',
          kind: 'ORGANIZATION_ICO_ONLY',
        },
      },
    });
    expect(outcome.outcome).not.toBe('ALLOWED');
  });

  it('never uses an accepted organization business source classification as personal processing permission', () => {
    const outcome = evaluatePrivacyEligibility({
      ...trustedInputs(intendedScope),
      applicability: {
        ...fixture.decision,
        nonPersonalApplicability: {
          allowedFields: ['candidate.businessName'],
          classification: 'SOURCE_ASSERTED_ORGANIZATION',
          consumerModuleId: 'party.registry',
          holdBehavior: 'NO_ACTIVE_SCOPE_HOLD',
          kind: 'ORGANIZATION_BUSINESS_ONLY',
          operation: 'CREATE',
          projectionVersion: 'party.registry.organization-business-source-fields.v1',
        },
      },
    });
    expect(outcome.outcome).not.toBe('ALLOWED');
  });

  suite.effect(
    'keeps source subjects truthful and exact without Party identity or anonymous-session substitution',
    () =>
      Effect.gen(function* test() {
        const record = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)({
          createdAt: fixture.from,
          subject: { kind: 'SOURCE_ASSERTED', source: fixture.request.source },
          subjectRef: subjectRefOne,
          updatedAt: fixture.from,
        });
        expect(sourceSubjectMatchesRequest(record, fixture.request)).toBe(true);
        expect(
          sourceSubjectMatchesRequest(record, {
            ...fixture.request,
            source: { ...oneSource, recordId: 'other' },
          }),
        ).toBe(false);
        expect(
          sourceSubjectMatchesRequest(record, {
            ...fixture.request,
            target: { kind: 'PARTY', resourceId: 'party:other' },
          }),
        ).toBe(false);
        const wire = { subject: record.subject, subjectRef: record.subjectRef };
        const decoded = yield* Schema.decodeUnknownEffect(CreatePrivacySubjectPayloadSchema)(wire);
        expect(yield* Schema.encodeEffect(CreatePrivacySubjectPayloadSchema)(decoded)).toEqual(wire);
        const anonymous = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)({
          ...record,
          subject: {
            anonymousContext: {
              addressability: 'SESSION',
              contextRef: 'session:actual',
              createdAt: fixture.from,
              expiresAt: fixture.until,
              kind: 'ANONYMOUS_PRIVACY_CONTEXT',
              provenance: { method: 'SESSION', source: 'test' },
            },
            kind: 'ANONYMOUS',
          },
        });
        expect(sourceSubjectMatchesRequest(anonymous, fixture.request)).toBe(false);
      }),
  );
  it('binds Party inventory to the actual Data Subject Party reference', () => {
    const record = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
      createdAt: fixture.from,
      subject: {
        kind: 'DATA_SUBJECT',
        partyRef: {
          moduleId: 'party.registry',
          resourceId: '20000000-0000-4000-8000-000000000001',
          resourceType: 'party.registry.party',
          tenantId: ids.tenantId,
        },
      },
      subjectRef: subjectRefOne,
      updatedAt: fixture.from,
    });
    const request: SourceProcessingEligibilityRequest = {
      ...fixture.request,
      source: null,
      target: { kind: 'PARTY', resourceId: '20000000-0000-4000-8000-000000000001' },
    };
    expect(sourceSubjectMatchesRequest(record, request)).toBe(true);
    expect(
      sourceSubjectMatchesRequest(record, {
        ...request,
        target: { kind: 'PARTY', resourceId: '20000000-0000-4000-8000-000000000002' },
      }),
    ).toBe(false);
  });
  it('does not let an independently enrolled intake source claim a concrete personal target', () => {
    const source = { ...oneSource, recordId: 'fixture:independently-enrolled-alias' };
    const alias = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
      createdAt: fixture.from,
      subject: { kind: 'SOURCE_ASSERTED', source },
      subjectRef: subjectRefOne,
      updatedAt: fixture.from,
    });
    const request = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
      consumerModuleId: 'integration.symmy',
      operation: 'CUSTOMER_SOURCE_INTAKE',
      source,
      target: null,
    });
    expect(sourceSubjectMatchesRequest(alias, request)).toBe(true);
    for (const kind of [
      'RETAIL_CUSTOMER_PROFILE',
      'COUNTERPARTY_PURCHASING_PROFILE',
      'PARTY_CONTACT_POINT',
      'COUNTERPARTY',
    ] as const) {
      expect(sourceSubjectMatchesRequest(alias, { ...request, target: { kind, resourceId: 'existing-target' } })).toBe(
        false,
      );
    }
  });
  it('lets an admitted child record stand for its subject and nothing else', () => {
    const record = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
      createdAt: fixture.from,
      subject: { kind: 'SOURCE_ASSERTED', source: { ...fixture.route, recordId: 'client:one' } },
      subjectRef: {
        moduleId: 'privacy.core',
        resourceId: admitted.get('client:one'),
        resourceType: 'privacy.core.privacy-subject',
        tenantId: ids.tenantId,
      },
      updatedAt: fixture.from,
    });
    const contact = fixture.requestFor('contact:one', 'occurrence:contact');
    expect(sourceSubjectMatchesRequest(record, contact)).toBe(false);
    expect(sourceSubjectMatchesRequest(record, contact, undefined, 'CHILD')).toBe(true);
  });

  describe('one person behind two subject references', () => {
    suite.effect('keeps a restriction recorded for the asserted source after the person is reconciled', () =>
      Effect.gen(function* acrossReferences() {
        const recordedBeforeReconciliation = [restrictionFor(fixture.authorization, assertedId)];
        // A targeted export resolves the reconciled Data Subject; a targetless use still resolves the asserted source.
        expect(yield* run(person(reconciledId, assertedId, recordedBeforeReconciliation))).toMatchObject({
          outcome: 'DENIED',
          reason: 'PROCESSING_NOT_ALLOWED',
        });
        expect((yield* run(person(assertedId, reconciledId, recordedBeforeReconciliation))).outcome).toBe('DENIED');
        // The reverse: recorded for the reconciled Data Subject, read by a use that resolves the asserted source.
        expect(
          (yield* run(person(assertedId, reconciledId, [restrictionFor(fixture.authorization, reconciledId)]))).outcome,
        ).toBe('DENIED');
        // Another person's restriction governs nobody else.
        expect(
          (yield* run(
            person(reconciledId, assertedId, [restrictionFor(fixture.authorization, admitted.get('client:two') ?? '')]),
          )).outcome,
        ).toBe('ALLOWED');
      }),
    );
    suite.effect('keeps an exact-use restriction on the proven person without the old source configuration', () =>
      Effect.gen(function* exactUseCutover() {
        const restriction = restrictionFor(fixture.authorization, assertedId);
        const exactScope = {
          ...restriction.scope,
          dataCategoryRefs: ['previous:customer-name'],
          operation: fixture.request.operation,
          processingScopeRef: { ...restriction.scope.processingScopeRef, scopeId: 'previous:exact' },
          purposeRef: 'previous:purpose',
          purposeVersionId: 'previous:purpose-version',
          recipientRefs: ['previous:customer-registry'],
        };
        const result = (priorScope: IntendedProcessingScope) =>
          run(person(reconciledId, assertedId, [{ ...restriction, scope: priorScope }]));
        expect(yield* result(exactScope)).toMatchObject({ outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' });
        for (const unrelated of [
          { ...exactScope, controllerRef: 'controller:independent' },
          { ...exactScope, operation: 'READ' },
          { ...exactScope, subjectRef: refOf(admitted.get('client:two') ?? '') },
        ]) {
          expect((yield* result(unrelated)).outcome).toBe('ALLOWED');
        }
      }),
    );
    it('treats different timestamp spellings as one instant, not a later release', () => {
      const at = '2026-11-07T10:00:00.000Z';
      const active = restrictionFor(fixture.authorization, assertedId);
      const record = (status: PrivacyProcessingIntervention['status'], observedAt: string) => ({
        ...active,
        currentness: { ...currentness, observedAt },
        status,
      });
      const restriction = record('ACTIVE', at);
      const concurrent = record('RESOLVED', '2026-11-07T10:00:00Z');
      for (const rows of [
        [restriction, concurrent],
        [concurrent, restriction],
      ]) {
        expect(currentProcessingIntervention(rows, 'RESTRICTION', active.scope, at)).toMatchObject({
          currentness: { authoritative: false, revision: 'conflict' },
          status: 'ACTIVE',
        });
      }
      const later = '2026-11-07T10:00:00.000001Z';
      const rows = [record('RESOLVED', later), record('ACTIVE', '2026-11-07T10:00:00Z')];
      expect(currentProcessingIntervention(rows, 'RESTRICTION', active.scope, at).status).toBe('ACTIVE');
      expect(currentProcessingIntervention(rows, 'RESTRICTION', active.scope, later).status).toBe('RESOLVED');
    });
    suite.effect('never clears a predecessor restriction with an expired resolution', () =>
      Effect.gen(function* expiredResolution() {
        const history = [fixture.ended, renewed.authorization];
        const restriction = restrictionFor(fixture.authorization, assertedId);
        const resolved: PrivacyProcessingIntervention = { ...restriction, status: 'RESOLVED' };
        // A current resolution clears the predecessor; at its exact expiry it is stale, not an absent restriction.
        expect((yield* run(person(reconciledId, assertedId, [resolved], renewed, history))).outcome).toBe('ALLOWED');
        for (const validUntil of [fixture.from, fixture.evaluatedAt]) {
          const expired = { ...resolved, currentness: { ...resolved.currentness, validUntil } };
          expect((yield* run(person(reconciledId, assertedId, [expired], renewed, history))).outcome).toBe('DENIED');
        }
      }),
    );
    suite.effect('keeps that restriction after the route authorization is renewed', () =>
      Effect.gen(function* acrossRenewal() {
        const history = [fixture.ended, renewed.authorization];
        const recordedUnderEndedGrant = [restrictionFor(fixture.authorization, assertedId)];
        for (const [selected, other] of [
          [reconciledId, assertedId],
          [assertedId, reconciledId],
        ] as const) {
          expect(
            yield* run(person(selected, other, recordedUnderEndedGrant, renewed, history)),
            `renewed grant, use resolved to ${selected}`,
          ).toMatchObject({ outcome: 'DENIED', reason: 'PROCESSING_NOT_ALLOWED' });
        }
        expect((yield* run(person(reconciledId, assertedId, [], renewed, history))).outcome).toBe('ALLOWED');
      }),
    );
  });

  suite.effect('keeps a canonical organization business intent on its exact context, whatever the route grants', () =>
    Effect.gen(function* organizationIntent() {
      const company = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
        consumerModuleId: 'integration.symmy',
        operation: 'CUSTOMER_SOURCE_INTAKE',
        organizationBusinessUse: 'COMPANY_NAME',
        source: oneSource,
        target: { kind: 'PARTY', resourceId: '20000000-0000-4000-8000-000000000025' },
      });
      let exactContextsRead = 0;
      const exactOnly: SourceProcessingEligibilityServices = {
        ...services(),
        authorizations: () => Effect.die('An organization business intent never consults the route authorization'),
        get contexts() {
          exactContextsRead += 1;
          return [];
        },
        resolveSubject: () => Effect.die('An organization business intent never resolves an admitted subject'),
      };
      expect(
        yield* evaluateSourceProcessingEligibility(
          company,
          delegated('symmy-integration'),
          exactOnly,
          fixture.evaluatedAt,
        ),
      ).toMatchObject({ outcome: 'DENIED', reason: 'AUTHORITY_NOT_CURRENT' });
      // Every request reads the caller's contexts once for the native organization authority; only an organization
      // business intent then also matches its exact context.
      expect(exactContextsRead).toBe(2);
      // The same signed personal intake is governed by the route and never by an exact context.
      const { organizationBusinessUse: _use, ...personal } = company;
      let personalContextsRead = 0;
      const routeOnly: SourceProcessingEligibilityServices = {
        ...services(),
        get contexts() {
          personalContextsRead += 1;
          return [];
        },
      };
      expect(
        (yield* evaluateSourceProcessingEligibility(
          personal,
          delegated('symmy-integration'),
          routeOnly,
          fixture.evaluatedAt,
        )).outcome,
      ).toBe('DENIED');
      expect(personalContextsRead).toBe(1);
    }),
  );
  it('lets a first-contact customer name its own contact point, and only through its admission', () => {
    const customer = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
      createdAt: fixture.from,
      subject: { kind: 'SOURCE_ASSERTED', source: { ...fixture.route, recordId: 'client:one' } },
      subjectRef: subjectRefOne,
      updatedAt: fixture.from,
    });
    const contactUse = Schema.decodeUnknownSync(SourceProcessingEligibilityRequestSchema)({
      consumerModuleId: 'integration.symmy',
      describedSubjectSource: { ...fixture.route, recordId: 'client:one' },
      operation: 'CUSTOMER_SOURCE_INTAKE',
      source: { ...oneSource, recordId: 'contact:one' },
      target: { kind: 'PARTY_CONTACT_POINT', resourceId: '20000000-0000-4000-8000-000000000031' },
    });
    // No reconciled Data Subject exists yet: the admitted customer is the subject and Party proves the contact point.
    expect(sourceSubjectMatchesRequest(customer, contactUse, undefined, 'CHILD')).toBe(true);
    expect(sourceSubjectMatchesRequest(customer, contactUse)).toBe(false);
  });
  it('accepts the described customer record only from a personal Symmy intake of the same route', () => {
    const decode = Schema.decodeUnknownResult(SourceProcessingEligibilityRequestSchema);
    const customer = { ...fixture.route, recordId: 'client:one' };
    const contactUse = {
      consumerModuleId: 'integration.symmy',
      describedSubjectSource: customer,
      operation: 'CUSTOMER_SOURCE_INTAKE',
      source: { ...oneSource, recordId: 'contact:one' },
      target: null,
    };
    expect(Result.isSuccess(decode(contactUse))).toBe(true);
    for (const refused of [
      { ...contactUse, describedSubjectSource: { ...customer, routeRef: 'route:other' } },
      { ...contactUse, describedSubjectSource: { ...customer, recordId: 'contact:one' } },
      { ...contactUse, consumerModuleId: 'party.registry', operation: 'CREATE' },
      {
        ...contactUse,
        organizationBusinessUse: 'COMPANY_NAME',
        target: { kind: 'PARTY', resourceId: '20000000-0000-4000-8000-000000000025' },
      },
    ]) {
      expect(Result.isFailure(decode(refused))).toBe(true);
    }
  });
});
