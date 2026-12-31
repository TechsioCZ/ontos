import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { Effect, Layer, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ConsentDecisionSchema } from '../../shared/domain/privacy-consent-decision.ts';
import {
  ConsentSelfServiceRequestSchema,
  resolveAndAuthorizeConsentSelfService,
} from '../../shared/domain/privacy-consent-self-service.ts';
import type { ConsentSelfServiceRequest } from '../../shared/domain/privacy-consent-self-service.ts';
import { PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import type { PrivacySubjectRecord } from '../../shared/domain/privacy-subject.ts';
import {
  CommerceCustomerContextConsentWithdrawalService,
  CommerceCustomerContextConsentWithdrawalServiceLive,
} from '../../src/integrations/commerce-customer-context/commerce-customer-context-consent-withdrawal.service.ts';
import {
  PrivacySubjectPartyCredentials,
  PrivacySubjectPartyOwnerLive,
} from '../../src/persistence/privacy-subject-party-owner.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const now = '2026-10-20T12:00:00.000Z';
const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '10000000-0000-4000-8000-000000000002';
const legalEntityId = '10000000-0000-4000-8000-000000000003';
const scope: OperationalScope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000004',
    authContextRef: 'staff:profile-consent-test',
    authenticationNamespaceId: 'staff',
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'profile-consent-unit',
};
const partyRef = {
  moduleId: 'party.registry',
  resourceId: '20000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party',
  tenantId,
};
const profileRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'profile:original',
  resourceType: 'commerce.customer-context.retail-customer-profile',
  tenantId,
};
const sellingLegalEntityRef = {
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
};
const bindingRef = {
  moduleId: 'commerce.customer-context',
  resourceId: 'binding:original',
  resourceType: 'commerce.customer-context.retail-portal-profile-binding',
  tenantId,
};
const subject = Schema.decodeUnknownSync(PrivacySubjectRecordSchema)({
  createdAt: now,
  subject: { kind: 'DATA_SUBJECT', partyRef },
  subjectRef: {
    moduleId: 'privacy.core',
    resourceId: 'subject:original',
    resourceType: 'privacy.core.privacy-subject',
    tenantId,
  },
  updatedAt: now,
});
const grant = Schema.decodeUnknownSync(ConsentDecisionSchema)({
  actorEvidence: null,
  decision: 'GRANTED',
  decisionId: 'grant:original',
  effectiveAt: now,
  flowEvidenceRefs: ['flow:original'],
  noticeEvidenceRefs: ['notice:original'],
  provenanceRefs: ['provenance:original'],
  recordedAt: now,
  scope: {
    controllerRef: 'controller:original',
    materialDimensions: [],
    privacySubjectRef: subject.subjectRef,
    processingPurposeRef: {
      moduleId: 'privacy.core',
      resourceId: 'purpose:original',
      resourceType: 'privacy.core.processing-purpose',
      tenantId,
    },
    purposeMeaning: 'Original retained purpose',
    purposeVersionRef: '30000000-0000-4000-8000-000000000001',
    scopeRef: 'scope:original',
  },
});
const request = Schema.decodeUnknownSync(ConsentSelfServiceRequestSchema)({
  decision: 'WITHDRAWN',
  noticeEvidenceRefs: ['notice:original'],
  path: {
    kind: 'CURRENT_PROFILE_BINDING',
    operation: 'CONSENT_WITHDRAW',
    operationRef: 'operation:withdraw',
    profileRef: profileRef.resourceId,
    requestRef: 'request:withdraw',
    scopeRef: grant.scope.scopeRef,
    subjectRef: subject.subjectRef,
  },
  scope: grant.scope,
});
const freshness = (sourceModuleId: string, revision?: string) => {
  const fact = { observedAt: now, sourceModuleId, status: 'CURRENT' };
  if (revision === undefined) {
    return fact;
  }
  return { ...fact, revision };
};
/** The one Commerce answer Privacy needs: the caller's own binding while it may manage Consent. */
const binding = {
  bindingRef,
  bindingRevision: 2,
  enrollmentEvidenceRef: 'enrollment:original',
  freshness: freshness('commerce.customer-context', '2'),
  partyRef,
  principalRef: {
    moduleId: 'core.identity',
    resourceId: principalId,
    resourceType: 'core.identity.principal',
    tenantId,
  },
  profileRef,
  sellingLegalEntityRef,
};
const consentBindingPath = '/reads/retail-consent-binding';
const problem = (name: string, status: number) =>
  Response.json(
    { _tag: name, detail: name, status, title: name, type: 'about:blank' },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );
const forbidden = () => problem('RetailConsentBindingForbiddenProblem', 403);
const notFound = () => problem('RetailConsentBindingNotFoundProblem', 404);
const unavailableProblem = () =>
  Response.json(
    {
      _tag: 'RetailConsentBindingUnavailableProblem',
      detail: 'unavailable',
      retryable: true,
      status: 503,
      title: 'unavailable',
      type: 'about:blank',
    },
    { headers: { 'content-type': 'application/problem+json' }, status: 503 },
  );
const party = {
  currentFactAssertions: [
    {
      assertionId: '40000000-0000-4000-8000-000000000001',
      factKind: 'PARTY_TYPE',
      isCurrent: true,
      partyRef,
      recordedAt: '1960-01-01T00:00:00Z',
      retractsAssertionId: null,
      state: 'ACTIVE',
      supersedesAssertionId: null,
      validFrom: '1960-01-01T00:00:00Z',
      validTo: null,
      value: 'PERSON',
    },
  ],
  party: {
    archivedAt: null,
    businessName: null,
    createdAt: '1960-01-01T00:00:00Z',
    displayName: null,
    firstName: null,
    lastName: null,
    partyRef,
    partyType: 'PERSON',
    revision: 4,
    updatedAt: '1960-01-01T00:00:00Z',
  },
  resolution: { aliasChain: [], canonicalPartyRef: partyRef, kind: 'DIRECT', requestedPartyRef: partyRef },
};
interface Scenario {
  readonly binding?: unknown;
  /** Replaces the owner's answer, a problem response included, for one Consent binding attempt. */
  readonly onBinding?: (attempt: number) => Response | undefined;
  readonly party?: unknown;
  readonly request?: ConsentSelfServiceRequest;
  readonly scope?: OperationalScope;
  readonly subjects?: readonly PrivacySubjectRecord[];
}
const run = (scenario: Scenario = {}) =>
  Effect.gen(function* runAuthorityScenario() {
    const calls: string[] = [];
    const attempts = new Map<string, number>();
    const issued: OperationalScope[] = [];
    let cccCredentials = 0;
    let partyCredentials = 0;
    const fetch: typeof globalThis.fetch = (input, init) => {
      const wire = new Request(input, init);
      const path = new URL(wire.url).pathname;
      const attempt = (attempts.get(path) ?? 0) + 1;
      attempts.set(path, attempt);
      calls.push(path);
      expect(wire.headers.get('x-correlation-id')).toBe(scope.correlationId);
      expect(wire.headers.get('x-ontos-composition-revision')).toBe('a'.repeat(64));
      const isParty = path.endsWith('party-detail');
      expect(wire.headers.get('authorization')).toBe(
        isParty ? `Bearer party-${partyCredentials}` : `Bearer ccc-${cccCredentials}`,
      );
      if (isParty) {
        return Promise.resolve(Response.json(scenario.party ?? party));
      }
      // Every other Commerce Read needs `retail.profile.read`, which this customer does not hold.
      if (!path.endsWith(consentBindingPath)) {
        return Promise.resolve(problem('ProfileReadForbiddenProblem', 403));
      }
      return Promise.resolve(scenario.onBinding?.(attempt) ?? Response.json(scenario.binding ?? binding));
    };
    const partyCredentialsLayer = Layer.succeed(PrivacySubjectPartyCredentials, {
      acquire: (actualScope) =>
        Effect.sync(() => {
          issued.push(actualScope);
          partyCredentials += 1;
          return {
            authorization: Redacted.make(`Bearer party-${partyCredentials}`),
            baseUrl: 'https://party.example.test',
            compositionRevision: 'a'.repeat(64),
          };
        }),
    });
    const acquire = (actualScope: OperationalScope) =>
      Effect.sync(() => {
        issued.push(actualScope);
        cccCredentials += 1;
        return {
          authorization: Redacted.make(`Bearer ccc-${cccCredentials}`),
          baseUrl: 'https://commerce.example.test',
          compositionRevision: 'a'.repeat(64),
        };
      });
    const selectedScope = scenario.scope ?? scope;
    const selectedRequest = scenario.request ?? request;
    const services = yield* Layer.build(
      CommerceCustomerContextConsentWithdrawalServiceLive(acquire).pipe(
        Layer.provide(PrivacySubjectPartyOwnerLive.pipe(Layer.provide(partyCredentialsLayer))),
        Layer.provideMerge(FetchHttpClient.layer),
      ),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const result = yield* Effect.gen(function* useProfileService() {
      const service = yield* CommerceCustomerContextConsentWithdrawalService;
      const ports = service.forScope({
        scope: selectedScope,
        subjects: {
          listSubjects: () => Effect.succeed(scenario.subjects ?? [subject]),
          readCurrentConsent: () => Effect.succeed({ decision: grant, outcome: 'CURRENT' }),
        },
      });
      return yield* resolveAndAuthorizeConsentSelfService({
        now,
        ports,
        principalRef: { principalId: selectedScope.principalId, tenantId: selectedScope.tenantId },
        request: selectedRequest,
      }).pipe(Effect.result);
    }).pipe(Effect.provideContext(services), Effect.provideService(FetchHttpClient.Fetch, fetch));
    return { calls, cccCredentials, issued, partyCredentials, result };
  });

const failureOf = (proof: Effect.Success<ReturnType<typeof run>>) =>
  Result.isFailure(proof.result) ? proof.result.failure : undefined;

it.effect('withdraws Consent for a customer who may manage it but no longer read the profile', () =>
  Effect.gen(function* positiveAuthority() {
    const proof = yield* run();
    expect(Result.isSuccess(proof.result)).toBe(true);
    if (Result.isSuccess(proof.result)) {
      expect(proof.result.success).toMatchObject({ allowed: true, authority: 'RETAIL_PROFILE_CONSENT' });
    }
    expect(proof.cccCredentials).toBe(2);
    expect(proof.partyCredentials).toBe(2);
    expect(proof.issued).toEqual(Array.from({ length: 4 }, () => scope));
    expect(proof.calls.filter((path) => !path.endsWith('party-detail'))).toEqual([
      expect.stringContaining(consentBindingPath),
      expect.stringContaining(consentBindingPath),
    ]);
    expect(proof.calls.at(-1)).toContain(consentBindingPath);
  }).pipe(withStandInDatabaseClock),
);

it.effect('reports a revoked Consent permission as a definite denial, not as an unavailable owner', () =>
  Effect.gen(function* deniedAuthority() {
    for (const scenario of [
      { onBinding: forbidden },
      { onBinding: (attempt: number) => (attempt === 2 ? forbidden() : undefined) },
    ]) {
      expect(failureOf(yield* run(scenario))).toMatchObject({ code: 'MISSING_AUTHORITY' });
    }
    expect(failureOf(yield* run({ onBinding: notFound }))).toMatchObject({ code: 'AUTHORITY_CONFLICT' });
    expect(failureOf(yield* run({ onBinding: unavailableProblem }))).toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('fails closed for a foreign scope, a missing Subject and an inexact or stale binding', () =>
  Effect.gen(function* negativeAuthority() {
    const changedController = yield* Schema.decodeUnknownEffect(ConsentSelfServiceRequestSchema)({
      ...request,
      scope: { ...request.scope, controllerRef: 'controller:foreign' },
    });
    const changedVersion = yield* Schema.decodeUnknownEffect(ConsentSelfServiceRequestSchema)({
      ...request,
      scope: { ...request.scope, purposeVersionRef: '30000000-0000-4000-8000-000000000099' },
    });
    const cases: readonly Scenario[] = [
      { request: changedController },
      { request: changedVersion },
      { subjects: [] },
      { subjects: [subject, subject] },
      { scope: { ...scope, principalId: '10000000-0000-4000-8000-000000000099' } },
      { scope: { ...scope, legalEntityId: '10000000-0000-4000-8000-000000000099' } },
      { binding: { ...binding, profileRef: { ...profileRef, resourceId: 'foreign' } } },
      { binding: { ...binding, freshness: { ...binding.freshness, status: 'STALE' } } },
      { binding: { ...binding, freshness: { ...binding.freshness, revision: '1' } } },
      { binding: { ...binding, freshness: { ...binding.freshness, sourceModuleId: 'privacy.core' } } },
      { party: { ...party, party: { ...party.party, partyType: 'ORGANIZATION' } } },
    ];
    for (const scenario of cases) {
      const proof = yield* run(scenario);
      expect(Result.isFailure(proof.result)).toBe(true);
    }
  }),
);

it.effect('rejects a binding that changed between the two owner observations', () =>
  Effect.gen(function* changedAuthority() {
    for (const changed of [
      { ...binding, bindingRevision: 3, freshness: freshness('commerce.customer-context', '3') },
      { ...binding, bindingRef: { ...bindingRef, resourceId: 'binding:replaced' } },
      { ...binding, enrollmentEvidenceRef: 'enrollment:replaced' },
    ]) {
      const proof = yield* run({ onBinding: (attempt) => (attempt === 2 ? Response.json(changed) : undefined) });
      expect(failureOf(proof)).toMatchObject({ code: 'AUTHORITY_CONFLICT' });
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('does not enable account-free credentials or unrelated operations through the profile adapter', () =>
  Effect.gen(function* unsupportedAuthority() {
    const operationScoped = yield* Schema.decodeUnknownEffect(ConsentSelfServiceRequestSchema)({
      ...request,
      path: { ...request.path, credentialRef: 'credential:unconfigured', kind: 'OPERATION_SCOPED' },
    });
    const write = yield* Schema.decodeUnknownEffect(ConsentSelfServiceRequestSchema)({
      ...request,
      decision: 'GRANTED',
      path: { ...request.path, operation: 'CONSENT_WRITE' },
    });
    for (const unsupported of [operationScoped, write]) {
      const proof = yield* run({ request: unsupported });
      expect(Result.isFailure(proof.result)).toBe(true);
      if (Result.isFailure(proof.result)) {
        expect(proof.result.failure).toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' });
      }
      expect(proof.calls).toEqual([]);
    }
  }),
);
