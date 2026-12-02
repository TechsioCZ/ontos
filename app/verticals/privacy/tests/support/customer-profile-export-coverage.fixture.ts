import { ProfileExportContentScopes } from '@app/privacy-contracts/source-processing-eligibility';
import type { ProfileExportField } from '@app/privacy-contracts/source-processing-eligibility';
import { Schema } from 'effect';
import { ProcessingActivitySchema } from '../../shared/domain/processing-activity.ts';
import { PrivacyResponsibilityAssignmentSchema } from '../../shared/domain/privacy-responsibility-assignment.ts';
import { makeSourceProcessingFixture } from './source-processing-fixture.ts';
import type { SourceProcessingFixtureIds } from './source-processing-fixture.ts';

export const profileExportBasisAssignmentId = '10000000-0000-4000-8000-000000000031';

export const makeProfileExportFixture = (ids: SourceProcessingFixtureIds) => {
  const fixture = makeSourceProcessingFixture(ids, '10000000-0000-4000-8000-000000000032');
  const [assignmentRef] = fixture.decision.responsibilityAssignmentRefs;
  const holder = fixture.context.applicabilityAuthority.authority.controllerRef;
  const controller = Schema.decodeUnknownSync(PrivacyResponsibilityAssignmentSchema)({
    actor: { principalId: ids.principalId, tenantId: ids.tenantId },
    assignmentRef,
    effectiveFrom: fixture.from,
    effectiveTo: fixture.until,
    holder: { holder, holderKind: 'LEGAL_ENTITY' },
    provenance: {
      decisionEvidenceRefs: ['synthetic-export-controller'],
      reason: 'Synthetic appointment',
      recordedAt: fixture.from,
    },
    role: 'CONTROLLER',
    scopeRef: fixture.context.intendedScope.processingScopeRef,
  });
  return { ...fixture, controller };
};

/** Explicit synthetic durable Activity, not a statement about production consent or legal basis. */
export const makeProfileExportActivity = (
  fixture: ReturnType<typeof makeProfileExportFixture>,
  bindings: readonly { readonly categoryId: string; readonly field: ProfileExportField }[],
) => {
  const { legalEntityId, tenantId } = fixture.context;
  const privacyModule = fixture.purpose.purposeRef.moduleId;
  const categoryRef = (resourceId: string) => ({
    moduleId: privacyModule,
    resourceId,
    resourceType: 'privacy.core.data-category',
    tenantId,
  });
  const categories = fixture.context.intendedScope.dataCategoryRefs.map(categoryRef);
  const recipients = fixture.context.intendedScope.recipientRefs.map((resourceId) => ({
    moduleId: privacyModule,
    resourceId,
    resourceType: 'privacy.core.recipient',
    tenantId,
  }));
  const system = {
    moduleId: 'party.registry',
    resourceId: 'synthetic-party-owner',
    resourceType: 'party.registry.system-of-record',
    tenantId,
  };
  return Schema.decodeUnknownSync(ProcessingActivitySchema)({
    activityRef: {
      moduleId: privacyModule,
      resourceId: '10000000-0000-4000-8000-000000000030',
      resourceType: 'privacy.core.processing-activity',
      tenantId,
    },
    applicabilityDecisions: [fixture.decision],
    createdAt: fixture.from,
    currentLifecycle: 'EFFECTIVE',
    dataCategoryRefs: categories,
    dataCoverage: bindings.map(({ categoryId, field }) => ({
      dataCategoryRef: categoryRef(categoryId),
      ownerCapability: 'party.registry.customer-profile-export.read',
      ownerModuleId: 'party.registry',
      recordContentScope: ProfileExportContentScopes[field],
      systemOfRecordRef: system,
    })),
    legalBasisAssignmentRefs: [
      {
        moduleId: privacyModule,
        resourceId: profileExportBasisAssignmentId,
        resourceType: 'privacy.core.legal-basis-assignment',
        tenantId,
      },
    ],
    legalEntityId,
    lifecycle: [
      {
        actor: { principalId: fixture.context.principalId, tenantId },
        decisionEvidenceRefs: [],
        effectiveAt: fixture.from,
        from: null,
        reason: 'Synthetic proposal',
        recordedAt: fixture.from,
        to: 'PROPOSED',
      },
      {
        actor: { principalId: fixture.context.principalId, tenantId },
        decisionEvidenceRefs: ['synthetic-durable-authority'],
        effectiveAt: fixture.from,
        from: 'PROPOSED',
        reason: 'Synthetic explicit native export coverage',
        recordedAt: fixture.from,
        to: 'EFFECTIVE',
      },
    ],
    processingScope: {
      applicabilityScope: fixture.context.applicabilityAuthority.scope,
      purposeRef: fixture.purpose.purposeRef,
      purposeVersionId: fixture.context.intendedScope.purposeVersionId,
      responsibilityAssignmentRefs: [fixture.controller.assignmentRef],
    },
    recipientRefs: recipients,
    recipientTransfers: recipients.map((recipientRef) => ({
      dataCategoryRefs: categories,
      downstreamSystemRefs: [],
      recipientTarget: { recipientRef },
      role: 'RECIPIENT',
    })),
    retentionCoverage: [],
    retentionRuleRefs: [],
    systemOfRecordRefs: [system],
    updatedAt: fixture.from,
  });
};
