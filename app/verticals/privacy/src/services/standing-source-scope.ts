import type { OperationalScope } from '@app/core-runtime';
import { DateTime, Effect, Option, Schema } from 'effect';

import {
  latestPrivacyApplicabilityDecisionsForExactAuthorities,
  privacyApplicabilityDecisionsAreEquivalent,
  resolvePrivacyApplicability,
  PrivacyApplicabilityAuthoritySchema,
} from '../../shared/domain/privacy-applicability.ts';
import type {
  PrivacyApplicabilityDecision,
  PrivacyApplicabilityPolicy,
  PrivacyApplicabilityScope,
} from '../../shared/domain/privacy-applicability.ts';
import { currentLegalBasisAssignment } from '../../shared/domain/privacy-legal-basis.ts';
import { currentScopeControllers } from '../../shared/domain/privacy-responsibility-assignment.ts';
import { sourceProcessingApplicabilityScope } from '../../shared/domain/privacy-source-processing-authorization.ts';
import type { SourceProcessingAuthorization } from '../../shared/domain/privacy-source-processing-authorization.ts';
import { isPrivacyInstantAfter, isPrivacyInstantAtOrBefore } from '../../shared/domain/privacy-subject.ts';
import type { ProcessingPurpose } from '../../shared/domain/processing-purpose.ts';
import { PrivacyOperationPersistenceError } from '../persistence/privacy-operation-repository.ts';
import type { PrivacyOperationRepositoryService } from '../persistence/privacy-operation-repository.ts';
import type { ProcessingPurposeRepositoryService } from '../persistence/processing-purpose-repository.ts';

/*
 * Whether the governed facts a standing authorization pins are still the current ones. The eligibility Read and the
 * source admission use these same rules, so an admission never writes under a scope the Read would refuse.
 */

const authorityEquivalent = Schema.toEquivalence(PrivacyApplicabilityAuthoritySchema);

/** The applicability receipt is re-resolved on every check; it only has to outlive this one evaluation. */
const applicabilityReceiptLifetime = { minutes: 1 } as const;

export const standingApplicabilityAuthority = (authorization: SourceProcessingAuthorization, evaluatedAt: string) => ({
  asOf: evaluatedAt,
  authority: authorization.applicability.authority,
  decisionEvaluatedAt: authorization.applicability.evaluatedAt,
  decisionOutcome: 'APPLICABLE' as const,
  decisionRef: authorization.applicability.decisionRef,
  evidenceRefs: authorization.applicability.evidenceRefs,
  receiptRef: authorization.applicability.receiptRef,
  scope: sourceProcessingApplicabilityScope(authorization.scopeTemplate),
  status: 'CURRENT' as const,
  validUntil: DateTime.makeUnsafe(evaluatedAt).pipe(DateTime.add(applicabilityReceiptLifetime), DateTime.formatIso),
});

/** The authorization's Controller assignment is still the one Controller of its processing scope. */
export const hasCurrentGrantController = Effect.fn('Privacy.hasCurrentGrantController')(function* currentController(
  authorization: SourceProcessingAuthorization,
  tenantId: string,
  repository: Pick<PrivacyOperationRepositoryService, 'listResponsibilities'>,
  evaluatedAt: string,
) {
  const controllers = currentScopeControllers(
    yield* repository.listResponsibilities(tenantId, authorization.legalEntityId),
    authorization.scopeTemplate.processingScopeRef,
    evaluatedAt,
  );
  const [controller] = controllers;
  const expected = authorization.applicability.authority.controllerRef;
  return (
    controllers.length === 1 &&
    controller !== undefined &&
    authorization.responsibilityAssignmentRefs.some(
      (ref) => ref.resourceId === controller.assignmentRef.resourceId && ref.tenantId === tenantId,
    ) &&
    controller.holder.holder.tenantId === tenantId &&
    controller.holder.holder.resourceId === expected.resourceId &&
    controller.holder.holder.moduleId === expected.moduleId &&
    controller.holder.holder.resourceType === expected.resourceType
  );
});

/** The version is the one version in force of an active Processing Purpose. */
export const isCurrentPurposeVersion = (
  purpose: Option.Option<ProcessingPurpose>,
  versionId: string,
  evaluatedAt: string,
): boolean => {
  if (Option.isNone(purpose) || purpose.value.lifecycle !== 'ACTIVE') {
    return false;
  }
  const versions = purpose.value.versions.filter(
    (version) =>
      isPrivacyInstantAtOrBefore(version.effectiveFrom, evaluatedAt) &&
      (version.effectiveTo === null || isPrivacyInstantAfter(version.effectiveTo, evaluatedAt)),
  );
  return versions.length === 1 && versions[0]?.versionId === versionId;
};

/** The decision the authority names is still the latest one and the current policies still reach it. */
export const isCurrentApplicability = (
  authority: {
    readonly authority: SourceProcessingAuthorization['applicability']['authority'];
    readonly decisionEvaluatedAt: string;
    readonly evidenceRefs: readonly string[];
    readonly receiptRef: string;
    readonly scope: PrivacyApplicabilityScope;
  },
  history: readonly PrivacyApplicabilityDecision[],
  policies: readonly PrivacyApplicabilityPolicy[],
  evaluatedAt: string,
): boolean => {
  const latest = latestPrivacyApplicabilityDecisionsForExactAuthorities(history, authority.scope, evaluatedAt).filter(
    (decision) => decision.authority !== undefined && authorityEquivalent(decision.authority, authority.authority),
  );
  const [decision] = latest;
  if (
    latest.length !== 1 ||
    decision === undefined ||
    decision.evaluatedAt !== authority.decisionEvaluatedAt ||
    decision.outcome !== 'APPLICABLE'
  ) {
    return false;
  }
  const reevaluated = resolvePrivacyApplicability({
    authority: authority.authority,
    authorityEvidenceRefs: authority.evidenceRefs,
    authorityReceiptRef: authority.receiptRef,
    evaluatedAt,
    policies,
    proposedActivity: decision.proposedActivity,
    responsibilityAssignmentRefs: decision.responsibilityAssignmentRefs,
    scope: authority.scope,
  });
  return privacyApplicabilityDecisionsAreEquivalent({ ...reevaluated, evaluatedAt: decision.evaluatedAt }, decision);
};

export const processingPurposeUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new PrivacyOperationPersistenceError({
      code: 'privacy_operation_persistence_unavailable',
      reason: 'Processing Purpose authority is temporarily unavailable',
    }),
    'cause',
    { configurable: true, value: cause },
  );

interface StandingScopeLedgers {
  readonly purposes: Pick<ProcessingPurposeRepositoryService, 'get'>;
  readonly repository: Pick<
    PrivacyOperationRepositoryService,
    'listApplicabilityDecisions' | 'listApplicabilityPolicies' | 'listLegalBasisAssignments' | 'listResponsibilities'
  >;
}

/** The eligibility Read's own denial reason for a stale fact of the route template. */
export const StandingScopeStalenessSchema = Schema.Literals(['AUTHORITY_NOT_CURRENT', 'PROCESSING_NOT_ALLOWED']);
export type StandingScopeStaleness = typeof StandingScopeStalenessSchema.Type;

/**
 * Controller, purpose version, applicability and legal basis of the route template, none of which names a subject. The
 * first stale one decides the reason, in the order the Read checks them.
 */
export const standingScopeStaleness = Effect.fn('Privacy.standingScopeStaleness')(function* staleness(
  authorization: SourceProcessingAuthorization,
  scope: Pick<OperationalScope, 'tenantId'>,
  { purposes, repository }: StandingScopeLedgers,
  evaluatedAt: string,
) {
  const { tenantId } = scope;
  const { legalEntityId, scopeTemplate } = authorization;
  // One owner transaction serves every ledger, so they are read one at a time.
  const { bases, controller, history, policies, purpose } = yield* Effect.all(
    {
      bases: repository.listLegalBasisAssignments(tenantId, legalEntityId),
      controller: hasCurrentGrantController(authorization, tenantId, repository, evaluatedAt),
      history: repository.listApplicabilityDecisions(tenantId, legalEntityId),
      policies: repository.listApplicabilityPolicies(tenantId, legalEntityId),
      purpose: purposes
        .get(tenantId, legalEntityId, scopeTemplate.purposeRef)
        .pipe(Effect.mapError(processingPurposeUnavailable)),
    },
    { concurrency: 1 },
  );
  let stale: StandingScopeStaleness | undefined;
  if (!controller) {
    stale = 'AUTHORITY_NOT_CURRENT';
  } else if (!isCurrentPurposeVersion(purpose, scopeTemplate.purposeVersionId, evaluatedAt)) {
    stale = 'PROCESSING_NOT_ALLOWED';
  } else if (
    !isCurrentApplicability(standingApplicabilityAuthority(authorization, evaluatedAt), history, policies, evaluatedAt)
  ) {
    stale = 'AUTHORITY_NOT_CURRENT';
  } else if (currentLegalBasisAssignment(bases, scopeTemplate, evaluatedAt) === undefined) {
    stale = 'PROCESSING_NOT_ALLOWED';
  }
  return Option.fromUndefinedOr(stale);
});
