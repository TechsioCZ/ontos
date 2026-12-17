/**
 * The standing Privacy source-processing authorization of the AKROS customers route.
 *
 * Owner decision 2026-12-17: Symmy's customer import (persons, organizations, their contacts and addresses) from the
 * AKROS ERP into OntOS is authorized on every environment. This is that decision as configuration: the AKROS company
 * is the controller, the purpose is the ERP customer synchronisation, the legal basis is the customers' contract
 * (CONTRACT, the basis the source-processing fixtures use for this exact case), and the route grants the integration
 * the intake operation the subject admission requires (`privacy.core.admit-source-processing-subject`).
 *
 * Every record has a stable identity derived from the route, so a boot writes them once and every later boot only
 * verifies them. A route that already has an ACTIVE authorization granting the intake to the integration (one an
 * operator created through `privacy.core.create-source-processing-authorization`) is kept as it is; an ACTIVE
 * authorization that does not grant it is an operator's and is never replaced: the bootstrap refuses instead.
 */
import { and, eq } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { DateTime, Effect, Schema } from 'effect';
import { v5 } from 'uuid';

import {
  SymmyCustomerSourceIntakeConsumerModule,
  SymmyCustomerSourceIntakeOperation,
} from '@app/privacy-contracts/source-processing-eligibility';
import {
  applicabilityDecisions,
  applicabilityPolicies,
  legalBasisAssignments,
  privacyRelations,
  processingPurposes,
  purposeVersions,
  responsibilityAssignments,
  sourceProcessingAuthorizations,
} from '../../verticals/privacy/src/database/schema.ts';
import {
  PrivacyApplicabilityAuthoritySchema,
  PrivacyApplicabilityDecisionSchema,
  PrivacyApplicabilityPolicySchema,
  resolvePrivacyApplicability,
} from '../../verticals/privacy/shared/domain/privacy-applicability.ts';
import {
  PrivacyLegalBasisAssignmentSchema,
  validatePrivacyLegalBasisAssignment,
} from '../../verticals/privacy/shared/domain/privacy-legal-basis.ts';
import { PrivacyResponsibilityAssignmentSchema } from '../../verticals/privacy/shared/domain/privacy-responsibility-assignment.ts';
import {
  SourceProcessingAuthorizationSchema,
  SourceProcessingScopeTemplateSchema,
  SourceRouteProcessingOperation,
  sourceProcessingApplicabilityScope,
  sourceProcessingScopeRef,
} from '../../verticals/privacy/shared/domain/privacy-source-processing-authorization.ts';

const privacyModuleId = 'privacy.core' as const;
/** The instant of the owner's decision; every record of this authorization is effective from it, open-ended. */
const decidedAt = '2026-12-17T00:00:00.000Z';
const evidenceRef = 'ontos-owner-decision:2026-12-17:symmy-akros-customer-import';
const dataCategoryRef = 'akros-erp:customer-record';
const reason =
  'Owner decision 2026-12-17: the Symmy customer import from the AKROS ERP is authorized always, everywhere; the customers are AKROS contract customers';
/** The bootstrap's own invocation identity of each record; it never names a Core Action invocation. */
const invocationOf = (route: string, record: string) => v5(`akros-symmy-privacy-authority:${record}`, route);

export class SymmyDemoPrivacyAuthorityError extends Schema.TaggedError<SymmyDemoPrivacyAuthorityError>()(
  'SymmyDemoPrivacyAuthorityError',
  { reason: Schema.String },
) {}
const refuse = (message: string) => new SymmyDemoPrivacyAuthorityError({ reason: message });

/** Who and what the authorization is for. */
export interface SymmyDemoPrivacyAuthorityInput {
  /** The tenant owner who governs the purpose and records the decision. */
  readonly governancePrincipalId: string;
  readonly integrationPrincipalId: string;
  readonly issuer: string;
  readonly legalEntityId: string;
  readonly namespace: string;
  readonly routeId: string;
  readonly tenantId: string;
}

/** The deterministic identities of the records of one route's authorization. */
export const symmyDemoPrivacyAuthorityIds = (routeId: string) => ({
  authorizationId: v5('akros-symmy-privacy-authority:authorization', routeId),
  basisId: v5('akros-symmy-privacy-authority:legal-basis', routeId),
  purposeId: v5('akros-symmy-privacy-authority:purpose', routeId),
  purposeVersionId: v5('akros-symmy-privacy-authority:purpose-version', routeId),
  responsibilityId: v5('akros-symmy-privacy-authority:controller', routeId),
});

/** The one grant the subject admission requires of the route, for every target a customer intake may name. */
export const symmyDemoIntakeGrant = {
  allowTargetless: true,
  consumerModuleId: SymmyCustomerSourceIntakeConsumerModule,
  operation: SymmyCustomerSourceIntakeOperation,
  targetKinds: [
    'PARTY',
    'DUPLICATE_CANDIDATE',
    'RETAIL_CUSTOMER_PROFILE',
    'COUNTERPARTY_PURCHASING_PROFILE',
    'PARTY_CONTACT_POINT',
    'COUNTERPARTY',
  ],
} as const;

/** Every record of the authorization, validated by Privacy's own schemas before anything is written. */
export const planSymmyDemoPrivacyAuthority = Effect.fn('SymmyDemoPrivacyAuthority.plan')(function* plan(
  input: SymmyDemoPrivacyAuthorityInput,
) {
  const ids = symmyDemoPrivacyAuthorityIds(input.routeId);
  const { legalEntityId, tenantId } = input;
  const processingScopeRef = yield* sourceProcessingScopeRef(ids.authorizationId);
  const purposeRef = {
    moduleId: privacyModuleId,
    resourceId: ids.purposeId,
    resourceType: 'privacy.core.processing-purpose' as const,
    tenantId,
  };
  const controllerRef = {
    moduleId: 'core.identity' as const,
    resourceId: legalEntityId,
    resourceType: 'core.identity.legal-entity' as const,
    tenantId,
  };
  const actor = { principalId: input.governancePrincipalId, tenantId };
  const responsibility = yield* Schema.decodeUnknownEffect(PrivacyResponsibilityAssignmentSchema)({
    actor,
    assignmentRef: {
      moduleId: privacyModuleId,
      resourceId: ids.responsibilityId,
      resourceType: 'privacy.core.privacy-responsibility-assignment',
      tenantId,
    },
    effectiveFrom: decidedAt,
    effectiveTo: null,
    holder: { holder: controllerRef, holderKind: 'LEGAL_ENTITY' },
    provenance: {
      decisionEvidenceRefs: [evidenceRef],
      reason: 'AKROS, the selling company, is the controller of its ERP customer synchronisation; Symmy integrates it',
      recordedAt: decidedAt,
    },
    role: 'CONTROLLER',
    scopeRef: processingScopeRef,
  });
  const scopeTemplate = yield* Schema.decodeUnknownEffect(SourceProcessingScopeTemplateSchema)({
    controllerRef: legalEntityId,
    dataCategoryRefs: [dataCategoryRef],
    operation: SourceRouteProcessingOperation,
    processingScopeRef,
    purposeRef: ids.purposeId,
    purposeVersionId: ids.purposeVersionId,
    recipientRefs: [symmyDemoIntakeGrant.consumerModuleId],
  });
  const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
    composition: { precedence: 1, strategy: 'EXPLICIT_PRECEDENCE' },
    effectiveFrom: decidedAt,
    effectiveTo: null,
    factPredicates: [
      { dimension: 'CATEGORY', operator: 'ONE_OF', values: scopeTemplate.dataCategoryRefs },
      { dimension: 'RECIPIENT', operator: 'ONE_OF', values: scopeTemplate.recipientRefs },
    ],
    jurisdictionProfile: { profileKey: 'akros-cz:erp-customer-sync', profileVersion: '1' },
    mandatoryDimensions: ['CATEGORY'],
    policyKey: `akros-symmy-customer-source:${ids.authorizationId}`,
    policyVersion: '1',
    scopeKey: `${processingScopeRef.scopeType}:${processingScopeRef.scopeId}:${SourceRouteProcessingOperation}`,
    sourceEvidenceRefs: [evidenceRef],
  });
  const authority = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityAuthoritySchema)({
    controllerRef,
    legalEntityId,
    purposeRef,
    purposeVersionRef: {
      moduleId: privacyModuleId,
      resourceId: ids.purposeVersionId,
      resourceType: 'privacy.core.processing-purpose-version',
      tenantId,
    },
    tenantId,
  });
  const receiptRef = `privacy.source-processing-authorization:${ids.authorizationId}`;
  const decision = resolvePrivacyApplicability({
    authority,
    authorityEvidenceRefs: [evidenceRef],
    authorityReceiptRef: receiptRef,
    evaluatedAt: decidedAt,
    policies: [policy],
    proposedActivity: false,
    responsibilityAssignmentRefs: [responsibility.assignmentRef],
    scope: sourceProcessingApplicabilityScope(scopeTemplate),
  });
  if (decision.outcome !== 'APPLICABLE') {
    return yield* refuse(`The AKROS customer source applicability is ${decision.outcome}`);
  }
  const decisionRef = `akros-symmy-customer-source-decision:${ids.authorizationId}`;
  const basis = yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentSchema)({
    actor,
    applicabilityDecision: decision,
    assignmentRef: {
      moduleId: privacyModuleId,
      resourceId: ids.basisId,
      resourceType: 'privacy.core.legal-basis-assignment',
      tenantId,
    },
    basis: 'CONTRACT',
    basisVersion: 'akros-erp-customer-contract-v1',
    decision: 'APPROVED',
    effectiveFrom: decidedAt,
    effectiveTo: null,
    provenance: {
      decisionEvidenceRefs: [evidenceRef],
      policyRef: policy.policyKey,
      policyVersion: policy.policyVersion,
      reason,
      recordedAt: decidedAt,
    },
    scope: {
      controllerRef: legalEntityId,
      operation: SourceRouteProcessingOperation,
      processingScopeRef,
      purposeRef,
      purposeVersionId: ids.purposeVersionId,
    },
  });
  // The same rule the create-source-processing-authorization Action applies before it assigns the basis.
  const validation = validatePrivacyLegalBasisAssignment(basis);
  if (!validation.valid) {
    return yield* refuse(`The AKROS customer legal basis is invalid: ${validation.errors.join('; ')}`);
  }
  const authorization = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)({
    applicability: { authority, decisionRef, evaluatedAt: decidedAt, evidenceRefs: [evidenceRef], receiptRef },
    authorizationRef: {
      moduleId: privacyModuleId,
      resourceId: ids.authorizationId,
      resourceType: 'privacy.core.source-processing-authorization',
      tenantId,
    },
    createdAt: decidedAt,
    createdBy: actor,
    endedAt: null,
    endedBy: null,
    endReason: null,
    grants: [symmyDemoIntakeGrant],
    legalBasisAssignmentRef: basis.assignmentRef,
    legalEntityId,
    lifecycle: 'ACTIVE',
    principals: [{ authMethod: 'api_key', principalId: input.integrationPrincipalId }],
    responsibilityAssignmentRefs: [responsibility.assignmentRef],
    revision: 1,
    scopeTemplate,
    source: { issuer: input.issuer, namespace: input.namespace, recordTypes: ['CUSTOMER'], routeRef: input.routeId },
  });
  return { authorization, basis, decision, decisionRef, ids, policy, processingScopeRef, responsibility };
});

/** Whether an ACTIVE authorization grants the integration the intake, which is all the admission asks of it. */
export const symmyDemoAuthorizationAdmitsIntake = (
  authorization: typeof SourceProcessingAuthorizationSchema.Type,
  integrationPrincipalId: string,
) =>
  authorization.lifecycle === 'ACTIVE' &&
  authorization.scopeTemplate.recipientRefs.includes(SymmyCustomerSourceIntakeConsumerModule) &&
  authorization.principals.some(
    ({ authMethod, principalId }) => authMethod === 'api_key' && principalId === integrationPrincipalId,
  ) &&
  authorization.grants.some(
    ({ consumerModuleId, operation }) =>
      consumerModuleId === SymmyCustomerSourceIntakeConsumerModule && operation === SymmyCustomerSourceIntakeOperation,
  ) &&
  authorization.source.recordTypes.includes('CUSTOMER');

/**
 * Writes the authorization once (`apply`) or only checks it (`verify`). The outcome says which authorization admits
 * the intake: this bootstrap's (`created` or `verified`) or an operator's (`operator`).
 */
export const ensureSymmyDemoPrivacyAuthority = Effect.fn('SymmyDemoPrivacyAuthority.ensure')(function* ensure(
  input: SymmyDemoPrivacyAuthorityInput,
  mode: 'apply' | 'verify',
) {
  const database = yield* makeWithDefaults({ relations: privacyRelations });
  const scope = { legalEntityId: input.legalEntityId, tenantId: input.tenantId };
  const planned = yield* planSymmyDemoPrivacyAuthority(input);
  return yield* database.transaction(
    Effect.fn('SymmyDemoPrivacyAuthority.write')(function* write(transaction) {
      const active = yield* transaction
        .select({
          id: sourceProcessingAuthorizations.authorizationId,
          record: sourceProcessingAuthorizations.authorizationRecord,
        })
        .from(sourceProcessingAuthorizations)
        .where(
          and(
            eq(sourceProcessingAuthorizations.tenantId, input.tenantId),
            eq(sourceProcessingAuthorizations.legalEntityId, input.legalEntityId),
            eq(sourceProcessingAuthorizations.lifecycle, 'ACTIVE'),
            eq(sourceProcessingAuthorizations.sourceIssuer, input.issuer),
            eq(sourceProcessingAuthorizations.sourceNamespace, input.namespace),
            eq(sourceProcessingAuthorizations.sourceRouteRef, input.routeId),
          ),
        )
        .for('update');
      if (active.length > 1) {
        return yield* refuse('The AKROS customers route has more than one ACTIVE Privacy authorization');
      }
      const [current] = active;
      if (current !== undefined) {
        const record = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)(current.record);
        if (!symmyDemoAuthorizationAdmitsIntake(record, input.integrationPrincipalId)) {
          return yield* refuse(
            'The ACTIVE Privacy authorization of the AKROS customers route does not grant the integration the customer intake; it is an operator’s and was not replaced',
          );
        }
        return {
          authorizationId: current.id,
          outcome: current.id === planned.ids.authorizationId ? ('verified' as const) : ('operator' as const),
        };
      }
      if (mode === 'verify') {
        return yield* refuse('The AKROS customers route has no ACTIVE Privacy source-processing authorization');
      }
      const effectiveFrom = DateTime.toDateUtc(DateTime.makeUnsafe(decidedAt));
      const { ids } = planned;
      yield* transaction
        .insert(processingPurposes)
        .values({
          ...scope,
          businessCode: 'AKROS_SYMMY_CUSTOMER_SYNC_V1',
          governanceOwnerId: input.governancePrincipalId,
          lifecycle: 'ACTIVE',
          processingPurposeId: ids.purposeId,
        })
        .onConflictDoNothing();
      yield* transaction
        .insert(purposeVersions)
        .values({
          ...scope,
          actionInvocationId: invocationOf(input.routeId, 'purpose-version'),
          effectiveFrom,
          meaning:
            'Synchronisation of AKROS customers (persons and organizations, their contacts and addresses) from the AKROS ERP through the Symmy integration into OntOS for the AKROS e-shop',
          processingPurposeId: ids.purposeId,
          purposeVersionId: ids.purposeVersionId,
          requiredConsentDimensions: [],
          versionNumber: 1,
        })
        .onConflictDoNothing();
      yield* transaction
        .insert(responsibilityAssignments)
        .values({
          ...scope,
          actionInvocationId: invocationOf(input.routeId, 'controller'),
          assignmentRecord: yield* Schema.encodeEffect(PrivacyResponsibilityAssignmentSchema)(planned.responsibility),
          assignmentRef: ids.responsibilityId,
          effectiveFrom,
          role: 'CONTROLLER',
          scopeRef: planned.processingScopeRef.scopeId,
        })
        .onConflictDoNothing();
      yield* transaction
        .insert(applicabilityPolicies)
        .values({
          ...scope,
          actionInvocationId: invocationOf(input.routeId, 'applicability-policy'),
          applicabilityPolicyId: v5('akros-symmy-privacy-authority:applicability-policy', input.routeId),
          effectiveFrom,
          policyKey: planned.policy.policyKey,
          policyRecord: yield* Schema.encodeEffect(PrivacyApplicabilityPolicySchema)(planned.policy),
          policyVersion: planned.policy.policyVersion,
          scopeKey: planned.policy.scopeKey,
        })
        .onConflictDoNothing();
      yield* transaction
        .insert(applicabilityDecisions)
        .values({
          ...scope,
          actionInvocationId: invocationOf(input.routeId, 'applicability-decision'),
          decisionId: planned.decisionRef,
          decisionRecord: yield* Schema.encodeEffect(PrivacyApplicabilityDecisionSchema)(planned.decision),
          evaluatedAt: effectiveFrom,
          operation: SourceRouteProcessingOperation,
          outcome: planned.decision.outcome,
          processingScopeRef: planned.processingScopeRef.scopeId,
        })
        .onConflictDoNothing();
      yield* transaction
        .insert(legalBasisAssignments)
        .values({
          ...scope,
          actionInvocationId: invocationOf(input.routeId, 'legal-basis'),
          assignmentRecord: yield* Schema.encodeEffect(PrivacyLegalBasisAssignmentSchema)(planned.basis),
          assignmentRef: ids.basisId,
          decision: 'APPROVED',
          effectiveFrom,
          processingScopeRef: planned.processingScopeRef.scopeId,
        })
        .onConflictDoNothing();
      yield* transaction.insert(sourceProcessingAuthorizations).values({
        ...scope,
        authorizationId: ids.authorizationId,
        authorizationRecord: yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(planned.authorization),
        createdAt: effectiveFrom,
        createdByActionInvocationId: invocationOf(input.routeId, 'authorization'),
        lifecycle: 'ACTIVE',
        revision: 1,
        sourceIssuer: input.issuer,
        sourceNamespace: input.namespace,
        sourceRouteRef: input.routeId,
      });
      return { authorizationId: ids.authorizationId, outcome: 'created' as const };
    }),
  );
});
