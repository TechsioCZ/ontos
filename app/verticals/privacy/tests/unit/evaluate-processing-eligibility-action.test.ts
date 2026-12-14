import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { mapEvaluateProcessingEligibilityActionProblem } from '../../api/evaluate-processing-eligibility-action-problems.ts';
import { EvaluateProcessingEligibilityActionUnavailableProblemSchema } from '../../shared/apis/evaluate-processing-eligibility-action.ts';
import {
  PrivacyApplicabilityAuthoritySchema,
  PrivacyApplicabilityDecisionSchema,
  PrivacyApplicabilityEligibilityAuthorityResultSchema,
} from '../../shared/domain/privacy-applicability.ts';
import type { IntendedProcessingScope } from '../../shared/domain/privacy-processing-eligibility.ts';
import { evaluateProcessingEligibilityAction } from '../../src/actions/evaluate-processing-eligibility.action.ts';
import { PrivacyApplicabilityBusinessFactAuthorityError } from '../../src/actions/privacy-applicability-business-fact-authority.ts';
import {
  PrivacyApplicabilityBusinessFactAuthority,
  PrivacyApplicabilityBusinessFactAuthorityLive,
} from '../../src/actions/privacy-applicability-business-fact-authority-service.ts';
import type { PrivacyApplicabilityBusinessFactAuthorityService } from '../../src/actions/privacy-applicability-business-fact-authority-service.ts';
import { PrivacyOperationPersistenceError } from '../../src/persistence/privacy-operation-repository.ts';
import type {
  PrivacyEligibilityRecord,
  ResolvedPrivacyEligibilityInputs,
} from '../../src/persistence/privacy-operation-repository.ts';
import { privacyRegistration } from '../../vertical.registration.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000002';
const asOf = '2026-01-02T00:00:00Z';
const principal = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '30000000-0000-4000-8000-000000000003',
  authContextRef: 'better-auth-session:privacy-eligibility-unit',
  authMethod: 'session',
  legalEntityId,
  principalId: '40000000-0000-4000-8000-000000000004',
  tenantId,
});
const intendedScope: IntendedProcessingScope = {
  controllerRef: 'controller:one',
  dataCategoryRefs: ['category:email'],
  operation: 'send-email',
  processingScopeRef: { scopeId: 'scope:one', scopeType: 'privacy.processing-scope' },
  purposeRef: 'purpose:marketing',
  purposeVersionId: '00000000-0000-4000-8000-000000000010',
  recipientRefs: ['recipient:mail'],
  subjectRef: {
    moduleId: 'privacy.core',
    resourceId: 'subject:one',
    resourceType: 'privacy.core.privacy-subject',
    tenantId,
  },
};
const ownerRef = (resourceId: string, resourceType: string) => ({
  moduleId: 'privacy.core',
  resourceId,
  resourceType,
  tenantId,
});
const authority = Schema.decodeUnknownSync(PrivacyApplicabilityAuthoritySchema)({
  controllerRef: ownerRef(intendedScope.controllerRef, 'privacy.core.controller'),
  legalEntityId,
  purposeRef: ownerRef(intendedScope.purposeRef, 'privacy.core.processing-purpose'),
  purposeVersionRef: ownerRef(intendedScope.purposeVersionId, 'privacy.core.processing-purpose-version'),
  tenantId,
});
const applicabilityScope = {
  facts: [
    { dimension: 'CONTROLLER_SCOPE' as const, value: intendedScope.controllerRef },
    { dimension: 'CATEGORY' as const, value: 'category:email' },
    { dimension: 'PROCESSING_PURPOSE' as const, value: intendedScope.purposeRef },
    { dimension: 'PROCESSING_PURPOSE_VERSION' as const, value: intendedScope.purposeVersionId },
  ],
  operation: intendedScope.operation,
  processingScopeRef: intendedScope.processingScopeRef,
};
const authorityResult = Schema.decodeUnknownSync(PrivacyApplicabilityEligibilityAuthorityResultSchema)({
  asOf,
  authority,
  decisionEvaluatedAt: '2026-01-01T00:00:00Z',
  decisionOutcome: 'APPLICABLE',
  decisionRef: 'decision:applicability:one',
  evidenceRefs: ['authority-evidence:one'],
  receiptRef: 'authority-receipt:one',
  scope: applicabilityScope,
  status: 'CURRENT',
});
const currentness = {
  authoritative: true,
  observedAt: '2026-01-01T00:00:00Z',
  revision: 'r1',
  sourceRef: 'source:one',
};
const absentState = { currentness, scope: intendedScope, status: 'ABSENT' as const };
const allowedInput: ResolvedPrivacyEligibilityInputs['input'] = {
  applicability: Schema.decodeUnknownSync(PrivacyApplicabilityDecisionSchema)({
    authority,
    evaluatedAt: '2026-01-01T00:00:00Z',
    evaluatedScope: applicabilityScope,
    evidenceRefs: ['evidence:one'],
    outcome: 'APPLICABLE',
    policyIdentities: [],
    proposedActivity: true,
    reasonCodes: ['explicit_policy_match'],
    responsibilityAssignmentRefs: [],
  }),
  applicabilityCurrentness: currentness,
  applicabilityScope,
  asOf,
  consent: null,
  consentCurrentness: null,
  intendedScope,
  legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope: intendedScope },
  legalEntityId,
  objection: { ...absentState, objectionRef: 'objection:none' },
  restriction: { ...absentState, restrictionRef: 'restriction:none' },
  tenantId,
};

const request = (idempotencyKey: string) => ({
  payload: { evidenceId: 'eligibility-evidence:one', intendedScope },
  principal,
  registration: evaluateProcessingEligibilityAction,
  transport: { correlationId: 'privacy-eligibility-unit', idempotencyKey },
});

const makeEvaluation = Effect.fn('EligibilityActionTest.make')(function* makeEvaluation(
  resolveEligibility: PrivacyApplicabilityBusinessFactAuthorityService['resolveEligibility'],
  input: ResolvedPrivacyEligibilityInputs['input'] = allowedInput,
) {
  const records: PrivacyEligibilityRecord[] = [];
  let inputResolutions = 0;
  const harness = yield* makeActionTestHarness({
    access: 'allowed',
    ownerRegistration: privacyRegistration,
    services: [
      bindActionTestServices(evaluateProcessingEligibilityAction, {
        authority: { resolve: () => Effect.die('Eligibility never resolves applicability facts'), resolveEligibility },
        recordEligibility: (_tenant, _legalEntity, _invocation, record) =>
          Effect.sync(() => {
            records.push(record);
            return record;
          }),
        resolveEligibilityInputs: () =>
          Effect.sync(() => {
            inputResolutions += 1;
            return { authoritativeReferences: [], input, policyRevisions: [] };
          }),
      }),
    ],
  });
  const run = (idempotencyKey: string) =>
    harness.runtime
      .runAction(request(idempotencyKey))
      .pipe(Effect.provide(PrivacyApplicabilityBusinessFactAuthorityLive));
  return { harness, inputResolutions: () => inputResolutions, records, run };
});

const expectUnavailable = Effect.fn('EligibilityActionTest.expectUnavailable')(function* expectUnavailable(
  resolveEligibility: PrivacyApplicabilityBusinessFactAuthorityService['resolveEligibility'],
) {
  const evaluation = yield* makeEvaluation(resolveEligibility);
  // A repeat of the same operation stays unavailable: nothing was committed under its idempotency key.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failure = yield* evaluation.run('eligibility:unavailable').pipe(Effect.flip);
    expect(Schema.is(PrivacyOperationPersistenceError)(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'privacy_operation_persistence_unavailable' });
    const problem = mapEvaluateProcessingEligibilityActionProblem(failure);
    expect(Schema.is(EvaluateProcessingEligibilityActionUnavailableProblemSchema)(problem)).toBe(true);
    expect(problem).toMatchObject({ code: 'privacy_operation_persistence_unavailable', retryable: true, status: 503 });
    expect(JSON.stringify(problem)).not.toContain('unit-private-authority-detail');
  }
  expect(evaluation.inputResolutions()).toBe(0);
  expect(evaluation.records).toEqual([]);
  expect(evaluation.harness.snapshot().committed).toEqual([]);
});

for (const code of ['AUTHORITY_UNAVAILABLE', 'AUTHORITY_CONFLICT', 'AUTHORITY_STALE', 'MISSING_AUTHORITY'] as const) {
  it.effect(`answers ${code} with retryable 503 and evaluates and records nothing`, () =>
    expectUnavailable(() =>
      Effect.fail(
        new PrivacyApplicabilityBusinessFactAuthorityError({ code, reason: 'unit-private-authority-detail' }),
      ),
    ).pipe(Effect.provide(NodeCrypto.layer)),
  );
}

it.effect('answers the default eligibility authority with retryable 503 and evaluates and records nothing', () =>
  Effect.gen(function* defaultAuthority() {
    const live = yield* PrivacyApplicabilityBusinessFactAuthority;
    yield* expectUnavailable(live.resolveEligibility);
  }).pipe(Effect.provide(PrivacyApplicabilityBusinessFactAuthorityLive), Effect.provide(NodeCrypto.layer)),
);

for (const evaluated of [
  { input: allowedInput, outcome: 'ALLOWED', reason: 'all_mandatory_inputs_current_no_blocker' },
  {
    input: {
      ...allowedInput,
      restriction: { currentness, restrictionRef: 'restriction:one', scope: intendedScope, status: 'ACTIVE' as const },
    },
    outcome: 'NOT_ALLOWED',
    reason: 'processing_restriction_active',
  },
] as const) {
  it.effect(`still records an evaluated ${evaluated.outcome} outcome once`, () =>
    Effect.gen(function* evaluatedOutcome() {
      const evaluation = yield* makeEvaluation(() => Effect.succeed(authorityResult), evaluated.input);
      const result = yield* evaluation.run('eligibility:evaluated');
      expect(result.outcome.outcome).toBe(evaluated.outcome);
      expect(result.outcome.reasonCodes).toContain(evaluated.reason);
      expect(evaluation.records).toEqual([result]);
      expect(evaluation.harness.snapshot().committed).toHaveLength(1);
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );
}

it.effect('recovers on the same idempotency key once the authority is back, recording one outcome', () =>
  Effect.gen(function* recoveryWithAuthorityBack() {
    let authorityAnswers = 0;
    const evaluation = yield* makeEvaluation(() =>
      Effect.suspend(() => {
        authorityAnswers += 1;
        return authorityAnswers === 1
          ? Effect.fail(
              new PrivacyApplicabilityBusinessFactAuthorityError({
                code: 'AUTHORITY_UNAVAILABLE',
                reason: 'unit-private-authority-detail',
              }),
            )
          : Effect.succeed(authorityResult);
      }),
    );

    const unavailable = yield* evaluation.run('eligibility:recovered').pipe(Effect.flip);
    expect(unavailable).toMatchObject({ code: 'privacy_operation_persistence_unavailable' });
    expect(evaluation.records).toEqual([]);
    expect(evaluation.harness.snapshot().committed).toEqual([]);

    // The retry of the same operation is a fresh evaluation, not a replay of the refusal.
    const recovered = yield* evaluation.run('eligibility:recovered');
    expect(recovered.outcome.outcome).toBe('ALLOWED');
    expect(evaluation.records).toEqual([recovered]);
    expect(evaluation.harness.snapshot().committed).toHaveLength(1);
    expect(evaluation.inputResolutions()).toBe(1);

    // A further repeat adds neither a record nor a second commit.
    yield* Effect.exit(evaluation.run('eligibility:recovered'));
    expect(evaluation.records).toHaveLength(1);
    expect(evaluation.harness.snapshot().committed).toHaveLength(1);
  }).pipe(Effect.provide(NodeCrypto.layer)),
);
