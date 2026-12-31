import { Layer, DateTime, Effect, Fiber, Logger, Result, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { CommunicationOutcome, RecipientDecision } from '../../src/domain/catalog/decision.ts';
import type { MessageIntentCandidate } from '../../src/domain/catalog/decision.ts';
import {
  CommunicationResourceRefSchema,
  PrivacyPurposeKeySchema,
  RecipientRoleSchema,
} from '../../src/domain/catalog/vocabulary.ts';
import {
  assessPrivacyEligibility,
  PrivacyAssessment,
  privacyEvidenceOf,
} from '../../src/domain/privacy/assess-privacy.ts';
import type { PrivacyAssessmentCase } from '../../src/domain/privacy/assess-privacy.ts';
import {
  ProcessingEligibilityVerdict,
  unavailableProcessingEligibilityGateLayer,
} from '../../src/domain/privacy/eligibility-gate.ts';
import type { ProcessingEligibilityQuery } from '../../src/domain/privacy/eligibility-gate.ts';
import { processingScopeKey, ProcessingScopeSchema } from '../../src/domain/privacy/processing-scope.ts';
import type { ProcessingScope } from '../../src/domain/privacy/processing-scope.ts';
import {
  eligibilityVerdictOf,
  PrivacySourceEligibilityResponseSchema,
  unavailableReasonOfOwnerProblem,
} from '../../src/domain/privacy/source-eligibility-response.ts';
import type { PrivacySourceEligibilityResponse } from '../../src/domain/privacy/source-eligibility-response.ts';
import { privacySuppressionReasons } from '../../src/domain/privacy/suppression.ts';
import { assessRecipients, recipientFactOf } from '../../src/domain/recipient/assess-recipients.ts';
import {
  decideOrThrow,
  FIXTURE_ORIGINAL_ROLE,
  fixtureContext,
  fixtureRegistry,
  fixtureRequest,
  fixtureType,
} from './support/catalog-fixtures.ts';
import {
  FIXTURE_INTENDED_USE,
  FIXTURE_MARKETING_PURPOSE,
  fixtureBindingRef,
  privacyAllowed,
  privacyAnswersFor,
  privacyDying,
  privacyGateDouble,
  privacyHanging,
  privacyIndeterminate,
  privacyNotAllowed,
  privacyThrowing,
  privacyUnavailable,
  privacyVerdict,
  processingScope,
} from './support/privacy-fixtures.ts';
import type { PrivacyAnswer } from './support/privacy-fixtures.ts';
import { assessmentSummary, verdictSummary } from './support/privacy-summaries.ts';
import { binding, evaluationInput, gateDouble, TEST_GATE_CHECK_TIMEOUT, usable } from './support/recipient-fixtures.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/** Whether a retained assessment covers this exact question. It never does for any other scope. */
const assessmentCoversScope = (assessment: PrivacyAssessmentCase, scope: ProcessingScope) =>
  assessment.scopeKey === processingScopeKey(scope);

const otherBinding = processingScope('recipient-b').subject;
const otherRecipient = processingScope('recipient-b').recipient;
const type = fixtureType();
const request = fixtureRequest({ purpose: type.purpose });
const decodeRole = Schema.decodeSync(RecipientRoleSchema);
const decodeRef = Schema.decodeSync(CommunicationResourceRefSchema);
const partyTarget = (partyId: string, operation = 'FIXTURE_SEND_MESSAGE') =>
  ({
    kind: 'PARTY_TARGET',
    operation,
    partyRef: decodeRef({ moduleId: 'fixture.party', resourceId: partyId, resourceType: 'fixture.party' }),
  }) as const;

const queryFor = (recipientId: string, scope = processingScope(recipientId)): ProcessingEligibilityQuery => ({
  occurrence: request.occurrence,
  recipient: {
    recipientRef: decodeRef({ moduleId: 'fixture.party', resourceId: recipientId, resourceType: 'fixture.recipient' }),
    role: decodeRole(FIXTURE_ORIGINAL_ROLE),
  },
  scope,
  sourceModule: request.source.moduleKey,
  tenantId: request.tenantId,
  typeId: type.typeId,
});

const assess = (answers: Readonly<Record<string, PrivacyAnswer>>, query = queryFor('recipient-a')) => {
  const double = privacyGateDouble(answers);
  return { ...double, run: assessPrivacyEligibility(query).pipe(Effect.provideContext(double.context)) };
};

const marketingScope = (scope: ReturnType<typeof processingScope>) => ({
  ...scope,
  catalogPurposeRef: Schema.decodeSync(PrivacyPurposeKeySchema)(FIXTURE_MARKETING_PURPOSE),
});
/** Another configured setting: a different controller or purpose version is a different intended use or version. */
const otherUse = { ...FIXTURE_INTENDED_USE, ref: 'fixture:intended-use:other' };
const otherUseVersion = { ...FIXTURE_INTENDED_USE, version: 'fixture-use-version-2' };

describe('#1396 Rule: Privacy ALLOWED, NOT_ALLOWED and INDETERMINATE are three distinct facts (BR-03, BR-04)', () => {
  it.effect(
    'Scenario: a Current ALLOWED lets the message continue to the independent checks, and claims nothing more',
    () =>
      Effect.gen(function* currentAllowed() {
        const assessment = yield* assess({ 'recipient-a': privacyAllowed }).run;

        expect(assessmentSummary(assessment)).toEqual({ kind: 'Allowed' });
        expect(privacyEvidenceOf(assessment)).toBe('ALLOWED');
        // The assessment is a Privacy fact only: it has no send, delivery, Permission or provider field.
        expect(Object.keys(assessment).toSorted()).toEqual(['_tag', 'assessedAt', 'evidence', 'scopeKey']);
      }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: a Current NOT_ALLOWED is a proven prohibition carrying the owner evidence for exactly this scope',
    () =>
      Effect.gen(function* currentNotAllowed() {
        const assessment = yield* assess({
          'recipient-a': privacyNotAllowed(['fixture_current_restriction:restriction-1']),
        }).run;

        expect(assessmentSummary(assessment)).toEqual({
          basis: 'EVALUATED_PROHIBITION',
          kind: 'NotAllowed',
          reasonCodes: ['fixture_current_restriction:restriction-1'],
        });
        expect(privacyEvidenceOf(assessment)).toBe('NOT_ALLOWED');
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: a Current INDETERMINATE is uncertainty and is never reported as a proven prohibition', () =>
    Effect.gen(function* currentIndeterminate() {
      const assessment = yield* assess({ 'recipient-a': privacyIndeterminate }).run;

      expect(assessmentSummary(assessment)).toEqual({ cause: 'INPUTS_NOT_EVIDENCED', kind: 'Indeterminate' });
      expect(privacyEvidenceOf(assessment)).toBe('INDETERMINATE');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: a denial that carries no owner evidence is not a prohibition (explicit deny only with evidence)',
    () =>
      Effect.gen(function* denialWithoutEvidence() {
        const double = privacyGateDouble({
          'recipient-a': () =>
            Effect.succeed(ProcessingEligibilityVerdict.NotAllowed({ basis: 'EVALUATED_PROHIBITION' })),
        });
        const assessment = yield* assessPrivacyEligibility(queryFor('recipient-a')).pipe(
          Effect.provideContext(double.context),
        );

        expect(assessmentSummary(assessment)).toEqual({ cause: 'EVIDENCE_MISSING', kind: 'Indeterminate' });
      }).pipe(withStandInDatabaseClock),
  );
});

describe('#1396 Rule: no decision is not a Privacy decision (authorization, outage and ambiguous context)', () => {
  it.effect.each([
    ['access to the Privacy Read was denied', 'AUTHORIZATION_DENIED', 'ACCESS_DENIED', 'PRIVACY_ACCESS_DENIED'],
    ['the owner is unavailable', 'OWNER_UNAVAILABLE', 'AUTHORITY_UNAVAILABLE', 'PRIVACY_AUTHORITY_UNAVAILABLE'],
    ['the context is ambiguous', 'CONTEXT_AMBIGUOUS', 'CONTEXT_AMBIGUOUS', 'PRIVACY_CONTEXT_AMBIGUOUS'],
  ] as const)('Scenario: %s is its own reason and never a NOT_ALLOWED', ([, reason, fact, category]) =>
    Effect.gen(function* notADecision() {
      const assessment = yield* assess({ 'recipient-a': privacyUnavailable(reason) }).run;

      expect(assessmentSummary(assessment)).toEqual({ kind: 'Unavailable', reason });
      // The catalog receives the same distinct fact the handoff reports, never Privacy uncertainty; the stop is unproven.
      expect(privacyEvidenceOf(assessment)).toBe(fact);
      expect(privacySuppressionReasons(assessment)).toEqual([{ category, cause: reason, proven: false }]);
      expect(category).not.toBe('PRIVACY_NOT_ALLOWED');
    }).pipe(withStandInDatabaseClock),
  );

  it('Scenario: the owner problem status maps to a denied access or an unavailable owner, and nothing else', () => {
    // 401 and 403 are the owner contract's authentication and forbidden problems; the Read was withdrawn from the caller.
    expect(unavailableReasonOfOwnerProblem(401)).toBe('AUTHORIZATION_DENIED');
    expect(unavailableReasonOfOwnerProblem(403)).toBe('AUTHORIZATION_DENIED');
    for (const status of [404, 409, 422, 500, 503, 504, 0]) {
      expect(unavailableReasonOfOwnerProblem(status)).toBe('OWNER_UNAVAILABLE');
    }
  });

  it.effect.each([
    ['throws', privacyThrowing],
    ['dies', privacyDying],
  ] as const)(
    'Scenario: an adapter that %s fails closed as an unavailable owner for this question only',
    ([, answer]) =>
      Effect.gen(function* defectiveAdapter() {
        const assessment = yield* assess({ 'recipient-a': answer, 'recipient-b': privacyAllowed }).run;

        expect(assessmentSummary(assessment)).toEqual({ kind: 'Unavailable', reason: 'OWNER_UNAVAILABLE' });
      }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: an owner that never answers fails closed after its deadline', () =>
    Effect.gen(function* hangingOwner() {
      const fiber = yield* Effect.forkChild(assess({ 'recipient-a': privacyHanging }).run);
      yield* TestClock.adjust(TEST_GATE_CHECK_TIMEOUT);

      expect(assessmentSummary(yield* Fiber.join(fiber))).toEqual({ kind: 'Unavailable', reason: 'OWNER_UNAVAILABLE' });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: the production default before the real client is wired allows nothing', () =>
    Effect.gen(function* unwiredProduction() {
      const assessment = yield* assessPrivacyEligibility(queryFor('recipient-a')).pipe(
        Effect.provideContext(
          yield* Layer.build(unavailableProcessingEligibilityGateLayer({ checkTimeout: TEST_GATE_CHECK_TIMEOUT })),
        ),
      );

      expect(assessmentSummary(assessment)).toEqual({ kind: 'Unavailable', reason: 'OWNER_UNAVAILABLE' });
    }).pipe(withStandInDatabaseClock),
  );
});

const use = (ref: string, version: string) => ({ intendedUse: { ref, version } });

describe('#1396 Rule: an ALLOWED is never reused across purpose, controller, channel or subject (BR-01, BR-05)', () => {
  it.effect('Scenario: a historical marketing ALLOWED is not applied to the transactional purpose', () =>
    Effect.gen(function* marketingAllowed() {
      const assessment = yield* assess({ 'recipient-a': privacyAnswersFor(marketingScope, 'ALLOWED') }).run;

      expect(assessmentSummary(assessment)).toEqual({ cause: 'EVIDENCE_SCOPE_MISMATCH', kind: 'Indeterminate' });
      expect(privacyEvidenceOf(assessment)).not.toBe('ALLOWED');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: a defect carrying a secret is logged by its safe kind only, never by its raw cause', () =>
    Effect.gen(function* secretBearingDefect() {
      const logged: string[] = [];
      const capture = Logger.make((options) => {
        logged.push(JSON.stringify([options.message, String(options.cause)]));
      });
      const secret = 'customer-secret-9@example.test Bearer-token-xyz';
      const assessment = yield* assess({
        'recipient-a': () => Effect.die(Object.assign(new Error(secret), { name: 'LeakyAdapterError' })),
      }).run.pipe(Effect.provideService(Logger.CurrentLoggers, new Set([capture])));

      expect(assessmentSummary(assessment)).toEqual({ kind: 'Unavailable', reason: 'OWNER_UNAVAILABLE' });
      const text = logged.join('\n');
      expect(logged).toHaveLength(1);
      expect(text).not.toContain('customer-secret-9');
      expect(text).not.toContain('Bearer-token-xyz');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('Scenario: a prohibition of an unrelated purpose (a marketing unsubscribe) does not block this one', () =>
    Effect.gen(function* unrelatedProhibition() {
      const assessment = yield* assess({ 'recipient-a': privacyAnswersFor(marketingScope, 'NOT_ALLOWED') }).run;

      // It is neither applied as a prohibition of this scope nor allowed: it is simply not evidence about it.
      expect(assessmentSummary(assessment)).toEqual({ cause: 'EVIDENCE_SCOPE_MISMATCH', kind: 'Indeterminate' });
    }).pipe(withStandInDatabaseClock),
  );

  it.each([
    ['intended use (controller or activity)', { intendedUse: otherUse }],
    ['intended-use version (purpose version)', { intendedUse: otherUseVersion }],
    ['channel', { channel: 'sms' }],
    ['data scope', { dataCategoryRefs: ['fixture:contact', 'fixture:profile'] }],
    ['original recipient', { recipient: otherRecipient }],
    ['catalog purpose', { catalogPurposeRef: FIXTURE_MARKETING_PURPOSE }],
  ] as const)('Scenario: another %s is another scope with another key', (_name, change) => {
    const base = processingScope('recipient-a');
    expect(processingScopeKey(processingScope('recipient-a', change))).not.toBe(processingScopeKey(base));
  });

  it('Scenario: another subject is another scope, and list order never changes a scope', () => {
    const base = processingScope('recipient-a');
    expect(processingScopeKey(processingScope('recipient-a', { subject: otherBinding }))).not.toBe(
      processingScopeKey(base),
    );
    expect(processingScopeKey(processingScope('recipient-a', { dataCategoryRefs: ['fixture:b', 'fixture:a'] }))).toBe(
      processingScopeKey(processingScope('recipient-a', { dataCategoryRefs: ['fixture:a', 'fixture:b'] })),
    );
  });

  it.effect(
    'Scenario: a retained ALLOWED covers only its own scope and every handoff asks Privacy again (no TTL)',
    () =>
      Effect.gen(function* noReuse() {
        const double = privacyGateDouble({ 'recipient-a': privacyAllowed });
        const first = yield* assessPrivacyEligibility(queryFor('recipient-a')).pipe(
          Effect.provideContext(double.context),
        );
        yield* TestClock.adjust('30 days');
        yield* assessPrivacyEligibility(queryFor('recipient-a')).pipe(Effect.provideContext(double.context));

        expect(double.queries).toHaveLength(2);
        expect(assessmentCoversScope(first, processingScope('recipient-a'))).toBe(true);
        expect(assessmentCoversScope(first, processingScope('recipient-a', { channel: 'sms' }))).toBe(false);
        expect(assessmentCoversScope(first, processingScope('recipient-b'))).toBe(false);
      }).pipe(withStandInDatabaseClock),
  );

  it('Scenario: crafted references can never make two different scopes share one key', () => {
    // A separator inside a reference cannot imitate a boundary between two references or two dimensions.
    expect(processingScopeKey(processingScope('recipient-a', { dataCategoryRefs: ['a\u0001b'] }))).not.toBe(
      processingScopeKey(processingScope('recipient-a', { dataCategoryRefs: ['a', 'b'] })),
    );
    expect(processingScopeKey(processingScope('recipient-a', use('c\u0000d', 'e')))).not.toBe(
      processingScopeKey(processingScope('recipient-a', use('c', 'd\u0000e'))),
    );
    expect(processingScopeKey(processingScope('recipient-a', use('x"],["y', 'z')))).not.toBe(
      processingScopeKey(processingScope('recipient-a', use('x', 'y","z'))),
    );
  });

  it.each([
    ['another binding', { subject: otherBinding }],
    ['another Party target', { subject: partyTarget('party-two') }],
    ['the Party target under another Processing Activity', { subject: partyTarget('party-one', 'FIXTURE_OTHER') }],
  ] as const)('Scenario: a subject locator that is %s is another scope', (_name, change) => {
    const base = processingScope('recipient-a');
    expect(processingScopeKey(processingScope('recipient-a', change))).not.toBe(processingScopeKey(base));
    expect(processingScopeKey(processingScope('recipient-a', { subject: partyTarget('party-one') }))).not.toBe(
      processingScopeKey(processingScope('recipient-a', { subject: partyTarget('party-two') })),
    );
    expect(processingScopeKey(processingScope('recipient-a', { subject: partyTarget('party-one') }))).not.toBe(
      processingScopeKey(processingScope('recipient-a', { subject: partyTarget('party-one', 'FIXTURE_OTHER') })),
    );
  });

  it.effect.each([
    ['another binding', { subject: otherBinding }],
    ['another intended use', { intendedUse: otherUse }],
    ['another intended-use version', { intendedUse: otherUseVersion }],
    ['another original recipient', { recipient: otherRecipient }],
    ['another catalog purpose', { catalogPurposeRef: FIXTURE_MARKETING_PURPOSE }],
    ['another channel', { channel: 'sms' }],
    ['another data scope', { dataCategoryRefs: ['fixture:profile'] }],
  ] as const)('Scenario: an echo that names %s is refused as a scope mismatch, ALLOWED or not', ([, change]) =>
    Effect.gen(function* echoOfAnotherUse() {
      for (const outcome of ['ALLOWED', 'NOT_ALLOWED'] as const) {
        const assessment = yield* assess({
          'recipient-a': privacyAnswersFor(() => processingScope('recipient-a', change), outcome),
        }).run;
        expect(assessmentSummary(assessment)).toEqual({ cause: 'EVIDENCE_SCOPE_MISMATCH', kind: 'Indeterminate' });
        expect(privacyEvidenceOf(assessment)).toBe('INDETERMINATE');
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: a Party target is ALLOWED only on evidence about the Processing Activity it declared (AD-1)',
    () =>
      Effect.gen(function* partyTargetSubject() {
        const scope = processingScope('recipient-a', { subject: partyTarget('party-one') });
        const allowed = yield* assessPrivacyEligibility(queryFor('recipient-a', scope)).pipe(
          Effect.provideContext(privacyGateDouble({ 'recipient-a': privacyAllowed }).context),
        );
        expect(assessmentSummary(allowed).kind).toBe('Allowed');

        // the fictional owner resolves FIXTURE_SEND_MESSAGE: an ALLOWED about it never covers another declared activity
        const otherActivity = processingScope('recipient-a', { subject: partyTarget('party-one', 'FIXTURE_OTHER') });
        const mismatch = yield* assessPrivacyEligibility(queryFor('recipient-a', otherActivity)).pipe(
          Effect.provideContext(privacyGateDouble({ 'recipient-a': privacyAllowed }).context),
        );
        expect(assessmentSummary(mismatch)).toEqual({ cause: 'EVIDENCE_SCOPE_MISMATCH', kind: 'Indeterminate' });
      }).pipe(withStandInDatabaseClock),
  );

  it('Scenario: the scope cannot carry an e-mail address or any field that would identify a subject by address', () => {
    const decode = Schema.decodeUnknownResult(ProcessingScopeSchema, { onExcessProperty: 'error' });
    expect(Result.isFailure(decode({ ...processingScope('recipient-a'), emailAddress: 'someone@example.test' }))).toBe(
      true,
    );
    expect(
      Result.isFailure(
        decode({ ...processingScope('recipient-a'), subject: { address: 'someone@example.test', kind: 'EMAIL' } }),
      ),
    ).toBe(true);
    // nor the stable setting: the source never declares a controller, activity or purpose version
    expect(Result.isFailure(decode({ ...processingScope('recipient-a'), controllerRef: 'fixture-controller' }))).toBe(
      true,
    );
  });
});

describe('#1396 Rule: an Auth occurrence has a Privacy scope without any usable secret (AC-12)', () => {
  it.effect.each([['verification'], ['password-reset'], ['otp']] as const)(
    'Scenario Outline: the %s occurrence is evaluated for its own scope and the stored correlation holds no link, reset or OTP',
    ([purpose]) =>
      Effect.gen(function* authOccurrence() {
        const scope = processingScope(`auth-${purpose}`, {
          dataCategoryRefs: [`fixture:auth-${purpose}`],
        });
        const assessment = yield* assessPrivacyEligibility(queryFor(`auth-${purpose}`, scope)).pipe(
          Effect.provideContext(privacyGateDouble({ [`auth-${purpose}`]: privacyAllowed }).context),
        );

        expect(assessmentSummary(assessment)).toEqual({ kind: 'Allowed' });
        expect(JSON.stringify(assessment)).not.toMatch(/https?:|token|secret|\b\d{6}\b/iu);
        const decode = Schema.decodeUnknownResult(ProcessingScopeSchema, { onExcessProperty: 'error' });
        expect(Result.isFailure(decode({ ...scope, resetToken: 'fixture-token', verificationLink: 'https://x' }))).toBe(
          true,
        );
      }).pipe(withStandInDatabaseClock),
  );
});

const sentScope = processingScope('recipient-a');
const verdictOf = (response: PrivacySourceEligibilityResponse) => eligibilityVerdictOf(response);
/** What Privacy echoes of the question asked about `sentScope`. */
const echoOfSent = {
  facts: {
    bindingRef: fixtureBindingRef('recipient-a'),
    channel: sentScope.channel,
    recipientRef: sentScope.recipient,
    sourcePurposeRef: sentScope.catalogPurposeRef,
  },
  intendedUse: sentScope.intendedUse,
};
type OwnerResponse = typeof PrivacySourceEligibilityResponseSchema.Encoded;
type NotEvaluatedCause = Extract<
  NonNullable<Extract<OwnerResponse, { readonly outcome: 'DENIED' }>['eligibility']>,
  { readonly outcome: 'NOT_EVALUATED' }
>['reasonCode'];
const owner = (response: OwnerResponse) => Schema.decodeUnknownSync(PrivacySourceEligibilityResponseSchema)(response);
const evidenceDocument = (outcome: 'ALLOWED' | 'INDETERMINATE' | 'NOT_ALLOWED') => ({
  authoritativeReferences: [{ kind: 'PRIVACY_LEGAL_BASIS_ASSIGNMENT', reference: 'assignment-1', revision: '1' }],
  evaluatedScope: {
    controllerRef: 'fixture-controller',
    dataCategoryRefs: ['fixture:contact'],
    operation: 'FIXTURE_SEND_MESSAGE',
    processingScopeRef: { scopeId: 'fixture-scope', scopeType: 'fixture.processing-scope' },
    purposeRef: 'fixture-purpose',
    purposeVersionId: 'fixture-purpose-version-1',
    recipientRefs: ['fixture.communications'],
    subjectRef: { resourceId: fixtureBindingRef('recipient-a') },
  },
  outcome,
  policyRevisions: [{ policyRef: sentScope.intendedUse.ref, revision: sentScope.intendedUse.version }],
  reasonCodes: [`fixture_${outcome.toLowerCase()}`],
  trustedDecisionTime: '2026-11-19T10:00:00.000Z',
});
const EVALUATED_AT = '2026-11-19T10:00:00.000Z';
const allowedResponse = (outcome: 'ALLOWED' | 'INDETERMINATE' | 'NOT_ALLOWED') =>
  owner({ ...echoOfSent, evaluatedAt: EVALUATED_AT, evidence: evidenceDocument(outcome), outcome: 'ALLOWED' });
const deniedResponse = (reason: 'AUTHORITY_NOT_CURRENT' | 'PROCESSING_NOT_ALLOWED' | 'PROTECTED_MATERIAL') =>
  owner({ evaluatedAt: EVALUATED_AT, outcome: 'DENIED', reason });
const notEvaluated = (
  cause: NotEvaluatedCause,
  reason: 'AUTHORITY_NOT_CURRENT' | 'PROCESSING_NOT_ALLOWED' = 'AUTHORITY_NOT_CURRENT',
) =>
  owner({
    eligibility: { outcome: 'NOT_EVALUATED', reasonCode: cause },
    evaluatedAt: EVALUATED_AT,
    outcome: 'DENIED',
    reason,
  });
const evaluatedDenial = (outcome: 'INDETERMINATE' | 'NOT_ALLOWED', evidenceOutcome = outcome) =>
  owner({
    eligibility: { ...echoOfSent, evidence: evidenceDocument(evidenceOutcome), outcome },
    evaluatedAt: EVALUATED_AT,
    outcome: 'DENIED',
    reason: 'PROCESSING_NOT_ALLOWED',
  });

describe('#1396 Rule: the Privacy owner public response maps to the three outcomes only on matching owner evidence', () => {
  it("Scenario: the evidence keeps Privacy's echo of the question apart from the scope Privacy resolved", () => {
    const verdict = verdictOf(allowedResponse('ALLOWED'));
    const evidence = ProcessingEligibilityVerdict.$is('Allowed')(verdict) ? verdict.evidence : undefined;

    expect(evidence?.echo).toEqual({
      bindingRef: fixtureBindingRef('recipient-a'),
      channel: sentScope.channel,
      intendedUse: sentScope.intendedUse,
      recipient: sentScope.recipient,
      sourcePurposeRef: sentScope.catalogPurposeRef,
    });
    // The resolved scope is Privacy's own; the source declared none of it.
    expect(Object.keys(evidence?.evaluatedScope ?? {}).toSorted()).toEqual([
      'controllerRef',
      'dataCategoryRefs',
      'operation',
      'privacySubjectRef',
      'processingScopeRef',
      'purposeRef',
      'purposeVersionId',
      'recipientRefs',
    ]);
  });

  it('Scenario: ALLOWED needs evidence that itself says ALLOWED', () => {
    expect(verdictSummary(verdictOf(allowedResponse('ALLOWED')))).toEqual({ kind: 'Allowed' });
    expect(verdictSummary(verdictOf(allowedResponse('NOT_ALLOWED')))).toEqual({
      cause: 'EVIDENCE_INCONSISTENT',
      kind: 'Indeterminate',
    });
  });

  it('Scenario: the owner NOT_ALLOWED and INDETERMINATE stay distinct although both are DENIED/PROCESSING_NOT_ALLOWED', () => {
    expect(verdictSummary(verdictOf(evaluatedDenial('NOT_ALLOWED')))).toEqual({
      basis: 'EVALUATED_PROHIBITION',
      kind: 'NotAllowed',
    });
    expect(verdictSummary(verdictOf(evaluatedDenial('INDETERMINATE')))).toEqual({
      cause: 'INPUTS_NOT_EVIDENCED',
      kind: 'Indeterminate',
    });
  });

  it('Scenario: a denial without an evaluation is not a prohibition, and evidence that contradicts its outcome is refused', () => {
    expect(verdictSummary(verdictOf(deniedResponse('PROCESSING_NOT_ALLOWED')))).toEqual({
      cause: 'EVIDENCE_MISSING',
      kind: 'Indeterminate',
    });
    expect(verdictSummary(verdictOf(evaluatedDenial('NOT_ALLOWED', 'INDETERMINATE')))).toEqual({
      cause: 'EVIDENCE_INCONSISTENT',
      kind: 'Indeterminate',
    });
  });

  it('Scenario: no exact current Privacy context is nothing evaluated', () => {
    expect(verdictSummary(verdictOf(deniedResponse('AUTHORITY_NOT_CURRENT')))).toEqual({
      cause: 'CONTEXT_NOT_SUPPORTED',
      kind: 'Indeterminate',
    });
  });

  it('Scenario: protected material without owner evidence is its own stop and is never a Privacy prohibition', () => {
    const verdict = verdictOf(deniedResponse('PROTECTED_MATERIAL'));
    expect(verdictSummary(verdict)).toEqual({ cause: 'PROTECTED_MATERIAL', kind: 'Indeterminate' });

    const assessment = PrivacyAssessment.Indeterminate({
      assessedAt: DateTime.makeUnsafe(EVALUATED_AT),
      cause: 'PROTECTED_MATERIAL',
      scopeKey: processingScopeKey(sentScope),
    });
    expect(privacyEvidenceOf(assessment)).toBe('SOURCE_PROTECTED');
    expect(privacySuppressionReasons(assessment)).toEqual([
      { category: 'SOURCE_PROTECTED', cause: 'PROTECTED_MATERIAL', proven: false },
    ]);
  });

  it('Scenario: the owner names why it evaluated nothing, so no context, several contexts and a retired purpose differ', () => {
    expect(verdictSummary(verdictOf(notEvaluated('MULTIPLE_CONTEXTS')))).toEqual({
      cause: 'CONTEXT_AMBIGUOUS',
      kind: 'Indeterminate',
    });
    expect(verdictSummary(verdictOf(notEvaluated('INTENDED_USE_NOT_CURRENT', 'PROCESSING_NOT_ALLOWED')))).toEqual({
      cause: 'PURPOSE_NOT_CURRENT',
      kind: 'Indeterminate',
    });
    for (const cause of [
      'CHANNEL_NOT_COVERED',
      'CONTEXT_NOT_CURRENT',
      'DATA_CATEGORY_OUTSIDE_USE',
      'RECIPIENT_MISMATCH',
      'SUBJECT_NOT_FOUND',
    ] as const) {
      expect(verdictSummary(verdictOf(notEvaluated(cause)))).toEqual({
        cause: 'CONTEXT_NOT_SUPPORTED',
        kind: 'Indeterminate',
      });
    }
    // None of them is a prohibition, and an absent or retired purpose is not reported as missing evidence.
    expect(JSON.stringify(verdictOf(notEvaluated('INTENDED_USE_NOT_CURRENT', 'PROCESSING_NOT_ALLOWED')))).not.toContain(
      'EVIDENCE_MISSING',
    );
  });

  it.effect('Scenario: an ambiguous context and a retired purpose stop under their own categories', () =>
    Effect.gen(function* ownerReasons() {
      const ambiguous = yield* assess({
        'recipient-a': privacyVerdict(verdictOf(notEvaluated('MULTIPLE_CONTEXTS'))),
      }).run;
      const retired = yield* assess({
        'recipient-a': privacyVerdict(verdictOf(notEvaluated('INTENDED_USE_NOT_CURRENT', 'PROCESSING_NOT_ALLOWED'))),
      }).run;

      expect(privacySuppressionReasons(ambiguous)).toEqual([
        { category: 'PRIVACY_CONTEXT_AMBIGUOUS', cause: 'CONTEXT_AMBIGUOUS', proven: false },
      ]);
      expect(privacySuppressionReasons(retired)).toEqual([
        { category: 'PRIVACY_INDETERMINATE', cause: 'PURPOSE_NOT_CURRENT', proven: false },
      ]);
      expect(privacyEvidenceOf(retired)).toBe('INDETERMINATE');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect(
    'Scenario: an owner decision for another use than the question is never applied (stale or foreign evidence)',
    () =>
      Effect.gen(function* foreignEvidence() {
        const document = evidenceDocument('ALLOWED');
        const foreign = owner({
          ...echoOfSent,
          evaluatedAt: EVALUATED_AT,
          evidence: {
            ...document,
            evaluatedScope: { ...document.evaluatedScope, subjectRef: { resourceId: 'fixture-another-subject' } },
          },
          outcome: 'ALLOWED',
        });
        const double = privacyGateDouble({ 'recipient-a': () => Effect.succeed(verdictOf(foreign)) });
        const assessment = yield* assessPrivacyEligibility(queryFor('recipient-a')).pipe(
          Effect.provideContext(double.context),
        );

        expect(assessmentSummary(assessment)).toEqual({ cause: 'EVIDENCE_SCOPE_MISMATCH', kind: 'Indeterminate' });
      }).pipe(withStandInDatabaseClock),
  );
});

describe('#1396 Rule: two Auth identities with one address stay two subjects (pre-verification, AC-12)', () => {
  it.effect('Scenario: the second identity result is not applied to the first and no Party is created by address', () =>
    Effect.gen(function* sharedAddress() {
      // Privacy has a context only for the second occurrence; the first is located by its own occurrence record.
      const double = privacyGateDouble({
        'identity-one': () => Effect.succeed(verdictOf(deniedResponse('AUTHORITY_NOT_CURRENT'))),
        'identity-two': privacyAllowed,
      });
      const run = (recipientId: string) =>
        assessPrivacyEligibility(queryFor(recipientId)).pipe(Effect.provideContext(double.context));

      expect(assessmentSummary(yield* run('identity-one'))).toEqual({
        cause: 'CONTEXT_NOT_SUPPORTED',
        kind: 'Indeterminate',
      });
      expect(assessmentSummary(yield* run('identity-two'))).toEqual({ kind: 'Allowed' });
      // Nothing that was asked carries an address: subjects are located by owner-qualified records only.
      expect(JSON.stringify(double.queries)).not.toContain('@');
    }).pipe(withStandInDatabaseClock),
  );
});

const candidateStatus = ({ recipient }: MessageIntentCandidate) =>
  RecipientDecision.$match(recipient, { Eligible: () => 'ELIGIBLE', Suppressed: ({ reason }) => reason });

const decisionWith = (answers: Readonly<Record<string, PrivacyAnswer>>) =>
  Effect.gen(function* decisionWithPrivacy() {
    const input = evaluationInput(type, [binding(FIXTURE_ORIGINAL_ROLE, 'recipient-a', 'contact-a')]);
    const evaluated = yield* assessRecipients(input).pipe(
      Effect.provideContext(gateDouble({ 'contact-a': usable() }).context),
    );
    const assessment = yield* assessPrivacyEligibility(queryFor('recipient-a')).pipe(
      Effect.provideContext(privacyGateDouble(answers).context),
    );
    const decision = decideOrThrow(
      fixtureRegistry(type),
      input.request,
      fixtureContext(
        evaluated.map(({ assessment: recipient }) =>
          recipientFactOf(recipient, input.request, privacyEvidenceOf(assessment)),
        ),
      ),
    );
    return CommunicationOutcome.$match(decision.outcome, {
      Candidates: ({ candidates }) => candidates.map(candidateStatus),
      NoMessage: () => ['NO_MESSAGE'],
    });
  });

describe('#1396 Rule: Privacy evidence feeds the Communication Decision without redesigning it', () => {
  it.effect('Scenario: only an evidenced ALLOWED makes the candidate eligible', () =>
    Effect.gen(function* onlyAllowed() {
      expect(yield* decisionWith({ 'recipient-a': privacyAllowed })).toEqual(['ELIGIBLE']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect.each([
    ['NOT_ALLOWED', privacyNotAllowed(), 'PRIVACY_NOT_ALLOWED'],
    ['INDETERMINATE', privacyIndeterminate, 'PRIVACY_INDETERMINATE'],
    ['an authorization failure', privacyUnavailable('AUTHORIZATION_DENIED'), 'PRIVACY_ACCESS_DENIED'],
    ['an owner outage', privacyUnavailable('OWNER_UNAVAILABLE'), 'PRIVACY_AUTHORITY_UNAVAILABLE'],
    ['an ambiguous context', privacyUnavailable('CONTEXT_AMBIGUOUS'), 'PRIVACY_CONTEXT_AMBIGUOUS'],
  ] as const)(
    'Scenario: %s stops the candidate as %s and only a proven prohibition is NOT_ALLOWED',
    ([, answer, reason]) =>
      Effect.gen(function* stops() {
        expect(yield* decisionWith({ 'recipient-a': answer })).toEqual([reason]);
      }).pipe(withStandInDatabaseClock),
  );
});
