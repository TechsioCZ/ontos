import { createActionCollector } from '@app/core-runtime/testing/actions';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { OwnConsentWithdrawPayloadSchema, OwnConsentsRequestSchema } from '@app/privacy-contracts/domain/own-consent';
import { OwnConsentWithdrawViewApi, OwnConsentsViewApi } from '@app/privacy-contracts/own-consent';
import { NodeCrypto } from '@effect/platform-node';
import { ConfigProvider, Effect, Option, Predicate, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { OpenApi } from 'effect/http-api';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { OwnConsentWithdrawActionApi } from '../../shared/apis/own-consent-withdraw-action.ts';
import { OwnConsentsApi, ownConsentsOperation } from '../../shared/apis/own-consents.ts';
import { ConsentDecisionSchema } from '../../shared/domain/privacy-consent-decision.ts';
import type { ConsentCurrentResolution, ConsentDecision } from '../../shared/domain/privacy-consent-decision.ts';
import { handleOwnConsentWithdraw, ownConsentWithdrawAction } from '../../src/actions/own-consent-withdraw.action.ts';
import { delegatedOwnConsentCredentials } from '../../src/integrations/commerce-customer-context/own-consent-authority.service.ts';
import { PrivacyOperationPersistenceError } from '../../src/persistence/privacy-operation-persistence-error.ts';
import { listOwnConsents } from '../../src/services/own-consent.service.ts';
import { fakeOwnConsentOwners, ownConsentOwnerAnswers } from '../support/own-consent-owners.ts';
import type { OwnConsentOwnerScenario } from '../support/own-consent-owners.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '10000000-0000-4000-8000-000000000002';
const legalEntityId = '10000000-0000-4000-8000-000000000003';
const retailProfileId = '10000000-0000-4000-8000-000000000008';
const actionInvocationId = '10000000-0000-4000-8000-000000000009';
const ownPartyId = '20000000-0000-4000-8000-000000000001';
const foreignPartyId = '20000000-0000-4000-8000-000000000002';
const purposeVersionId = '30000000-0000-4000-8000-000000000001';

const sessionFields = {
  authBindingId: '10000000-0000-4000-8000-000000000004',
  authContextRef: 'better-auth-session:ontos.commerce.portal.better-auth.v1:own-consent',
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  authMethod: 'session' as const,
  legalEntityId,
  principalId,
  tenantId,
};
const customerFields = { ...sessionFields, trustedStorefrontId: '10000000-0000-4000-8000-000000000005' };
const scopeOf = <Fields extends object>(fields: Fields): OperationalScope => ({
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(fields),
  correlationId: 'own-consent-unit',
});
const customer = scopeOf(customerFields);

const ref = (moduleId: string, resourceType: string, resourceId: string) => ({
  moduleId,
  resourceId,
  resourceType,
  tenantId,
});
const identity = { legalEntityId, partyId: ownPartyId, principalId, retailProfileId, tenantId };
const { binding } = ownConsentOwnerAnswers(identity);

const decisionOf = (
  scopeRef: string,
  kind: ConsentDecision['decision'],
  effectiveAt = '2026-02-01T00:00:00Z',
): ConsentDecision =>
  Schema.decodeUnknownSync(ConsentDecisionSchema)({
    actorEvidence: null,
    decision: kind,
    decisionId: `decision:${scopeRef}`,
    effectiveAt,
    flowEvidenceRefs: ['flow:original'],
    noticeEvidenceRefs: [`notice:${scopeRef}`],
    provenanceRefs: ['provenance:original'],
    recordedAt: effectiveAt,
    scope: {
      controllerRef: 'controller:own',
      materialDimensions: [{ kind: 'COMMUNICATION_CHANNEL', value: 'EMAIL' }],
      privacySubjectRef: ref('privacy.core', 'privacy.core.privacy-subject', 'subject:own'),
      processingPurposeRef: ref('privacy.core', 'privacy.core.processing-purpose', 'purpose:own'),
      purposeMeaning: 'Optional email updates',
      purposeVersionRef: purposeVersionId,
      scopeRef,
    },
  });
const current = (decision: ConsentDecision) => ({
  resolution: { decision, outcome: 'CURRENT' } satisfies ConsentCurrentResolution,
  scopeRef: decision.scope.scopeRef,
});
const retainedByParty = new Map([
  [
    ownPartyId,
    [
      current(decisionOf('scope:future', 'GRANTED', '2999-01-01T00:00:00Z')),
      current(decisionOf('scope:marketing', 'GRANTED')),
      current(decisionOf('scope:newsletter', 'GRANTED')),
      current(decisionOf('scope:refused', 'REFUSED')),
      {
        resolution: { decisions: [], outcome: 'CONFLICT', reason: 'SAME_EFFECTIVE_TIME' } as const,
        scopeRef: 'scope:unresolved',
      },
    ],
  ],
  [foreignPartyId, [current(decisionOf('scope:foreign', 'GRANTED'))]],
]);

const problem = (name: string, status: number) =>
  Response.json(
    { _tag: name, detail: name, status, title: name, type: 'about:blank', ...(status === 503 && { retryable: true }) },
    { headers: { 'content-type': 'application/problem+json' }, status },
  );

const owners = (scenario: OwnConsentOwnerScenario = {}) => fakeOwnConsentOwners(identity, scenario);

const consents = (reads: string[] = []) => ({
  listCurrentConsentsByParty: (_tenant: string, _company: string, party: string) =>
    Effect.sync(() => {
      reads.push(party);
      return retainedByParty.get(party) ?? [];
    }),
});

const list = (scope: OperationalScope, scenario: OwnConsentOwnerScenario = {}, scopeRefs?: readonly string[]) =>
  Effect.gen(function* listScenario() {
    const reads: string[] = [];
    const { authority, calls, overNetwork } = yield* owners(scenario);
    const request = yield* Schema.decodeUnknownEffect(OwnConsentsRequestSchema)(
      scopeRefs === undefined ? { retailProfileId } : { retailProfileId, scopeRefs },
    );
    const result = yield* listOwnConsents(scope, request, { authority, consents: consents(reads) }).pipe(
      overNetwork,
      Effect.result,
    );
    return { calls, reads, result };
  });

const failureOf = <Success, Failure>(result: Result.Result<Success, Failure>) =>
  Result.isFailure(result) ? result.failure : undefined;
const codeOf = <Success>(result: Result.Result<Success, { readonly code: string }>) => failureOf(result)?.code;

const purposes = {
  get: () =>
    Effect.succeed(
      Option.some({
        businessCode: 'OWN_CONSENT' as const,
        createdAt: '2026-01-01T00:00:00Z' as const,
        governanceOwnerId: principalId,
        legalEntityId,
        lifecycle: 'ACTIVE' as const,
        purposeRef: decisionOf('scope:marketing', 'GRANTED').scope.processingPurposeRef,
        retiredAt: null,
        versions: [
          {
            effectiveFrom: '1960-01-01T00:00:00Z' as const,
            effectiveTo: null,
            materialChangeAssessment: null,
            meaning: 'Optional email updates',
            recordedAt: '1960-01-01T00:00:00Z' as const,
            requiredConsentDimensions: ['COMMUNICATION_CHANNEL' as const],
            versionId: purposeVersionId,
            versionNumber: 1,
          },
        ],
      }),
    ),
};

interface WithdrawalScenario extends OwnConsentOwnerScenario {
  readonly expectedDecisionId?: string;
  readonly recordFailure?: PrivacyOperationPersistenceError;
  readonly scope?: OperationalScope;
  readonly scopeRef?: string;
}

const withdraw = (scenario: WithdrawalScenario = {}) =>
  Effect.gen(function* withdrawScenario() {
    yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00Z'));
    const recorded: ConsentDecision[] = [];
    const { authority, calls, overNetwork } = yield* owners(scenario);
    const scopeRef = scenario.scopeRef ?? 'scope:marketing';
    const payload = yield* Schema.decodeUnknownEffect(OwnConsentWithdrawPayloadSchema)({
      expectedDecisionId: scenario.expectedDecisionId ?? `decision:${scopeRef}`,
      retailProfileId,
      scopeRef,
    });
    const collector = createActionCollector(
      ownConsentWithdrawAction.descriptor.domainEvents,
      'privacy.core',
      ownConsentWithdrawAction.descriptor.accessEvidencePolicy,
      ownConsentWithdrawAction.descriptor.auditEvidenceSchema,
    );
    const result = yield* handleOwnConsentWithdraw(payload, {
      actionInvocationId,
      addDomainEvent: collector.addDomainEvent,
      addOutboxMessage: collector.addOutboxMessage,
      compositionRevision: 'test-composition',
      recordAuditEvidence: collector.recordAuditEvidence,
      recordDataAccess: collector.recordDataAccess,
      scope: scenario.scope ?? customer,
      services: {
        authority,
        consents: {
          ...consents(),
          recordConsentDecision: (_tenant, _company, _invocation, decision) =>
            scenario.recordFailure === undefined
              ? Effect.sync(() => {
                  recorded.push(decision);
                  return decision;
                })
              : Effect.fail(scenario.recordFailure),
        },
        getPurpose: purposes.get,
      },
    }).pipe(overNetwork, Effect.result);
    return { calls, recorded, result };
  });

describe('own Consent of a storefront customer', () => {
  it.effect("lists only the Consent of the Party of the customer's own profile", () =>
    Effect.gen(function* ownConsentList() {
      const { calls, reads, result } = yield* list(customer);

      expect(calls).toEqual(['binding', 'party']);
      expect(reads).toEqual([ownPartyId]);
      const listed = Result.getOrThrow(result).consents;
      expect(listed.map(({ scopeRef, state }) => [scopeRef, state])).toEqual([
        ['scope:future', 'GRANTED'],
        ['scope:marketing', 'GRANTED'],
        ['scope:newsletter', 'GRANTED'],
        ['scope:refused', 'REFUSED'],
        ['scope:unresolved', 'UNRESOLVED'],
      ]);
      // No Subject, Party, Principal or evidence reference is disclosed.
      expect(Object.keys(listed[1] ?? {}).toSorted()).toEqual([
        'decisionId',
        'effectiveAt',
        'materialDimensions',
        'purposeMeaning',
        'scopeRef',
        'state',
      ]);
    }),
  );

  it.effect('answers a mixed request as if the foreign and unknown references had not been asked', () =>
    Effect.gen(function* mixedRequest() {
      const mixed = yield* list(customer, {}, ['scope:marketing', 'scope:foreign', 'scope:unknown']);
      const own = yield* list(customer, {}, ['scope:marketing']);

      expect(Result.getOrThrow(mixed.result)).toEqual(Result.getOrThrow(own.result));
      expect(Result.getOrThrow(mixed.result).consents.map(({ scopeRef }) => scopeRef)).toEqual(['scope:marketing']);
    }),
  );

  const notStorefrontCustomers = {
    'a customer without a storefront': scopeOf(sessionFields),
    'a staff session': scopeOf({ ...customerFields, authenticationNamespaceId: 'ontos.staff.better-auth.v1' }),
  } as const;
  for (const [caller, scope] of Object.entries(notStorefrontCustomers)) {
    it.effect(`refuses ${caller} before any owner is asked`, () =>
      Effect.gen(function* refusedCaller() {
        const listed = yield* list(scope);
        const withdrawn = yield* withdraw({ scope });

        expect([codeOf(listed.result), codeOf(withdrawn.result)]).toEqual([
          'privacy_own_consent_denied',
          'privacy_own_consent_denied',
        ]);
        expect([...listed.calls, ...listed.reads, ...withdrawn.calls, ...withdrawn.recorded]).toEqual([]);
      }),
    );
  }

  it.effect('asks no Party and reads no Consent when the profile owner refuses', () =>
    Effect.gen(function* bindingRefused() {
      for (const answer of [
        problem('RetailConsentBindingForbiddenProblem', 403),
        problem('RetailConsentBindingNotFoundProblem', 404),
      ]) {
        const { calls, reads, result } = yield* list(customer, { onBinding: () => answer.clone() });

        expect(codeOf(result)).toBe('privacy_own_consent_denied');
        expect([calls, reads]).toEqual([['binding'], []]);
      }
    }),
  );

  it.effect('refuses a Party that is no longer a current person', () =>
    Effect.gen(function* partyNotPerson() {
      const { reads, result } = yield* list(customer, {
        onParty: () => Response.json({ _tag: 'NOT_CURRENT_PERSON' }),
      });

      expect(codeOf(result)).toBe('privacy_own_consent_denied');
      expect(reads).toEqual([]);
    }),
  );

  it.effect('answers unavailable, never an empty list, when an owner cannot answer', () =>
    Effect.gen(function* ownerOutage() {
      const outages: readonly OwnConsentOwnerScenario[] = [
        { onBinding: () => problem('RetailConsentBindingUnavailableProblem', 503) },
        { onParty: () => problem('PersonPartyEvidenceUnavailableProblem', 503) },
      ];
      for (const outage of outages) {
        const { result } = yield* list(customer, outage);

        expect(codeOf(result)).toBe('privacy_own_consent_unavailable');
      }
    }),
  );

  it.effect('records one WITHDRAWN decision for exactly the requested scope, observing the binding last', () =>
    Effect.gen(function* withdrawsOneScope() {
      const { calls, recorded, result } = yield* withdraw();

      expect(calls).toEqual(['binding', 'party', 'party', 'binding']);
      expect(failureOf(result)).toBeUndefined();
      expect(recorded).toHaveLength(1);
      const [decision] = recorded;
      expect(decision?.decision).toBe('WITHDRAWN');
      expect(decision?.decisionId).toBe(`own-consent-withdrawal:${actionInvocationId}`);
      expect(decision?.scope).toEqual(decisionOf('scope:marketing', 'GRANTED').scope);
      expect(decision?.noticeEvidenceRefs).toEqual(['notice:scope:marketing']);
      expect(decision?.actorEvidence?.actor).toEqual({ principalId, tenantId });
      expect(Result.getOrThrow(result)).toMatchObject({
        consent: { scopeRef: 'scope:marketing', state: 'WITHDRAWN' },
        outcome: 'WITHDRAWN',
      });
    }),
  );

  it.effect('refuses foreign, unknown, changed and not withdrawable scopes with one indistinguishable answer', () =>
    Effect.gen(function* oneRefusal() {
      const refusals = yield* Effect.forEach(
        [
          { scopeRef: 'scope:foreign' },
          { scopeRef: 'scope:unknown' },
          { scopeRef: 'scope:refused' },
          { scopeRef: 'scope:unresolved' },
          { expectedDecisionId: 'decision:replaced' },
          { scopeRef: 'scope:future' },
        ],
        (scenario) => withdraw(scenario),
        { concurrency: 1 },
      );

      for (const { recorded, result } of refusals) {
        expect(recorded).toEqual([]);
        expect(failureOf(result)).toEqual(
          Option.getOrUndefined(
            Option.fromUndefinedOr(refusals[0]).pipe(Option.flatMapNullishOr(({ result: first }) => failureOf(first))),
          ),
        );
        expect(Predicate.isTagged(failureOf(result), 'PrivacyActionRejected')).toBe(true);
      }
    }),
  );

  it.effect('withdraws nothing when the binding is revoked or changes between the observations', () =>
    Effect.gen(function* revokedBetween() {
      const revoked = yield* withdraw({
        onBinding: (attempt) => (attempt === 2 ? problem('RetailConsentBindingForbiddenProblem', 403) : undefined),
      });
      const changed = yield* withdraw({
        onBinding: (attempt) =>
          attempt === 2
            ? Response.json({
                ...binding,
                bindingRevision: 3,
                freshness: { ...binding.freshness, revision: '3' },
              })
            : undefined,
      });

      expect([codeOf(revoked.result), codeOf(changed.result)]).toEqual([
        'privacy_own_consent_denied',
        'privacy_action_rejected',
      ]);
      expect([...revoked.recorded, ...changed.recorded]).toEqual([]);
    }),
  );

  it.effect('reports every failure before the commit as one that committed nothing', () =>
    Effect.gen(function* preCommitFailures() {
      const ownerDown = yield* withdraw({
        onParty: (attempt) => (attempt === 2 ? problem('PersonPartyEvidenceUnavailableProblem', 503) : undefined),
      });
      const storeDown = yield* withdraw({
        recordFailure: new PrivacyOperationPersistenceError({
          code: 'privacy_operation_persistence_unavailable',
          reason: 'store down',
        }),
      });
      const historyRefused = yield* withdraw({
        recordFailure: new PrivacyOperationPersistenceError({
          code: 'privacy_operation_conflict',
          reason: 'history conflict',
        }),
      });

      expect([codeOf(ownerDown.result), codeOf(storeDown.result), codeOf(historyRefused.result)]).toEqual([
        'privacy_own_consent_unavailable',
        'privacy_own_consent_unavailable',
        'privacy_action_rejected',
      ]);
    }),
  );
});

it.effect('cannot issue a delegated credential without the module configuration, and says unavailable', () =>
  Effect.gen(function* missingModuleKey() {
    const crypto = yield* SecureRandom.SecureRandom;
    const failure = yield* delegatedOwnConsentCredentials(crypto)(customer, 'commerce-customer-context').pipe(
      Effect.flip,
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: {} })),
    );

    expect(failure.code).toBe('privacy_own_consent_unavailable');
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it('publishes in the contract package exactly the two operations Privacy serves', () => {
  expect(OpenApi.fromApi(OwnConsentsViewApi).paths).toEqual(OpenApi.fromApi(OwnConsentsApi).paths);
  expect(OpenApi.fromApi(OwnConsentWithdrawViewApi).paths).toEqual(OpenApi.fromApi(OwnConsentWithdrawActionApi).paths);
});

it('publishes the own-Consent Read as a typed Core SDK operation on the route it serves', () => {
  expect(ownConsentsOperation).toMatchObject({
    kind: 'read',
    provider: { entrypointKey: 'privacy.core.api.own-consents', moduleId: 'privacy.core', schemaVersion: '1' },
    route: { path: '/reads/own-consents' },
  });
  expect(Object.keys(OpenApi.fromApi(OwnConsentsApi).paths)).toEqual(['/reads/own-consents']);
});
