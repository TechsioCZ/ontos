/**
 * The standing Privacy source-processing authorizations of the AKROS Symmy routes.
 *
 * Owner decision 2026-12-17: Symmy's customer and customer-group synchronisation (persons, organizations, their
 * contacts and addresses, and the customers' group memberships) from the AKROS ERP into OntOS is authorized on every
 * environment, always. This is that decision as configuration: the AKROS company is the controller, the purpose is the
 * ERP synchronisation, the legal basis is the customers' contract (CONTRACT, the basis the source-processing fixtures
 * use for this exact case). Two routes carry personal data:
 *
 * - the customers route: the integration's customer intake (`privacy.core.admit-source-processing-subjects`) and the
 *   current customer read the membership admission makes (Shell's before admission, Commerce's inside the write);
 * - the membership source of the customer groups (the reserved `erp-membership-v1:` namespace): the integration's
 *   membership intake and Commerce's membership write and its recovery, for the customer profile Commerce resolves.
 *
 * Privacy grants a use only to a principal the authorization lists. Each route lists every identity its processing
 * runs as: the integration's API key that sends the records, the native Privacy receiver (the one holder of
 * `privacy.core.source-processing-check`) that every native eligibility Read of a Symmy call is signed as, and the
 * Commerce principal that runs the membership write. A selected group's member read (Commerce's current profile read
 * of the customer a membership names) is decided on the customers route for both the integration and the receiver.
 *
 * Every record has a stable identity derived from the route, the generation and the listed identities, so a boot
 * writes them once and every later boot only verifies them, and a changed receiver yields a new authorization instead
 * of a rewritten one. An ACTIVE authorization that already grants everything, whoever created it, is kept as it is.
 * One that grants the integration the route's intake but not everything the synchronisation needs (an earlier
 * generation, or an operator's that cannot list the receiver) is the same owner decision recorded incompletely:
 * `apply` ends it with its reason and records the complete one, `verify` fails naming it. Any other ACTIVE
 * authorization is an operator's other decision and is never touched: the bootstrap refuses instead.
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
import type { SourceProcessingGrant } from '../../verticals/privacy/shared/domain/privacy-source-processing-authorization.ts';

const privacyModuleId = 'privacy.core' as const;
const commerceModuleId = 'commerce.customer-context' as const;
/** The instant of the owner's decision; every record of these authorizations is effective from it, open-ended. */
const decidedAt = '2026-12-17T00:00:00.000Z';
const evidenceRef = 'ontos-owner-decision:2026-12-17:symmy-akros-customer-import';
/** The seed of every record identity. */
const seed = 'akros-symmy-privacy-authority';
const supersededReason = `${seed}:superseded:the-synchronisation-needs-every-identity-and-grant-listed`;
/** The profile kinds a group member is, which Commerce resolves the member's customer id to. */
const profileTargets = ['RETAIL_CUSTOMER_PROFILE', 'COUNTERPARTY_PURCHASING_PROFILE'] as const;

export class SymmyDemoPrivacyAuthorityError extends Schema.TaggedError<SymmyDemoPrivacyAuthorityError>()(
  'SymmyDemoPrivacyAuthorityError',
  { reason: Schema.String },
) {}
const refuse = (message: string) => new SymmyDemoPrivacyAuthorityError({ reason: message });

/** Who and where the authorizations are for. */
export interface SymmyDemoPrivacyAuthorityInput {
  /** The Commerce principal that runs the membership write and its recovery. */
  readonly commerceWriterPrincipalId: string;
  /** The tenant owner who governs the purposes and records the decision. */
  readonly governancePrincipalId: string;
  readonly integrationPrincipalId: string;
  readonly legalEntityId: string;
  /** The native Privacy receiver: the one principal the Shell signs every native eligibility Read as. */
  readonly privacyReceiverPrincipalId: string;
  readonly tenantId: string;
}

/** One route's authorization: its source, what it grants to whom, and the purpose it serves. */
export interface SymmyDemoPrivacyAuthoritySpec {
  readonly businessCode: string;
  readonly dataCategoryRef: string;
  /** The generation of what the route grants; with the listed identities it names the records. */
  readonly generation: string;
  readonly grants: readonly SourceProcessingGrant[];
  readonly issuer: string;
  readonly label: string;
  readonly meaning: string;
  readonly namespace: string;
  readonly principals: readonly { readonly authMethod: 'api_key' | 'system'; readonly principalId: string }[];
  readonly profileKey: string;
  readonly reason: string;
  readonly recordTypes: readonly string[];
  readonly routeId: string;
}

/**
 * The deterministic identities of the records of one route's authorization. The purpose belongs to the route; the
 * authorization and what governs it belong to its generation and the identities it lists.
 */
export const symmyDemoPrivacyAuthorityIds = (
  spec: Pick<SymmyDemoPrivacyAuthoritySpec, 'generation' | 'principals' | 'routeId'>,
) => {
  const listed = spec.principals.map(({ authMethod, principalId }) => `${authMethod}:${principalId}`).join(',');
  const of = (record: string) => v5(`${seed}:${record}:${spec.generation}:${listed}`, spec.routeId);
  return {
    applicabilityPolicyId: of('applicability-policy'),
    authorizationId: of('authorization'),
    basisId: of('legal-basis'),
    purposeId: v5(`${seed}:purpose`, spec.routeId),
    purposeVersionId: v5(`${seed}:purpose-version`, spec.routeId),
    responsibilityId: of('controller'),
  };
};
/** The bootstrap's own invocation identity of each record; it never names a Core Action invocation. */
const invocationOf = (scope: string, record: string) => v5(`${seed}:${record}`, scope);

/**
 * Every identity a Symmy route's processing runs as, in Privacy's order: the integration's key, the native Privacy
 * receiver that signs each native eligibility Read of it, and the Commerce writer of the memberships.
 */
export const symmyDemoRoutePrincipals = (input: SymmyDemoPrivacyAuthorityInput) => [
  { authMethod: 'api_key' as const, principalId: input.integrationPrincipalId },
  ...[...new Set([input.privacyReceiverPrincipalId, input.commerceWriterPrincipalId])].map((principalId) => ({
    authMethod: 'system' as const,
    principalId,
  })),
];

/** The integration's customer intake grant, for every target a customer intake may name. */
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
} as const satisfies SourceProcessingGrant;

/** The current customer read a membership admission makes of the customer it names: by Shell, then inside Commerce. */
export const symmyDemoCustomerReadGrant = {
  allowTargetless: false,
  consumerModuleId: commerceModuleId,
  operation: 'customer-profile-source.read',
  targetKinds: profileTargets,
} as const satisfies SourceProcessingGrant;

/** The Party evidence read of the same customer that Commerce's current profile read makes (`source-person-admission`). */
export const symmyDemoPartyEvidenceGrant = {
  allowTargetless: true,
  consumerModuleId: 'party.registry',
  operation: 'EVIDENCE_READ',
  targetKinds: ['PARTY'],
} as const satisfies SourceProcessingGrant;

/**
 * The customers route: the customer intake, and the current customer read of a membership (Commerce's profile read and
 * Party's evidence read under it), both signed as the native Privacy receiver for the integration.
 */
export const symmyDemoCustomerPrivacyAuthority = (
  input: SymmyDemoPrivacyAuthorityInput & { readonly issuer: string; readonly namespace: string; routeId: string },
): SymmyDemoPrivacyAuthoritySpec => ({
  businessCode: 'AKROS_SYMMY_CUSTOMER_SYNC_V1',
  dataCategoryRef: 'akros-erp:customer-record',
  generation: 'customers-v3',
  grants: [symmyDemoIntakeGrant, symmyDemoCustomerReadGrant, symmyDemoPartyEvidenceGrant],
  issuer: input.issuer,
  label: 'customers',
  meaning:
    'Synchronisation of AKROS customers (persons and organizations, their contacts and addresses) from the AKROS ERP through the Symmy integration into OntOS for the AKROS e-shop',
  namespace: input.namespace,
  principals: symmyDemoRoutePrincipals(input),
  profileKey: 'akros-cz:erp-customer-sync',
  reason:
    'Owner decision 2026-12-17: the Symmy customer import from the AKROS ERP is authorized always, everywhere; the customers are AKROS contract customers',
  recordTypes: ['CUSTOMER'],
  routeId: input.routeId,
});

/** The membership source of the customer groups: the integration's intake and Commerce's write and recovery. */
export const symmyDemoMembershipPrivacyAuthority = (
  input: SymmyDemoPrivacyAuthorityInput & { readonly issuer: string; readonly namespace: string; routeId: string },
): SymmyDemoPrivacyAuthoritySpec => ({
  businessCode: 'AKROS_SYMMY_GROUP_MEMBERSHIP_SYNC_V1',
  dataCategoryRef: 'akros-erp:customer-group-membership',
  generation: 'memberships-v2',
  grants: [
    {
      allowTargetless: false,
      consumerModuleId: SymmyCustomerSourceIntakeConsumerModule,
      operation: SymmyCustomerSourceIntakeOperation,
      targetKinds: profileTargets,
    },
    ...(['customer-group-membership.write', 'customer-group-membership.recover'] as const).map((operation) => ({
      allowTargetless: false,
      consumerModuleId: commerceModuleId,
      operation,
      targetKinds: profileTargets,
    })),
  ],
  issuer: input.issuer,
  label: 'customer group memberships',
  meaning:
    'Synchronisation of the AKROS customer group memberships of AKROS customers from the AKROS ERP through the Symmy integration into OntOS for the AKROS e-shop',
  namespace: input.namespace,
  principals: symmyDemoRoutePrincipals(input),
  profileKey: 'akros-cz:erp-customer-group-membership-sync',
  reason:
    'Owner decision 2026-12-17: the Symmy customer and customer group synchronisation from the AKROS ERP is authorized always, everywhere; the members are AKROS contract customers',
  recordTypes: ['CUSTOMER_GROUP_MEMBERSHIP'],
  routeId: input.routeId,
});

/** Every record of one generation, validated by Privacy's own schemas before anything is written. */
export const planSymmyDemoPrivacyAuthority = Effect.fn('SymmyDemoPrivacyAuthority.plan')(function* plan(
  input: SymmyDemoPrivacyAuthorityInput,
  spec: SymmyDemoPrivacyAuthoritySpec,
) {
  const ids = symmyDemoPrivacyAuthorityIds(spec);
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
    dataCategoryRefs: [spec.dataCategoryRef],
    operation: SourceRouteProcessingOperation,
    processingScopeRef,
    purposeRef: ids.purposeId,
    purposeVersionId: ids.purposeVersionId,
    recipientRefs: [...new Set(spec.grants.map(({ consumerModuleId }) => consumerModuleId))].toSorted(),
  });
  const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
    composition: { precedence: 1, strategy: 'EXPLICIT_PRECEDENCE' },
    effectiveFrom: decidedAt,
    effectiveTo: null,
    factPredicates: [
      { dimension: 'CATEGORY', operator: 'ONE_OF', values: scopeTemplate.dataCategoryRefs },
      { dimension: 'RECIPIENT', operator: 'ONE_OF', values: scopeTemplate.recipientRefs },
    ],
    jurisdictionProfile: { profileKey: spec.profileKey, profileVersion: '1' },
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
    return yield* refuse(`The AKROS ${spec.label} source applicability is ${decision.outcome}`);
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
      reason: spec.reason,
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
    return yield* refuse(`The AKROS ${spec.label} legal basis is invalid: ${validation.errors.join('; ')}`);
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
    grants: spec.grants,
    legalBasisAssignmentRef: basis.assignmentRef,
    legalEntityId,
    lifecycle: 'ACTIVE',
    principals: spec.principals,
    responsibilityAssignmentRefs: [responsibility.assignmentRef],
    revision: 1,
    scopeTemplate,
    source: {
      issuer: spec.issuer,
      namespace: spec.namespace,
      recordTypes: spec.recordTypes,
      routeRef: spec.routeId,
    },
  });
  return { authorization, basis, decision, decisionRef, ids, policy, processingScopeRef, responsibility };
});

/**
 * Whether an ACTIVE authorization grants everything the spec needs: each principal, each grant with at least its
 * targets, each record type and each recipient. An operator's authorization that does is kept as it is.
 */
export const symmyDemoAuthorizationCovers = (
  authorization: typeof SourceProcessingAuthorizationSchema.Type,
  spec: Pick<SymmyDemoPrivacyAuthoritySpec, 'grants' | 'principals' | 'recordTypes'>,
) =>
  authorization.lifecycle === 'ACTIVE' &&
  spec.principals.every(({ authMethod, principalId }) =>
    authorization.principals.some((listed) => listed.authMethod === authMethod && listed.principalId === principalId),
  ) &&
  spec.grants.every(
    (needed) =>
      authorization.scopeTemplate.recipientRefs.includes(needed.consumerModuleId) &&
      authorization.grants.some(
        (grant) =>
          grant.consumerModuleId === needed.consumerModuleId &&
          grant.operation === needed.operation &&
          (!needed.allowTargetless || grant.allowTargetless) &&
          needed.targetKinds.every((kind) => grant.targetKinds.includes(kind)),
      ),
  ) &&
  spec.recordTypes.every((recordType) => authorization.source.recordTypes.includes(recordType));

/**
 * What an ACTIVE authorization of the route is to the Symmy synchronisation: `covers` when it grants everything the
 * spec needs, `incomplete` when it grants the integration the route's intake but not everything (the owner's decision
 * recorded without every identity or grant: an earlier generation, or an operator's that cannot list the receiver),
 * and `other` for any other decision of an operator.
 */
export const symmyDemoAuthorizationState = (
  authorization: typeof SourceProcessingAuthorizationSchema.Type,
  spec: Pick<SymmyDemoPrivacyAuthoritySpec, 'grants' | 'principals' | 'recordTypes'>,
): 'covers' | 'incomplete' | 'other' => {
  if (symmyDemoAuthorizationCovers(authorization, spec)) {
    return 'covers';
  }
  const [integration] = spec.principals;
  const grantsIntake =
    authorization.lifecycle === 'ACTIVE' &&
    integration !== undefined &&
    authorization.principals.some(
      ({ authMethod, principalId }) => authMethod === integration.authMethod && principalId === integration.principalId,
    ) &&
    authorization.grants.some(
      ({ consumerModuleId, operation }) =>
        consumerModuleId === SymmyCustomerSourceIntakeConsumerModule &&
        operation === SymmyCustomerSourceIntakeOperation,
    ) &&
    spec.recordTypes.every((recordType) => authorization.source.recordTypes.includes(recordType));
  return grantsIntake ? 'incomplete' : 'other';
};

/**
 * Writes the route's authorization once (`apply`) or only checks it (`verify`). The outcome says which authorization
 * grants the route's processing: this bootstrap's (`created`, `superseded` an incomplete one, or `verified`) or an
 * operator's (`operator`).
 */
export const ensureSymmyDemoPrivacyAuthority = Effect.fn('SymmyDemoPrivacyAuthority.ensure')(function* ensure(
  input: SymmyDemoPrivacyAuthorityInput,
  spec: SymmyDemoPrivacyAuthoritySpec,
  mode: 'apply' | 'verify',
) {
  const database = yield* makeWithDefaults({ relations: privacyRelations });
  const scope = { legalEntityId: input.legalEntityId, tenantId: input.tenantId };
  const planned = yield* planSymmyDemoPrivacyAuthority(input, spec);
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
            eq(sourceProcessingAuthorizations.sourceIssuer, spec.issuer),
            eq(sourceProcessingAuthorizations.sourceNamespace, spec.namespace),
            eq(sourceProcessingAuthorizations.sourceRouteRef, spec.routeId),
          ),
        )
        .for('update');
      if (active.length > 1) {
        return yield* refuse(`The AKROS ${spec.label} route has more than one ACTIVE Privacy authorization`);
      }
      const [current] = active;
      let superseded: string | undefined;
      if (current !== undefined) {
        const record = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)(current.record);
        const state = symmyDemoAuthorizationState(record, spec);
        if (state === 'covers') {
          return {
            authorizationId: current.id,
            outcome: current.id === planned.ids.authorizationId ? ('verified' as const) : ('operator' as const),
          };
        }
        if (state === 'other') {
          return yield* refuse(
            `The ACTIVE Privacy authorization of the AKROS ${spec.label} route does not grant the integration the intake; it is an operator’s and was not replaced`,
          );
        }
        if (mode === 'verify') {
          return yield* refuse(
            `The ACTIVE Privacy authorization ${current.id} of the AKROS ${spec.label} route does not list every identity and grant the Symmy synchronisation runs as, so Privacy denies it AUTHORITY_NOT_CURRENT; run apply`,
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
            endedByActionInvocationId: invocationOf(spec.routeId, `supersede:${current.id}`),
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
            `The Privacy authorization of the AKROS ${spec.label} route changed while it was superseded`,
          );
        }
        superseded = current.id;
      } else if (mode === 'verify') {
        return yield* refuse(`The AKROS ${spec.label} route has no ACTIVE Privacy source-processing authorization`);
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
          `The bootstrap's Privacy authorization ${planned.ids.authorizationId} of the AKROS ${spec.label} route was ended by an operator; it is not revived`,
        );
      }
      const effectiveFrom = DateTime.toDateUtc(DateTime.makeUnsafe(decidedAt));
      const { ids } = planned;
      const invocation = (record: string) => invocationOf(ids.authorizationId, record);
      yield* transaction
        .insert(processingPurposes)
        .values({
          ...scope,
          businessCode: spec.businessCode,
          governanceOwnerId: input.governancePrincipalId,
          lifecycle: 'ACTIVE',
          processingPurposeId: ids.purposeId,
        })
        .onConflictDoNothing();
      yield* transaction
        .insert(purposeVersions)
        .values({
          ...scope,
          actionInvocationId: invocationOf(spec.routeId, 'purpose-version'),
          effectiveFrom,
          meaning: spec.meaning,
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
          actionInvocationId: invocation('controller'),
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
          actionInvocationId: invocation('applicability-policy'),
          applicabilityPolicyId: ids.applicabilityPolicyId,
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
          actionInvocationId: invocation('applicability-decision'),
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
          actionInvocationId: invocation('legal-basis'),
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
        createdByActionInvocationId: invocation('authorization'),
        lifecycle: 'ACTIVE',
        revision: 1,
        sourceIssuer: spec.issuer,
        sourceNamespace: spec.namespace,
        sourceRouteRef: spec.routeId,
      });
      return superseded === undefined
        ? { authorizationId: ids.authorizationId, outcome: 'created' as const }
        : { authorizationId: ids.authorizationId, outcome: 'superseded' as const, superseded };
    }),
  );
});
