import { SourceSyncProcessingEvidenceSchema } from '@app/privacy-contracts/domain/source-sync-processing-policy';
import { DateTime, Effect, Schema } from 'effect';

import type { CommerceSourceProcessingEligibilityService } from '../../src/integrations/source-processing-eligibility.ts';

const fixtureAuthority = 'internal-test-source-processing';

/** A current, owner-local Privacy decision for integration tests that exercise Commerce, not Privacy. */
export const allowFixtureSourceProcessing: CommerceSourceProcessingEligibilityService['check'] = (
  scope,
  input,
  requirementKey,
) => {
  const { legalEntityId, tenantId } = scope;
  if (legalEntityId === undefined) {
    return Effect.die('The source processing fixture requires a legal entity');
  }
  return DateTime.now.pipe(
    Effect.map((now) => {
      const evaluatedAt = DateTime.formatIso(now);
      return {
        authorityIncarnation: fixtureAuthority,
        authorityRevision: '1',
        evaluatedAt,
        evidence: {
          authoritativeReferences: [],
          currentnessConditions: [],
          evaluatedScope: {
            controllerRef: legalEntityId,
            dataCategoryRefs: ['customer-source-data'],
            operation: input.operation,
            processingScopeRef: {
              scopeId: requirementKey,
              scopeType: 'privacy.processing-scope',
            },
            purposeRef: fixtureAuthority,
            purposeVersionId: '1',
            recipientRefs: [],
            subjectRef: {
              moduleId: 'privacy.core',
              resourceId: 'c7000000-0000-4000-8000-000000000001',
              resourceType: 'privacy.core.privacy-subject',
              tenantId,
            },
          },
          outcome: 'ALLOWED',
          policyRevisions: [],
          reasonCodes: [fixtureAuthority],
          trustedDecisionTime: evaluatedAt,
        },
        outcome: 'ALLOWED',
      };
    }),
  );
};

/**
 * The same allowance as Privacy's source-sync policy gives it: the exact permit of the request. The one policy there is
 * names the one enrolled tenant and company, so its evidence is made for them and then names the tenant under test.
 */
export const allowFixtureSourceSync: CommerceSourceProcessingEligibilityService['check'] = (scope, input) =>
  Effect.gen(function* allowSourceSync() {
    const evaluatedAt = DateTime.formatIso(yield* DateTime.now);
    const evidence = yield* Schema.decodeUnknownEffect(SourceSyncProcessingEvidenceSchema)({
      _tag: 'SOURCE_SYNC_PROCESSING_POLICY',
      consumerModuleId: 'commerce.customer-context',
      dataUse: 'SOURCE_CUSTOMER_SYNC',
      legalEntityId: 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7',
      operation: input.operation,
      policyId: 'akros-symmy-source-sync-v3',
      policyRevision: 'v3',
      purpose: 'CUSTOMER_IMPORT',
      source: input.source,
      target: input.target,
      tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
      trustedDecisionTime: evaluatedAt,
      validUntil: null,
    }).pipe(Effect.orDie);
    return {
      authorityIncarnation: evidence.policyId,
      authorityRevision: evidence.policyRevision,
      evaluatedAt,
      evidence: Object.assign(evidence, { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId }),
      outcome: 'ALLOWED',
    };
  });
