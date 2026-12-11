import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  createPrivacyEligibilityEvidence,
  evaluatePrivacyEligibility as evaluatePrivacyEligibilityWithoutTrustedScope,
  resolvePrivacyEligibilityInputs as resolvePrivacyEligibilityInputsWithoutTrustedScope,
  assessPrivacyEligibilityBoundary,
  privacyEligibilityDecisionRevision,
  reconcilePrivacyEligibilityHandoff,
  validatePrivacyApplicabilityEligibilityAuthorityResult,
  standingConsentRefusal,
} from '../../shared/domain/privacy-processing-eligibility.ts';
import {
  PrivacyApplicabilityAuthoritySchema,
  PrivacyApplicabilityDecisionSchema,
  PrivacyApplicabilityEligibilityAuthorityResultSchema,
} from '../../shared/domain/privacy-applicability.ts';
import type { ConsentDecision } from '../../shared/domain/privacy-consent-decision.ts';
import type { IntendedProcessingScope } from '../../shared/domain/privacy-processing-eligibility.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const legalEntityId = '00000000-0000-4000-8000-000000000009';
const purposeVersionId = '00000000-0000-4000-8000-000000000010';
const scope: IntendedProcessingScope = {
  controllerRef: 'controller:one',
  dataCategoryRefs: ['category:email'],
  operation: 'send-email',
  processingScopeRef: { scopeId: 'scope:one', scopeType: 'privacy.processing-scope' },
  purposeRef: 'purpose:marketing',
  purposeVersionId,
  recipientRefs: ['recipient:mail'],
  subjectRef: {
    moduleId: 'privacy.core',
    resourceId: 'subject:one',
    resourceType: 'privacy.core.privacy-subject',
    tenantId,
  },
};
const currentness = {
  authoritative: true,
  observedAt: '2026-01-01T00:00:00Z',
  revision: 'rev:one',
  sourceRef: 'source:one',
};
const applicabilityScope = {
  facts: [
    { dimension: 'CONTROLLER_SCOPE' as const, value: scope.controllerRef },
    ...scope.dataCategoryRefs.map((value) => ({ dimension: 'CATEGORY' as const, value })),
    { dimension: 'PROCESSING_PURPOSE' as const, value: scope.purposeRef },
    { dimension: 'PROCESSING_PURPOSE_VERSION' as const, value: scope.purposeVersionId },
  ],
  operation: scope.operation,
  processingScopeRef: scope.processingScopeRef,
};
const applicability = Schema.decodeUnknownSync(PrivacyApplicabilityDecisionSchema)({
  authority: {
    controllerRef: {
      moduleId: 'privacy.core',
      resourceId: scope.controllerRef,
      resourceType: 'privacy.core.controller',
      tenantId,
    },
    legalEntityId,
    purposeRef: {
      moduleId: 'privacy.core',
      resourceId: scope.purposeRef,
      resourceType: 'privacy.core.processing-purpose',
      tenantId,
    },
    purposeVersionRef: {
      moduleId: 'privacy.core',
      resourceId: scope.purposeVersionId,
      resourceType: 'privacy.core.processing-purpose-version',
      tenantId,
    },
    tenantId,
  },
  evaluatedAt: '2026-01-01T00:00:00Z',
  evaluatedScope: applicabilityScope,
  evidenceRefs: ['evidence:one'],
  outcome: 'APPLICABLE' as const,
  policyIdentities: [],
  proposedActivity: true,
  reasonCodes: ['explicit_policy_match'],
  responsibilityAssignmentRefs: [],
});
const applicabilityAuthority = Schema.decodeUnknownSync(PrivacyApplicabilityAuthoritySchema)({
  controllerRef: {
    moduleId: 'privacy.core',
    resourceId: scope.controllerRef,
    resourceType: 'privacy.core.controller',
    tenantId,
  },
  legalEntityId,
  purposeRef: {
    moduleId: 'privacy.core',
    resourceId: scope.purposeRef,
    resourceType: 'privacy.core.processing-purpose',
    tenantId,
  },
  purposeVersionRef: {
    moduleId: 'privacy.core',
    resourceId: scope.purposeVersionId,
    resourceType: 'privacy.core.processing-purpose-version',
    tenantId,
  },
  tenantId,
});
const eligibilityAuthorityScope = {
  facts: [
    { dimension: 'CONTROLLER_SCOPE' as const, value: scope.controllerRef },
    ...scope.dataCategoryRefs.map((value) => ({ dimension: 'CATEGORY' as const, value })),
    { dimension: 'PRIVACY_SUBJECT' as const, value: scope.subjectRef.resourceId },
    ...scope.recipientRefs.map((value) => ({ dimension: 'RECIPIENT' as const, value })),
    { dimension: 'PROCESSING_PURPOSE' as const, value: scope.purposeRef },
    { dimension: 'PROCESSING_PURPOSE_VERSION' as const, value: scope.purposeVersionId },
  ],
  operation: scope.operation,
  processingScopeRef: scope.processingScopeRef,
};
const persistedEligibilityApplicability = Schema.decodeUnknownSync(PrivacyApplicabilityDecisionSchema)({
  ...applicability,
  authority: applicabilityAuthority,
  authorityEvidenceRefs: ['authority-evidence:one'],
  authorityReceiptRef: 'authority-receipt:one',
  evaluatedScope: eligibilityAuthorityScope,
});
const eligibilityAuthorityResult = Schema.decodeUnknownSync(PrivacyApplicabilityEligibilityAuthorityResultSchema)({
  asOf: '2026-01-02T00:00:00Z',
  authority: applicabilityAuthority,
  decisionEvaluatedAt: '2026-01-01T00:00:00Z',
  decisionOutcome: 'APPLICABLE',
  decisionRef: 'decision:applicability:one',
  evidenceRefs: ['authority-evidence:one'],
  receiptRef: 'authority-receipt:one',
  scope: eligibilityAuthorityScope,
  status: 'CURRENT',
  validUntil: '2026-01-03T00:00:00Z',
});
type EligibilityInput = Parameters<typeof evaluatePrivacyEligibilityWithoutTrustedScope>[0];
type EligibilityInputWithoutTrustedScope = Omit<EligibilityInput, 'legalEntityId' | 'tenantId'>;
const withTrustedScope = (input: EligibilityInputWithoutTrustedScope): EligibilityInput => ({
  ...input,
  legalEntityId,
  tenantId,
});
const evaluatePrivacyEligibility = (input: EligibilityInputWithoutTrustedScope) =>
  evaluatePrivacyEligibilityWithoutTrustedScope(withTrustedScope(input));
const resolvePrivacyEligibilityInputs = (input: EligibilityInputWithoutTrustedScope) =>
  resolvePrivacyEligibilityInputsWithoutTrustedScope(withTrustedScope(input));
const noObjection = { currentness, objectionRef: 'objection:none', scope, status: 'ABSENT' as const };
const noRestriction = { currentness, restrictionRef: 'restriction:none', scope, status: 'ABSENT' as const };
const consentDecision = (decision: ConsentDecision['decision']): ConsentDecision => ({
  actorEvidence: {
    actor: {
      principalId: '00000000-0000-4000-8000-000000000002',
      tenantId: '00000000-0000-4000-8000-000000000001',
    },
    attributedAt: '2026-01-01T00:00:00Z',
    authMethod: 'session',
    impersonatedBy: null,
  },
  decision,
  decisionId: `decision:${decision.toLowerCase()}`,
  effectiveAt: '2026-01-01T00:00:00Z',
  flowEvidenceRefs: ['flow:one'],
  noticeEvidenceRefs: ['notice-provision:one'],
  provenanceRefs: ['action:one'],
  recordedAt: '2026-01-01T00:00:00Z',
  scope: {
    controllerRef: scope.controllerRef,
    materialDimensions: [],
    privacySubjectRef: {
      moduleId: 'privacy.core',
      resourceId: 'subject:one',
      resourceType: 'privacy.core.privacy-subject',
      tenantId: '00000000-0000-4000-8000-000000000001',
    },
    processingPurposeRef: {
      moduleId: 'privacy.core',
      resourceId: scope.purposeRef,
      resourceType: 'privacy.core.processing-purpose',
      tenantId: '00000000-0000-4000-8000-000000000001',
    },
    purposeMeaning: 'Send marketing email',
    purposeVersionRef: scope.purposeVersionId,
    scopeRef: scope.processingScopeRef.scopeId,
  },
});

describe('privacy processing eligibility input resolution', () => {
  it('allows the exact Subject Current grant when every mandatory input is current', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: consentDecision('GRANTED'),
      consentCurrentness: currentness,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    expect(result.outcome).toBe('ALLOWED');
  });

  it('preserves unavailable consent history instead of declaring that no Consent exists', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: { ...currentness, authoritative: false, revision: 'subject-binding-conflict' },
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    expect(result.outcome).toBe('INDETERMINATE');
    expect(result.inputResolutions.consent.state).toBe('UNAVAILABLE');
  });

  it('never uses another typed Subject grant or withdrawal as evidence for the intended Subject', () => {
    for (const decision of ['GRANTED', 'WITHDRAWN'] as const) {
      const consent = consentDecision(decision);
      for (const subjectRef of [
        { ...consent.scope.privacySubjectRef, resourceId: 'subject:other' },
        { ...consent.scope.privacySubjectRef, tenantId: '00000000-0000-4000-8000-000000000099' },
      ]) {
        const result = evaluatePrivacyEligibility({
          applicability,
          applicabilityCurrentness: currentness,
          applicabilityScope,
          asOf: '2026-01-02T00:00:00Z',
          consent: { ...consent, scope: { ...consent.scope, privacySubjectRef: subjectRef } },
          consentCurrentness: currentness,
          intendedScope: scope,
          legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
          objection: noObjection,
          restriction: noRestriction,
        });
        expect(result.outcome).toBe('INDETERMINATE');
        expect(result.inputResolutions.consent).toMatchObject({ reason: 'consent_scope_mismatch', state: 'STALE' });
      }
    }
  });

  it('rejects changed trusted facts even when an older APPLICABLE decision exists', () => {
    const changedFactsAuthority = {
      ...eligibilityAuthorityResult,
      scope: {
        ...eligibilityAuthorityResult.scope,
        facts: eligibilityAuthorityResult.scope.facts.map((fact) =>
          fact.dimension === 'CATEGORY' ? { ...fact, value: 'category:changed' } : fact,
        ),
      },
    };

    expect(
      validatePrivacyApplicabilityEligibilityAuthorityResult({
        asOf: eligibilityAuthorityResult.asOf,
        authorityResult: changedFactsAuthority,
        decision: persistedEligibilityApplicability,
        decisionRef: eligibilityAuthorityResult.decisionRef,
        intendedScope: scope,
        legalEntityId,
        tenantId,
      }),
    ).toContain('exact intended use');
  });

  it('rejects historical replay when authority supplies no validUntil', () => {
    const { validUntil: _validUntil, ...historicalAuthority } = eligibilityAuthorityResult;

    expect(
      validatePrivacyApplicabilityEligibilityAuthorityResult({
        asOf: eligibilityAuthorityResult.asOf,
        authorityResult: historicalAuthority,
        decision: persistedEligibilityApplicability,
        decisionRef: eligibilityAuthorityResult.decisionRef,
        intendedScope: scope,
        legalEntityId,
        tenantId,
      }),
    ).toContain('validUntil');
  });

  it('compares the complete applicability scope instead of filling missing facts from the intended scope', () => {
    const input = {
      applicability: {
        ...applicability,
        evaluatedScope: {
          ...applicabilityScope,
          facts: applicabilityScope.facts.map((fact) =>
            fact.dimension === 'CONTROLLER_SCOPE' ? { ...fact, value: 'controller:other' } : fact,
          ),
        },
      },
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: null,
      restriction: null,
    };

    expect(resolvePrivacyEligibilityInputs(input).applicability).toMatchObject({
      reason: 'applicability_scope_mismatch',
      state: 'STALE',
    });
  });

  it('requires exact scope and authoritative currentness for every supplied input', () => {
    const result = resolvePrivacyEligibilityInputs({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
      objection: null,
      restriction: null,
    });
    expect(result.applicability.state).toBe('CURRENT');
    expect(result.legalBasis.state).toBe('CURRENT');
    expect(result.consent.state).toBe('ABSENT');
  });

  it('fails closed for applicability authority from another exact use', () => {
    const baseAuthority = applicability.authority;
    expect(baseAuthority).toBeDefined();
    if (baseAuthority === undefined) {
      return;
    }
    const foreignAuthorities = [
      { ...baseAuthority, controllerRef: { ...baseAuthority.controllerRef, resourceId: 'controller:other' } },
      {
        ...baseAuthority,
        purposeRef: { ...baseAuthority.purposeRef, resourceId: 'purpose:other' },
      },
      {
        ...baseAuthority,
        purposeVersionRef: {
          ...baseAuthority.purposeVersionRef,
          resourceId: '00000000-0000-4000-8000-000000000011',
        },
      },
      { ...baseAuthority, tenantId: '00000000-0000-4000-8000-000000000012' },
      { ...baseAuthority, legalEntityId: '00000000-0000-4000-8000-000000000013' },
    ];

    for (const authority of foreignAuthorities) {
      const foreignApplicability = Schema.decodeUnknownSync(PrivacyApplicabilityDecisionSchema)({
        ...applicability,
        authority,
      });
      const result = evaluatePrivacyEligibility({
        applicability: foreignApplicability,
        applicabilityCurrentness: currentness,
        applicabilityScope,
        asOf: '2026-01-02T00:00:00Z',
        consent: null,
        consentCurrentness: null,
        intendedScope: scope,
        legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
        objection: noObjection,
        restriction: noRestriction,
      });
      expect(result.outcome).toBe('INDETERMINATE');
      expect(result.inputResolutions.applicability).toMatchObject({
        reason: 'applicability_authority_mismatch',
        state: 'STALE',
      });
    }
  });

  it('fails closed on mismatched scope, stale observation, and non-authoritative source', () => {
    const result = resolvePrivacyEligibilityInputs({
      applicability: { ...applicability, evaluatedScope: { ...applicability.evaluatedScope, operation: 'delete' } },
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: {
        basisRef: 'legal-basis:contract',
        basisVersion: 'v1',
        currentness: { ...currentness, authoritative: false },
        scope: { ...scope, purposeRef: 'purpose:other' },
      },
      objection: null,
      restriction: null,
    });
    expect(result.applicability.state).toBe('STALE');
    expect(result.legalBasis.state).toBe('STALE');
  });

  it('returns ALLOWED only when applicability and every mandatory input is current', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    expect(result.outcome).toBe('ALLOWED');
  });

  it('fails closed when objection or restriction absence is not authoritative and current', () => {
    const absent = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: null,
      restriction: null,
    });
    const unavailable = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: {
        ...noObjection,
        currentness: { ...currentness, authoritative: false },
      },
      restriction: noRestriction,
    });

    expect(absent).toMatchObject({
      outcome: 'INDETERMINATE',
      reasonCodes: expect.arrayContaining(['objection_objection_absent', 'restriction_restriction_absent']),
    });
    expect(unavailable).toMatchObject({
      outcome: 'INDETERMINATE',
      reasonCodes: expect.arrayContaining(['objection_source_not_authoritative']),
    });
  });

  it('returns INDETERMINATE for missing or unavailable mandatory inputs', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    expect(result.outcome).toBe('INDETERMINATE');
    expect(result.reasonCodes).toContain('consent_consent_absent');
  });

  it('gives a reliable exact-scope blocker precedence over unknown mandatory inputs', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: {
        basisRef: 'legal-basis:contract',
        basisVersion: 'v1',
        currentness: { ...currentness, authoritative: false },
        scope,
      },
      objection: { currentness, objectionRef: 'objection:one', scope, status: 'ACTIVE' },
      restriction: null,
    });
    expect(result.outcome).toBe('NOT_ALLOWED');
    expect(result.reasonCodes).toEqual(['processing_objection_active']);
  });

  it('does not turn conflicting applicability into an allow', () => {
    const result = evaluatePrivacyEligibility({
      applicability: { ...applicability, outcome: 'CONFLICT' },
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    expect(result.outcome).toBe('INDETERMINATE');
  });

  it('creates durable evidence from the decision without copying personal-data payloads', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    const evidence = createPrivacyEligibilityEvidence({
      authoritativeReferences: [
        { kind: 'purpose-version', reference: scope.purposeVersionId, revision: '1' },
        { kind: 'legal-basis-assignment', reference: 'legal-basis-assignment:one', revision: '1' },
      ],
      outcome: result,
      policyRevisions: [{ policyRef: 'privacy.applicability.eu-eea.v1', revision: '1' }],
    });
    expect(evidence.trustedDecisionTime).toBe(result.evaluatedAt);
    expect(evidence.evaluatedScope).toEqual(scope);
    expect(evidence.policyRevisions).toEqual([{ policyRef: 'privacy.applicability.eu-eea.v1', revision: '1' }]);
    expect(evidence.currentnessConditions).toHaveLength(5);
    expect(evidence.currentnessConditions.find(({ input }) => input === 'legalBasis')?.state).toBe('CURRENT');
    expect('personalData' in evidence).toBe(false);
  });

  it('retains a historical blocker and currentness reason instead of recomputing it', () => {
    const result = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: { currentness, objectionRef: 'objection:one', scope, status: 'ACTIVE' },
      restriction: noRestriction,
    });
    const evidence = createPrivacyEligibilityEvidence({ outcome: result });
    expect(evidence.outcome).toBe('NOT_ALLOWED');
    expect(evidence.reasonCodes).toEqual(['processing_objection_active']);
    expect(evidence.currentnessConditions.find(({ input }) => input === 'objection')?.revision).toBe('rev:one');
  });

  it('requires the consumer-declared recheck at its last controllable boundary', () => {
    const decision = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    const contract = {
      consumerRef: 'consumer:mailer',
      invalidationBehavior: 'RECHECK_BEFORE_BOUNDARY' as const,
      lastControllableBoundary: 'before-send',
      operationRef: 'send-email',
      recheckRequiredAtBoundary: true,
    };
    expect(assessPrivacyEligibilityBoundary({ boundary: 'before-send', contract, decision }).result).toBe(
      'RECHECK_REQUIRED',
    );
    expect(
      assessPrivacyEligibilityBoundary({ boundary: 'before-send', contract, decision, latest: decision }).result,
    ).toBe('REUSE_ALLOWED');
    expect(
      assessPrivacyEligibilityBoundary({ boundary: 'after-send', contract, decision, latest: decision }).result,
    ).toBe('STOPPED');
  });

  it('includes the evaluated scope in the decision revision', () => {
    const decision = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    const changedScope = {
      ...decision,
      evaluatedScope: { ...scope, recipientRefs: ['recipient:archive'] },
    };

    expect(privacyEligibilityDecisionRevision(changedScope)).not.toBe(privacyEligibilityDecisionRevision(decision));
  });

  it('stops a boundary crossing when the consumer operation differs from the evaluated operation', () => {
    const decision = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    const result = assessPrivacyEligibilityBoundary({
      boundary: 'before-delete',
      contract: {
        consumerRef: 'consumer:eraser',
        invalidationBehavior: 'STOP_BEFORE_BOUNDARY',
        lastControllableBoundary: 'before-delete',
        operationRef: 'delete',
        recheckRequiredAtBoundary: false,
      },
      decision,
    });

    expect(result).toMatchObject({
      reason: 'operation_not_evaluated_for_consumer',
      result: 'STOPPED',
    });
  });

  it('invalidates a decision when a concurrent privacy revision changes before handoff', () => {
    const decision = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:contract', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    const changed = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: { ...currentness, revision: 'rev:two' },
      applicabilityScope,
      asOf: '2026-01-03T00:00:00Z',
      consent: null,
      consentCurrentness: null,
      intendedScope: scope,
      legalBasis: {
        basisRef: 'legal-basis:contract',
        basisVersion: 'v1',
        currentness: { ...currentness, revision: 'rev:two' },
        scope,
      },
      objection: noObjection,
      restriction: noRestriction,
    });
    const contract = {
      consumerRef: 'consumer:mailer',
      invalidationBehavior: 'RECHECK_BEFORE_BOUNDARY' as const,
      lastControllableBoundary: 'before-send',
      operationRef: 'send-email',
      recheckRequiredAtBoundary: false,
    };
    expect(
      assessPrivacyEligibilityBoundary({
        boundary: 'before-send',
        contract,
        decision,
        decisionRevision: privacyEligibilityDecisionRevision(decision),
        latest: changed,
      }).result,
    ).toBe('RECHECK_REQUIRED');
  });

  it('invalidates queued work when withdrawal, objection, or intervention currentness wins a race', () => {
    const granted = consentDecision('GRANTED');
    const decision = evaluatePrivacyEligibility({
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-02T00:00:00Z',
      consent: granted,
      consentCurrentness: currentness,
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
      objection: noObjection,
      restriction: noRestriction,
    });
    const latestInputs = {
      applicability,
      applicabilityCurrentness: currentness,
      applicabilityScope,
      asOf: '2026-01-03T00:00:00Z',
      consentCurrentness: { ...currentness, revision: 'consent:two' },
      intendedScope: scope,
      legalBasis: { basisRef: 'legal-basis:consent', basisVersion: 'v1', currentness, scope },
      restriction: noRestriction,
    };
    const withdrawn = evaluatePrivacyEligibility({
      ...latestInputs,
      consent: consentDecision('WITHDRAWN'),
      objection: noObjection,
    });
    const objected = evaluatePrivacyEligibility({
      ...latestInputs,
      consent: granted,
      objection: {
        currentness: { ...currentness, revision: 'objection:two' },
        objectionRef: 'objection:active',
        scope,
        status: 'ACTIVE',
      },
    });
    const interventionUnknown = evaluatePrivacyEligibility({
      ...latestInputs,
      consent: granted,
      objection: {
        ...noObjection,
        currentness: { ...currentness, authoritative: false, revision: 'objection:unknown' },
      },
    });
    const contract = {
      consumerRef: 'consumer:mailer',
      invalidationBehavior: 'RECHECK_BEFORE_BOUNDARY' as const,
      lastControllableBoundary: 'before-send',
      operationRef: 'send-email',
      recheckRequiredAtBoundary: false,
    };

    expect(decision.outcome).toBe('ALLOWED');
    expect(withdrawn.outcome).toBe('NOT_ALLOWED');
    expect(objected.outcome).toBe('NOT_ALLOWED');
    expect(interventionUnknown.outcome).toBe('INDETERMINATE');
    for (const latest of [withdrawn, objected, interventionUnknown]) {
      expect(assessPrivacyEligibilityBoundary({ boundary: 'before-send', contract, decision, latest }).result).toBe(
        'INVALIDATED',
      );
    }
  });

  it('keeps an indeterminate handoff in reconciliation until the outcome is authoritative', () => {
    const handoff = {
      consumerRef: 'consumer:mailer',
      decisionRevision: 'revision:one',
      handoffRef: 'handoff:one',
      operationRef: 'send-email',
      status: 'PENDING' as const,
    };
    expect(reconcilePrivacyEligibilityHandoff({ handoff, outcome: 'INDETERMINATE' }).status).toBe(
      'RECONCILIATION_REQUIRED',
    );
    expect(reconcilePrivacyEligibilityHandoff({ handoff, outcome: 'SUCCEEDED' }).status).toBe(
      'RECONCILIATION_REQUIRED',
    );
    expect(
      reconcilePrivacyEligibilityHandoff({
        authoritativeDecisionRevision: 'revision:two',
        handoff: { ...handoff, status: 'RECONCILIATION_REQUIRED' },
        outcome: 'SUCCEEDED',
      }).status,
    ).toBe('RECONCILIATION_REQUIRED');
    expect(
      reconcilePrivacyEligibilityHandoff({
        authoritativeDecisionRevision: 'revision:one',
        handoff: { ...handoff, status: 'RECONCILIATION_REQUIRED' },
        outcome: 'SUCCEEDED',
      }).status,
    ).toBe('COMPLETED');
  });

  it('keeps duplicate handoff outcomes terminal and never replays completed work', () => {
    const pending = {
      consumerRef: 'consumer:mailer',
      decisionRevision: 'revision:one',
      handoffRef: 'handoff:duplicate',
      operationRef: 'send-email',
      status: 'PENDING' as const,
    };
    const completed = reconcilePrivacyEligibilityHandoff({
      authoritativeDecisionRevision: 'revision:one',
      handoff: pending,
      outcome: 'SUCCEEDED',
    });
    const duplicate = reconcilePrivacyEligibilityHandoff({ handoff: completed, outcome: 'INDETERMINATE' });

    expect(completed.status).toBe('COMPLETED');
    expect(duplicate).toBe(completed);
  });
});

const standingScopeOf = (scopeId: string): IntendedProcessingScope => ({
  controllerRef: 'controller:one',
  dataCategoryRefs: ['party:name'],
  operation: 'CREATE',
  processingScopeRef: { scopeId, scopeType: 'privacy.processing-scope' },
  purposeRef: 'purpose:one',
  purposeVersionId: 'purpose-version:one',
  recipientRefs: ['party.registry'],
  subjectRef: {
    moduleId: 'privacy.core',
    resourceId: 'subject:one',
    resourceType: 'privacy.core.privacy-subject',
    tenantId: 'tenant:one',
  },
});

describe('standing consent refusal across the authorizations of one route', () => {
  const standing = { operation: 'CREATE', priorScopes: [standingScopeOf('ended')], subjectIds: ['subject:one'] };
  const decided = (
    scopeRef: string,
    decision: ConsentDecision['decision'],
    day: number,
    {
      controllerRef = 'controller:one',
      purposeRef = 'purpose:one',
      purposeVersionRef = 'purpose-version:one',
      subjectId = 'subject:one',
    } = {},
  ): ConsentDecision => {
    const at = `2026-11-0${day}T00:00:00.000Z`;
    return {
      actorEvidence: null,
      decision,
      decisionId: `${scopeRef}:${decision}:${day}`,
      effectiveAt: at,
      flowEvidenceRefs: [],
      noticeEvidenceRefs: ['evidence:notice'],
      provenanceRefs: ['evidence:provenance'],
      recordedAt: at,
      scope: {
        controllerRef,
        materialDimensions: [],
        privacySubjectRef: { ...standingScopeOf(scopeRef).subjectRef, resourceId: subjectId },
        processingPurposeRef: {
          moduleId: 'privacy.core',
          resourceId: purposeRef,
          resourceType: 'privacy.core.processing-purpose',
          tenantId: 'tenant:one',
        },
        purposeMeaning: 'Fixture purpose',
        purposeVersionRef,
        scopeRef,
      },
    };
  };
  const refusalOf = (...decisions: readonly ConsentDecision[]) =>
    standingConsentRefusal(decisions, standingScopeOf('current'), standing, '2026-11-07T00:00:00.000Z');

  it('carries a refusal onto the current scope until a later grant, and ignores others', () => {
    const refused = decided('ended', 'REFUSED', 2);
    expect(refusalOf(refused)).toMatchObject({ decision: 'REFUSED', scope: { scopeRef: 'current' } });
    expect(refusalOf(refused, decided('current', 'GRANTED', 3))).toBeUndefined();
    expect(refusalOf(refused, decided('ended', 'GRANTED', 3))).toBeUndefined();
    expect(refusalOf(refused, decided('current', 'GRANTED', 8))).toMatchObject({ decision: 'REFUSED' });
    expect(refusalOf(refused, decided('current', 'GRANTED', 2))).toMatchObject({ decision: 'REFUSED' });
    expect(refusalOf(decided('unrelated', 'REFUSED', 2))).toBeUndefined();
    expect(refusalOf(decided('ended', 'REFUSED', 2, { subjectId: 'subject:two' }))).toBeUndefined();
  });

  it('counts only the intended purpose, in any version', () => {
    const refused = decided('ended', 'REFUSED', 2);
    const otherPurpose = { purposeRef: 'purpose:two' };
    expect(refusalOf(refused, decided('current', 'GRANTED', 3, otherPurpose))).toMatchObject({ decision: 'REFUSED' });
    expect(refusalOf(decided('ended', 'REFUSED', 2, otherPurpose))).toBeUndefined();
    expect(refusalOf(decided('ended', 'WITHDRAWN', 2, { purposeVersionRef: 'purpose-version:old' }))).toMatchObject({
      decision: 'WITHDRAWN',
      scope: { purposeVersionRef: 'purpose-version:one' },
    });
  });

  it('releases a refusal only by a grant to the intended Controller, and carries it from any Controller', () => {
    const otherController = { controllerRef: 'controller:two' };
    const refused = decided('ended', 'REFUSED', 2, otherController);
    expect(refusalOf(refused)).toMatchObject({ decision: 'REFUSED', scope: { controllerRef: 'controller:one' } });
    expect(refusalOf(refused, decided('current', 'GRANTED', 3, otherController))).toMatchObject({
      decision: 'REFUSED',
    });
    expect(refusalOf(refused, decided('current', 'GRANTED', 3))).toBeUndefined();
  });
});
