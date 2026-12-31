import { PrivacyPartyRefSchema } from '../../shared/domain/party-reference.ts';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Layer, Redacted, Result, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { NoticePresentationRequest } from '../../shared/apis/notice-presentation.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context/portal-auth/contracts';
import { TestClock } from 'effect/testing';
import { PrivacySubjectOwnerEvidenceSchema, PrivacySubjectRecordSchema } from '../../shared/domain/privacy-subject.ts';
import type { PrivacySubjectRecord } from '../../shared/domain/privacy-subject.ts';
import {
  CommerceCustomerContextNoticeSubjectAuthorityService,
  prepareNoticeSubjectAuthority,
  resolvePreparedNoticeSubject,
  checkPreparedNoticeSubjectValidity,
  CommerceCustomerContextNoticeSubjectAuthorityServiceLive,
} from '../../src/integrations/commerce-customer-context/commerce-customer-context-notice-subject-authority.service.ts';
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
    authContextRef: 'commerce:notice-subject-test',
    authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'session',
    legalEntityId,
    principalId,
    tenantId,
  }),
  correlationId: 'profile-consent-unit',
};
const partyRef = Schema.decodeSync(PrivacyPartyRefSchema)({
  moduleId: 'party.registry',
  resourceId: '20000000-0000-4000-8000-000000000001',
  resourceType: 'party.registry.party',
  tenantId,
});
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
const request: NoticePresentationRequest = {
  businessInteractionRef: 'information-step:original',
  noticeVersionId: '30000000-0000-4000-8000-000000000001',
  privacySubjectRef: subject.subjectRef,
  retailProfileId: profileRef.resourceId,
};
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
  readonly request?: NoticePresentationRequest;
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
      CommerceCustomerContextNoticeSubjectAuthorityServiceLive(acquire).pipe(
        Layer.provide(PrivacySubjectPartyOwnerLive.pipe(Layer.provide(partyCredentialsLayer))),
        Layer.provideMerge(FetchHttpClient.layer),
      ),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    const result = yield* Effect.gen(function* useProfileService() {
      const service = yield* CommerceCustomerContextNoticeSubjectAuthorityService;
      const ports = service.forScope({
        scope: selectedScope,
        subjects: {
          listSubjects: () => Effect.succeed(scenario.subjects ?? [subject]),
        },
      });
      return yield* ports.resolve(selectedRequest).pipe(Effect.result);
    }).pipe(Effect.provideContext(services), Effect.provideService(FetchHttpClient.Fetch, fetch));
    return { calls, cccCredentials, issued, partyCredentials, result };
  });

const failureOf = (proof: Effect.Success<ReturnType<typeof run>>) =>
  Result.isFailure(proof.result) ? proof.result.failure : undefined;

it.effect('proves pre-grant Subject authority without the right to read the profile or a retained Consent', () =>
  Effect.gen(function* positiveAuthority() {
    const proof = yield* run();
    expect(Result.isSuccess(proof.result)).toBe(true);
    if (Result.isSuccess(proof.result)) {
      expect(proof.result.success).toMatchObject({
        evidenceRefs: [bindingRef.resourceId, 'enrollment:original', party.currentFactAssertions[0]?.assertionId],
      });
    }
    expect(proof.cccCredentials).toBe(2);
    expect(proof.partyCredentials).toBe(2);
    expect(proof.issued).toEqual(Array.from({ length: 4 }, () => scope));
    expect(proof.calls.at(-1)).toContain(consentBindingPath);
  }).pipe(withStandInDatabaseClock),
);

it.effect('returns a definite typed denial only for the owner permission denial', () =>
  Effect.gen(function* deniedAuthority() {
    for (const scenario of [
      { onBinding: forbidden },
      { onBinding: (attempt: number) => (attempt === 2 ? forbidden() : undefined) },
    ]) {
      expect(failureOf(yield* run(scenario))).toMatchObject({ code: 'privacy_notice_acknowledgement_denied' });
    }
    expect(failureOf(yield* run({ onBinding: notFound }))).toMatchObject({
      code: 'privacy_notice_acknowledgement_conflict',
    });
    expect(failureOf(yield* run({ onBinding: unavailableProblem }))).toMatchObject({
      code: 'privacy_notice_acknowledgement_unavailable',
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('fails closed for a foreign scope, a missing Subject and an inexact or stale binding', () =>
  Effect.gen(function* negativeAuthority() {
    const cases: readonly Scenario[] = [
      { scope: { ...scope, authenticationNamespaceId: 'staff' } },
      { scope: { ...scope, authMethod: 'api_key' } },
      { scope: { ...scope, impersonatedByPrincipalId: principalId } },
      {
        request: {
          ...request,
          privacySubjectRef: { ...request.privacySubjectRef, tenantId: '10000000-0000-4000-8000-000000000099' },
        },
      },
      { subjects: [] },
      { subjects: [subject, subject] },
      { scope: { ...scope, principalId: '10000000-0000-4000-8000-000000000099' } },
      { scope: { ...scope, legalEntityId: '10000000-0000-4000-8000-000000000099' } },
      { binding: { ...binding, profileRef: { ...profileRef, resourceId: 'foreign' } } },
      { binding: { ...binding, freshness: { ...binding.freshness, status: 'STALE' } } },
      { binding: { ...binding, freshness: { ...binding.freshness, revision: '1' } } },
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
      { ...binding, enrollmentEvidenceRef: 'enrollment:replaced' },
    ]) {
      const proof = yield* run({ onBinding: (attempt) => (attempt === 2 ? Response.json(changed) : undefined) });
      expect(failureOf(proof)).toMatchObject({ code: 'privacy_notice_acknowledgement_conflict' });
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects unsupported credential kinds before acquiring any foreign-owner authority', () =>
  Effect.gen(function* unsupportedAuthentication() {
    for (const selectedScope of [
      { ...scope, authenticationNamespaceId: 'staff' },
      { ...scope, authMethod: 'api_key' as const },
      { ...scope, impersonatedByPrincipalId: principalId },
      { ...scope, authContextRef: '' },
    ]) {
      const proof = yield* run({ scope: selectedScope });
      expect(Result.isFailure(proof.result)).toBe(true);
      expect(proof.calls).toEqual([]);
    }
  }),
);

it.effect('binds prepared Notice authority to the exact Subject, Principal and live Party assertion interval', () =>
  Effect.gen(function* preparedNoticeAuthority() {
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    const validTo = DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(observedAt), { seconds: 30 }));
    const partyEvidence = yield* Schema.decodeEffect(PrivacySubjectOwnerEvidenceSchema)({
      observedAt,
      ownerRevision: 1,
      partyRef: yield* Schema.decodeEffect(PrivacyPartyRefSchema)(partyRef),
      typeAssertions: [{ assertionId: 'prepared:person:assertion', validFrom: observedAt, validTo }],
    });
    let calls = 0;
    const prepared = yield* prepareNoticeSubjectAuthority({
      compositionRevision: 'a'.repeat(64),
      records: [subject],
      scope,
      target: request,
    }).pipe(
      Effect.provideService(CommerceCustomerContextNoticeSubjectAuthorityService, {
        forScope: () => ({
          resolve: () => {
            calls += 1;
            return Effect.succeed({ evidenceRefs: ['prepared:person:assertion'], partyEvidence });
          },
        }),
      }),
    );
    const input = { scope, subjects: { listSubjects: () => Effect.succeed([subject]) } };
    expect((yield* resolvePreparedNoticeSubject(prepared, { scope: input, target: request })).evidenceRefs).toEqual([
      'prepared:person:assertion',
    ]);
    expect(
      yield* resolvePreparedNoticeSubject(prepared, {
        scope: input,
        target: { ...request, retailProfileId: 'different-profile' },
      }).pipe(Effect.isFailure),
    ).toBe(true);
    expect(
      yield* resolvePreparedNoticeSubject(prepared, {
        scope: { ...input, scope: { ...scope, principalId: '90000000-0000-4000-8000-000000000001' } },
        target: request,
      }).pipe(Effect.isFailure),
    ).toBe(true);
    expect(
      yield* resolvePreparedNoticeSubject(prepared, {
        scope: { ...input, subjects: { listSubjects: () => Effect.succeed([{ ...subject, updatedAt: validTo }]) } },
        target: request,
      }).pipe(Effect.isFailure),
    ).toBe(true);
    yield* TestClock.adjust('30 seconds');
    expect(yield* checkPreparedNoticeSubjectValidity(prepared).pipe(Effect.isFailure)).toBe(true);
    expect(calls).toBe(1);
  }).pipe(withStandInDatabaseClock),
);
