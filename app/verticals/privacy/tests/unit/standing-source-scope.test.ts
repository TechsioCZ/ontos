import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PrivacyLegalBasisAssignmentSchema } from '../../shared/domain/privacy-legal-basis.ts';
import type { PrivacyApplicabilityDecision } from '../../shared/domain/privacy-applicability.ts';
import { standingScopeStaleness } from '../../src/services/standing-source-scope.ts';
import { makeStandingSourceFixture } from '../support/standing-source-fixture.ts';

const ids = {
  legalEntityId: '10000000-0000-4000-8000-000000000002',
  principalId: '10000000-0000-4000-8000-000000000003',
  tenantId: '10000000-0000-4000-8000-000000000001',
};
const fixture = makeStandingSourceFixture(ids);
const { authorization, controller, decision, policy, purpose } = fixture;
const { scopeTemplate } = authorization;

/** The approved Legal Basis Assignment of exactly the route template's use, valid for the whole fixture window. */
const basis = Schema.decodeUnknownSync(PrivacyLegalBasisAssignmentSchema)({
  actor: authorization.createdBy,
  applicabilityDecision: decision,
  assignmentRef: {
    moduleId: 'privacy.core',
    resourceId: '10000000-0000-4000-8000-000000000022',
    resourceType: 'privacy.core.legal-basis-assignment',
    tenantId: ids.tenantId,
  },
  basis: 'CONTRACT',
  basisVersion: 'fixture:explicit:1',
  decision: 'APPROVED',
  effectiveFrom: fixture.from,
  effectiveTo: fixture.until,
  provenance: {
    decisionEvidenceRefs: ['fixture:legal-basis'],
    policyRef: policy.policyKey,
    policyVersion: policy.policyVersion,
    reason: 'Fixture legal basis',
    recordedAt: fixture.from,
  },
  scope: {
    controllerRef: scopeTemplate.controllerRef,
    operation: scopeTemplate.operation,
    processingScopeRef: scopeTemplate.processingScopeRef,
    purposeRef: authorization.applicability.authority.purposeRef,
    purposeVersionId: scopeTemplate.purposeVersionId,
  },
});

/** Fake ledgers: each one is what the owner repository would list; nothing else is consulted. */
const staleness = (
  ledgers: {
    readonly history?: readonly PrivacyApplicabilityDecision[];
    readonly policies?: readonly (typeof policy)[];
  } = {},
) =>
  standingScopeStaleness(
    authorization,
    { tenantId: ids.tenantId },
    {
      purposes: { get: () => Effect.succeed(Option.some(purpose)) },
      repository: {
        listApplicabilityDecisions: () => Effect.succeed(ledgers.history ?? [decision]),
        listApplicabilityPolicies: () => Effect.succeed(ledgers.policies ?? [policy]),
        listLegalBasisAssignments: () => Effect.succeed([basis]),
        listResponsibilities: () => Effect.succeed([controller]),
      },
    },
    fixture.evaluatedAt,
  );

describe('standing scope staleness at admission', () => {
  it.effect('finds nothing stale while every pinned fact is still current', () =>
    Effect.gen(function* current() {
      expect(yield* staleness()).toEqual(Option.none());
    }),
  );

  it.effect('refuses an applicability whose policies no longer reach the decision', () =>
    Effect.gen(function* policiesGone() {
      // Everything else is current: Controller, purpose version and legal basis. Only the applicability is not.
      expect(yield* staleness({ policies: [] })).toEqual(Option.some('AUTHORITY_NOT_CURRENT'));
    }),
  );

  it.effect('refuses an applicability decision that a later decision superseded', () =>
    Effect.gen(function* superseded() {
      const later: PrivacyApplicabilityDecision = {
        ...decision,
        evaluatedAt: fixture.evaluatedAt,
        outcome: 'UNRESOLVED',
        reasonCodes: ['policy_missing'],
      };
      expect(yield* staleness({ history: [decision, later] })).toEqual(Option.some('AUTHORITY_NOT_CURRENT'));
    }),
  );
});
