/**
 * The standing Privacy source-processing authorization of the AKROS customers route.
 *
 * Owner decision 2026-12-17: Symmy's customer import (persons, organizations, their contacts and addresses) from the
 * AKROS ERP into OntOS is authorized on every environment. This is that decision as configuration: the AKROS company
 * is the controller, the purpose is the ERP customer synchronisation, the legal basis is the customers' contract
 * (CONTRACT, the basis the source-processing fixtures use for this exact case), and the route grants the integration
 * the intake operation the subject admission requires (`privacy.core.admit-source-processing-subject`).
 *
 * Privacy admits a customer's contact or address only when both identities of the intake are listed on the route's
 * authorization: the integration's API key that sends the record, and the native Privacy receiver (the one holder of
 * `privacy.core.source-processing-check`) that runs the eligibility Read for it. Every record has a stable identity
 * derived from the route and those two identities, so a boot writes them once and every later boot only verifies them.
 * An ACTIVE authorization that already admits the intake for both identities, whoever created it, is kept as it is. One
 * that grants the integration the intake but omits the receiver (an operator cannot see the receiver) cannot admit any
 * contact or address: `apply` ends it with its reason and records the complete one, `verify` fails naming it. An ACTIVE
 * authorization that does not grant the integration the intake is an operator's other decision and is never touched:
 * the bootstrap refuses instead.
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
const supersededReason = 'akros-symmy-privacy-authority:superseded:the-intake-needs-the-native-privacy-receiver-listed';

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
  /** The native Privacy receiver: the one principal the Shell signs the intake's eligibility Read as. */
  readonly privacyReceiverPrincipalId: string;
  readonly routeId: string;
  readonly tenantId: string;
}

/** The two identities the intake runs as, in Privacy's order: the integration's key, then the native receiver. */
export const symmyDemoIntakePrincipals = (
  input: Pick<SymmyDemoPrivacyAuthorityInput, 'integrationPrincipalId' | 'privacyReceiverPrincipalId'>,
) => [
  { authMethod: 'api_key' as const, principalId: input.integrationPrincipalId },
  { authMethod: 'system' as const, principalId: input.privacyReceiverPrincipalId },
];

/**
 * The deterministic identities of the records of one route's authorization. The purpose belongs to the route; the
 * authorization and what governs it (controller, policy, decision, basis) belong to the identities it lists, so a
 * changed receiver yields a new authorization instead of a rewritten one.
 */
export const symmyDemoPrivacyAuthorityIds = (
  input: Pick<SymmyDemoPrivacyAuthorityInput, 'integrationPrincipalId' | 'privacyReceiverPrincipalId' | 'routeId'>,
) => {
  const listed = symmyDemoIntakePrincipals(input)
    .map(({ authMethod, principalId }) => `${authMethod}:${principalId}`)
    .join(',');
  const of = (record: string) => v5(`akros-symmy-privacy-authority:${record}:${listed}`, input.routeId);
  return {
    authorizationId: of('authorization'),
    basisId: of('legal-basis'),
    policyId: of('applicability-policy'),
    purposeId: v5('akros-symmy-privacy-authority:purpose', input.routeId),
    purposeVersionId: v5('akros-symmy-privacy-authority:purpose-version', input.routeId),
    responsibilityId: of('controller'),
  };
};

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
  const ids = symmyDemoPrivacyAuthorityIds(input);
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
    principals: symmyDemoIntakePrincipals(input),
    responsibilityAssignmentRefs: [responsibility.assignmentRef],
    revision: 1,
    scopeTemplate,
    source: { issuer: input.issuer, namespace: input.namespace, recordTypes: ['CUSTOMER'], routeRef: input.routeId },
  });
  return { authorization, basis, decision, decisionRef, ids, policy, processingScopeRef, responsibility };
});

const grantsIntake = (authorization: typeof SourceProcessingAuthorizationSchema.Type) =>
  authorization.lifecycle === 'ACTIVE' &&
  authorization.scopeTemplate.recipientRefs.includes(SymmyCustomerSourceIntakeConsumerModule) &&
  authorization.grants.some(
    ({ consumerModuleId, operation }) =>
      consumerModuleId === SymmyCustomerSourceIntakeConsumerModule && operation === SymmyCustomerSourceIntakeOperation,
  ) &&
  authorization.source.recordTypes.includes('CUSTOMER');
const lists = (
  authorization: typeof SourceProcessingAuthorizationSchema.Type,
  principal: { readonly authMethod: string; readonly principalId: string },
) =>
  authorization.principals.some(
    ({ authMethod, principalId }) => authMethod === principal.authMethod && principalId === principal.principalId,
  );

/**
 * What an ACTIVE authorization of the route is to the intake: `admits` when it grants the intake and lists both of its
 * identities (the subject admission and every eligibility Read pass), `missing-receiver` when it grants the integration
 * the intake but omits the native receiver (customers pass, their contacts and addresses are denied
 * AUTHORITY_NOT_CURRENT), and `other` for any other decision of an operator.
 */
export const symmyDemoAuthorizationIntakeState = (
  authorization: typeof SourceProcessingAuthorizationSchema.Type,
  input: Pick<SymmyDemoPrivacyAuthorityInput, 'integrationPrincipalId' | 'privacyReceiverPrincipalId'>,
): 'admits' | 'missing-receiver' | 'other' => {
  const [integration, receiver] = symmyDemoIntakePrincipals(input);
  if (
    integration === undefined ||
    receiver === undefined ||
    !grantsIntake(authorization) ||
    !lists(authorization, integration)
  ) {
    return 'other';
  }
  return lists(authorization, receiver) ? 'admits' : 'missing-receiver';
};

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
      let superseded: string | undefined;
      if (current !== undefined) {
        const record = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)(current.record);
        const state = symmyDemoAuthorizationIntakeState(record, input);
        if (state === 'admits') {
          return {
            authorizationId: current.id,
            outcome: current.id === planned.ids.authorizationId ? ('verified' as const) : ('operator' as const),
          };
        }
        if (state === 'other') {
          return yield* refuse(
            'The ACTIVE Privacy authorization of the AKROS customers route does not grant the integration the customer intake; it is an operator’s and was not replaced',
          );
        }
        if (mode === 'verify') {
          return yield* refuse(
            `The ACTIVE Privacy authorization ${current.id} of the AKROS customers route omits the native Privacy receiver, so every contact and address is denied AUTHORITY_NOT_CURRENT; run apply`,
          );
        }
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        const ended = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)({
          ...(yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(record)),
          endedAt,
          endedBy: { principalId: input.governancePrincipalId, tenantId: input.tenantId },
          endReason: supersededReason,
          lifecycle: 'ENDED',
          revision: record.revision + 1,
        });
        const endedRows = yield* transaction
          .update(sourceProcessingAuthorizations)
          .set({
            authorizationRecord: yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(ended),
            endedAt: DateTime.toDateUtc(DateTime.makeUnsafe(endedAt)),
            endedByActionInvocationId: invocationOf(input.routeId, `supersede:${current.id}`),
            lifecycle: 'ENDED',
            revision: ended.revision,
          })
          .where(
            and(
              eq(sourceProcessingAuthorizations.tenantId, input.tenantId),
              eq(sourceProcessingAuthorizations.legalEntityId, input.legalEntityId),
              eq(sourceProcessingAuthorizations.authorizationId, current.id),
              eq(sourceProcessingAuthorizations.lifecycle, 'ACTIVE'),
              eq(sourceProcessingAuthorizations.revision, record.revision),
            ),
          )
          .returning({ authorizationId: sourceProcessingAuthorizations.authorizationId });
        if (endedRows.length !== 1) {
          return yield* refuse(
            'The Privacy authorization of the AKROS customers route changed while it was superseded',
          );
        }
        superseded = current.id;
      } else if (mode === 'verify') {
        return yield* refuse('The AKROS customers route has no ACTIVE Privacy source-processing authorization');
      }
      const [plannedRow] = yield* transaction
        .select({ lifecycle: sourceProcessingAuthorizations.lifecycle })
        .from(sourceProcessingAuthorizations)
        .where(
          and(
            eq(sourceProcessingAuthorizations.tenantId, input.tenantId),
            eq(sourceProcessingAuthorizations.authorizationId, planned.ids.authorizationId),
          ),
        );
      if (plannedRow !== undefined) {
        return yield* refuse(
          `The bootstrap's Privacy authorization ${planned.ids.authorizationId} of the AKROS customers route was ended by an operator; it is not revived`,
        );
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
          actionInvocationId: invocationOf(ids.authorizationId, 'controller'),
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
          actionInvocationId: invocationOf(ids.authorizationId, 'applicability-policy'),
          applicabilityPolicyId: ids.policyId,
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
          actionInvocationId: invocationOf(ids.authorizationId, 'applicability-decision'),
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
          actionInvocationId: invocationOf(ids.authorizationId, 'legal-basis'),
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
        createdByActionInvocationId: invocationOf(ids.authorizationId, 'authorization'),
        lifecycle: 'ACTIVE',
        revision: 1,
        sourceIssuer: input.issuer,
        sourceNamespace: input.namespace,
        sourceRouteRef: input.routeId,
      });
      return superseded === undefined
        ? { authorizationId: ids.authorizationId, outcome: 'created' as const }
        : { authorizationId: ids.authorizationId, outcome: 'superseded' as const, superseded };
    }),
  );
});
