import { privacySubjectRefForParty } from '@app/consent-authority-contracts';
import { NativeProfileExportFixturePrerequisiteError } from './native-profile-export-fixture-prerequisite-error.ts';
import type { DatabaseConnectionPair } from '@app/core-runtime';
import { DATABASE_POOLS, configureDatabasePool, runAction } from '@app/core-runtime';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { requireOwnedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import type { OwnedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { RetailCustomerProfileRefSchema } from '@app/commerce-customer-context/resources/retail-customer-profile';
import { CounterpartyPurchasingProfileRefSchema } from '@app/commerce-customer-context/resources/counterparty-purchasing-profile';
import { CurrentCanonicalOrganizationCustomerRecordFactsSchema } from '@app/party-registry/apis/organization-record-facts';
import { executeOrganizationRecordFactsWithAuthorization } from '@app/party-registry/apis/organization-record-facts/client';
import { PgClient } from '@effect/sql-pg';
import {
  CustomerProfileSourceRequestSchema,
  CustomerProfileSourceResponseSchema,
} from '@app/commerce-customer-context/api/customer-profile-source';
import { executeCustomerProfileSourceWithAuthorization } from '@app/commerce-customer-context/api/customer-profile-source/client';
import { and, eq, sql } from 'drizzle-orm';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Context, Config, DateTime, Effect, Layer, Match, Option, Redacted, Schema } from 'effect';
import type { Scope } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { TestClock } from 'effect/testing';

import {
  NativeOrganizationCustomerFactsSchema,
  NativeOrganizationProfileExportProjectionVersion,
  ProfileExportContentScopes,
  SourceProcessingEligibilityRequestSchema,
} from '@app/privacy-contracts/source-processing-eligibility';
import { createPrivacySubjectAction } from '../../src/actions/create-privacy-subject.action.ts';
import { createProcessingPurposeAction } from '../../src/actions/create-processing-purpose.action.ts';
import { assignPrivacyResponsibilityAction } from '../../src/actions/assign-privacy-responsibility.action.ts';
import { recordApplicabilityPolicyAction } from '../../src/actions/record-applicability-policy.action.ts';
import { recordPrivacyApplicabilityAction } from '../../src/actions/record-privacy-applicability.action.ts';
import { assignLegalBasisAction } from '../../src/actions/assign-legal-basis.action.ts';
import { upsertRetentionRuleAction } from '../../src/actions/upsert-retention-rule.action.ts';
import { createProcessingActivityAction } from '../../src/actions/create-processing-activity.action.ts';
import { transitionProcessingActivityAction } from '../../src/actions/transition-processing-activity.action.ts';
import {
  PrivacyApplicabilityBusinessFactAuthority,
  privacyApplicabilityBusinessFactAuthorityUnavailable,
} from '../../src/actions/privacy-applicability-business-fact-authority-service.ts';
import {
  RetentionRuleGovernanceAuthority,
  retentionRuleGovernanceAuthorityUnavailable,
} from '../../src/actions/retention-rule-governance-authority.ts';
import { ProcessingActivityCoverageAuthority } from '../../src/actions/processing-activity-coverage-authority.ts';
import {
  PrivacySubjectPartyOwner,
  PrivacySubjectPartyOwnerLive,
  PrivacySubjectPartyCredentials,
  admitCurrentSourcePersonProof,
} from '../../src/persistence/privacy-subject-party-owner.ts';
import { PrivacyActionRejected } from '../../src/actions/privacy-action-rejected.ts';
import { ProcessingActivityRegistryError } from '../../src/domain/processing-activity-registry.ts';
import { ProcessingActivityAuthoritativeCoverageSchema } from '../../shared/domain/processing-coverage.ts';
import { privacyRegistration } from '../../vertical.registration.ts';
import { PrivacyOwnerResourceRefSchema } from '../../shared/domain/privacy-owner-resource-ref.ts';
import {
  AuthoritativePrivacyRetentionRuleVersionSchema,
  PrivacyRetentionRuleUpsertRequestSchema,
  RetentionRuleAuthorityResolutionSchema,
} from '../../shared/domain/privacy-retention-rule.ts';
import {
  LegalEntityRefSchema,
  PrivacyResponsibilityAssignmentSchema,
  ProcessingScopeRefSchema,
} from '../../shared/domain/privacy-responsibility-assignment.ts';
import {
  OrganizationBusinessApplicabilityContextSchema,
  NativeOrganizationProfileExportIntentSchema,
} from '../../shared/apis/organization-business-applicability.ts';
import { organizationBusinessFacts } from '../../src/services/organization-business-applicability.service.ts';
import { PrivacyApplicabilityBusinessFactAuthorityError } from '../../src/actions/privacy-applicability-business-fact-authority.ts';
import {
  PrivacyLegalBasisAssignmentInputSchema,
  PrivacyLegalBasisAssignmentSchema,
} from '../../shared/domain/privacy-legal-basis.ts';
import { CreateProcessingActivityInputSchema } from '../../shared/domain/processing-activity.ts';
import { SourceProcessingContextSchema } from '../../shared/domain/source-processing-context.ts';
import type { SourceProcessingContext } from '../../shared/domain/source-processing-context.ts';
import {
  SourceProcessingAuthorizationSchema,
  SourceProcessingGrantSchema,
  SourceProcessingScopeTemplateSchema,
  SourceRouteProcessingOperation,
  sourceProcessingApplicabilityScope,
  sourceProcessingScopeRef,
} from '../../shared/domain/privacy-source-processing-authorization.ts';
import type { SourceProcessingGrant } from '../../shared/domain/privacy-source-processing-authorization.ts';
import {
  NativeOrganizationProfileExportMarkerSchema,
  PrivacyApplicabilityAuthoritySchema,
  PrivacyApplicabilityDecisionSchema,
  PrivacyApplicabilityPolicySchema,
  PrivacyApplicabilityScopeSchema,
  resolvePrivacyApplicability,
} from '../../shared/domain/privacy-applicability.ts';
import { PrivacyPartyRefSchema } from '../../shared/domain/party-reference.ts';
import { PrivacySourceRecordIdentitySchema } from '@app/privacy-contracts/domain/privacy-subject';
import type { PrivacySourceRecordIdentity } from '@app/privacy-contracts/domain/privacy-subject';
import {
  PrivacyIsoTimestampSchema,
  PrivacySourcePersonReferenceSchema,
  PrivacySubjectRecordSchema,
  privacySourceSubjectIdentityKey,
} from '../../shared/domain/privacy-subject.ts';
import type { PrivacySubjectOwnerEvidence, PrivacySourcePersonReference } from '../../shared/domain/privacy-subject.ts';
import {
  applicabilityDecisions,
  applicabilityPolicies,
  legalBasisAssignments,
  privacyRelations,
  privacySubjects,
  processingPurposes,
  purposeVersions,
  responsibilityAssignments,
  sourceProcessingAdmissions,
  sourceProcessingAuthorizations,
} from '../../src/database/schema.ts';
import { withDatabaseClockOnTestClock, withStandInDatabaseClock } from './trusted-clock.ts';

const Ref = Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const PrincipalId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PrivacyFixturePrincipalId'),
  Schema.decodeTo(Schema.String),
);
const LegalEntityId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PrivacyFixtureLegalEntityId'),
  Schema.decodeTo(Schema.String),
);
const TenantId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PrivacyFixtureTenantId'),
  Schema.decodeTo(Schema.String),
);
const PRIVACY_MODULE_ID = 'privacy.core';
const PARTY_MODULE_ID = 'party.registry';
const NATIVE_FIXTURE_PURPOSE = 'implementation-1096-registered-workload-gateway';
const PROCESSING_SCOPE_TYPE = 'privacy.processing-scope';
const PURPOSE_VERSION_TYPE = 'privacy.core.processing-purpose-version';
const PRIVACY_SUBJECT_TYPE = 'privacy.core.privacy-subject';
const LEGAL_BASIS_ASSIGNMENT_TYPE = 'privacy.core.legal-basis-assignment';
const CORE_IDENTITY_MODULE_ID = 'core.identity';
const LEGAL_ENTITY_TYPE = 'core.identity.legal-entity';
const RESPONSIBILITY_ASSIGNMENT_TYPE = 'privacy.core.privacy-responsibility-assignment';
const PlanSchema = Schema.Struct({
  authMethod: Ref,
  principalId: PrincipalId,
  request: SourceProcessingEligibilityRequestSchema,
  targetAdmission: Schema.optionalKey(Schema.Literal('CURRENT_SOURCE_PERSON')),
});
const SeedSchema = Schema.Struct({
  /** Admit each plan source as its own subject before any intake; a real intake admits through the Privacy Action. */
  admitSources: Schema.optionalKey(Schema.Boolean),
  contexts: Schema.Array(PlanSchema).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  contractEvidenceRef: Ref,
  controllerRef: Ref,
  dataCategoryRefs: Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  governancePrincipalId: PrincipalId,
  grants: Schema.optionalKey(Schema.Array(SourceProcessingGrantSchema)),
  legalEntityId: LegalEntityId,
  meaning: Ref,
  tenantId: TenantId,
});

export class SourceProcessingNativeFixtureError extends Schema.TaggedError<SourceProcessingNativeFixtureError>()(
  'SourceProcessingNativeFixtureError',
  { cause: Schema.optionalKey(Schema.Redacted(Schema.Defect())), reason: Schema.String },
) {}
const unavailable = (cause?: unknown, reason = 'The isolated Privacy native fixture could not be prepared') => {
  if (cause === undefined) {
    return new SourceProcessingNativeFixtureError({ reason });
  }
  return new SourceProcessingNativeFixtureError({ cause: Redacted.make(cause), reason });
};

/** A grant carries the current source person admission only when one of its plans asks for it. */
const grantOf = (
  base: Omit<SourceProcessingGrant, 'targetAdmission'>,
  targetAdmission: SourceProcessingGrant['targetAdmission'],
): SourceProcessingGrant => {
  if (targetAdmission === undefined) {
    return base;
  }
  return { ...base, targetAdmission };
};

const fixtureGrant = ({ request, targetAdmission }: typeof PlanSchema.Type) => {
  const targetKinds: SourceProcessingGrant['targetKinds'] =
    targetAdmission === 'CURRENT_SOURCE_PERSON'
      ? ['PARTY']
      : Option.match(Option.fromNullishOr(request.target), { onNone: () => [], onSome: (target) => [target.kind] });
  return Schema.decodeUnknownEffect(SourceProcessingGrantSchema.fields.consumerModuleId)(request.consumerModuleId).pipe(
    Effect.map((consumerModuleId) =>
      grantOf(
        {
          allowTargetless: request.target === null && targetAdmission === undefined,
          consumerModuleId,
          operation: request.operation,
          targetKinds,
        },
        targetAdmission,
      ),
    ),
  );
};
/** One grant per consumer operation, with the union of the targets its plans name. */
const mergeGrants = (grants: readonly SourceProcessingGrant[]): SourceProcessingGrant[] => {
  const merged = new Map<string, SourceProcessingGrant>();
  for (const grant of grants) {
    const key = `${grant.consumerModuleId}\u0000${grant.operation}`;
    const current = merged.get(key);
    const targetAdmission = grant.targetAdmission ?? current?.targetAdmission;
    merged.set(
      key,
      grantOf(
        {
          allowTargetless: (current?.allowTargetless ?? false) || grant.allowTargetless,
          consumerModuleId: grant.consumerModuleId,
          operation: grant.operation,
          targetKinds: [...new Set([...(current?.targetKinds ?? []), ...grant.targetKinds])],
        },
        targetAdmission,
      ),
    );
  }
  return [...merged.values()];
};

type SeedInput = typeof SeedSchema.Type & { readonly connections: DatabaseConnectionPair };
interface AdmittedProfile {
  readonly ownerAdmission: PrivacySubjectOwnerEvidence;
  readonly profileId: string;
  readonly sourceReference: PrivacySourcePersonReference;
}
type PrivacyExecutor = Effect.Success<ReturnType<typeof makeWithDefaults<typeof privacyRelations>>>;
type PrivacyTransaction = Parameters<Parameters<PrivacyExecutor['transaction']>[0]>[0];
type FixtureScope = Pick<typeof SeedSchema.Type, 'tenantId' | 'legalEntityId'>;
const subjectForSource = Effect.fn('PrivacyNativeFixture.subjectForSource')(function* subjectForSource(
  transaction: PrivacyTransaction,
  scope: FixtureScope,
  source: PrivacySourceRecordIdentity,
  from: string,
  nextId: () => Effect.Effect<string, SourceProcessingNativeFixtureError>,
  subjects: Map<string, string>,
) {
  const identityKey = privacySourceSubjectIdentityKey(source);
  const cached = subjects.get(identityKey);
  if (cached !== undefined) {
    return cached;
  }
  const [existing] = yield* transaction
    .select({ id: privacySubjects.privacySubjectId })
    .from(privacySubjects)
    .where(
      and(
        eq(privacySubjects.tenantId, scope.tenantId),
        eq(privacySubjects.legalEntityId, scope.legalEntityId),
        eq(privacySubjects.subjectKind, 'SOURCE_ASSERTED'),
        eq(privacySubjects.sourceIdentityKey, identityKey),
      ),
    )
    .limit(1);
  if (existing !== undefined) {
    subjects.set(identityKey, existing.id);
    return existing.id;
  }
  const subjectId = yield* nextId();
  const record = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)({
    createdAt: from,
    subject: {
      kind: 'SOURCE_ASSERTED',
      source: {
        issuer: source.issuer,
        namespace: source.namespace,
        recordId: source.recordId,
        recordType: source.recordType,
        routeRef: source.routeRef,
      },
    },
    subjectRef: {
      moduleId: PRIVACY_MODULE_ID,
      resourceId: subjectId,
      resourceType: PRIVACY_SUBJECT_TYPE,
      tenantId: scope.tenantId,
    },
    updatedAt: from,
  });
  yield* transaction.insert(privacySubjects).values({
    ...scope,
    privacySubjectId: subjectId,
    sourceIdentityKey: identityKey,
    subjectKind: 'SOURCE_ASSERTED',
    subjectRecord: yield* Schema.encodeEffect(PrivacySubjectRecordSchema)(record),
  });
  subjects.set(identityKey, subjectId);
  return subjectId;
});
/**
 * Seed SUBJECT roots only. A DATA policy for a committed profile uses its own source root.
 */
const seedRouteAdmissions = Effect.fn('PrivacyNativeFixture.seedRouteAdmissions')(function* seedRouteAdmissions(input: {
  readonly authorizationId: string;
  readonly from: string;
  readonly nextId: () => Effect.Effect<string, SourceProcessingNativeFixtureError>;
  readonly person:
    | { readonly dataSubjectId: string; readonly personKey: string; readonly personSubjectId: string }
    | undefined;
  readonly scope: FixtureScope;
  readonly seed: typeof SeedSchema.Type;
  readonly subjects: Map<string, string>;
  readonly transaction: PrivacyTransaction;
}) {
  const { authorizationId, from, nextId, person, scope, seed, subjects, transaction } = input;
  const planSubjects: {
    readonly request: typeof SourceProcessingEligibilityRequestSchema.Type;
    readonly subjectId: string;
  }[] = [];
  const admitted = new Map<string, { record: unknown; subjectId: string }>();
  // A real intake admits customers and their child records through the Privacy Action instead.
  const ownSources =
    seed.admitSources === true || person !== undefined
      ? seed.contexts.flatMap(({ request }) => (request.source === null ? [] : [request]))
      : [];
  for (const request of ownSources) {
    if (request.source === null) {
      return yield* unavailable();
    }
    const { occurrenceId: _occurrenceId, ...locator } = request.source;
    const key = privacySourceSubjectIdentityKey(locator);
    const prior = admitted.get(key);
    if (person !== undefined && key !== person.personKey) {
      return yield* unavailable(undefined, 'A CHILD source requires a native Symmy admission');
    }
    const subjectId =
      prior?.subjectId ??
      person?.personSubjectId ??
      (yield* subjectForSource(transaction, scope, locator, from, nextId, subjects));
    admitted.set(key, {
      record: yield* Schema.encodeEffect(PrivacySourceRecordIdentitySchema)(locator),
      subjectId,
    });
    planSubjects.push({ request, subjectId: person?.dataSubjectId ?? subjectId });
  }
  yield* Effect.forEach(
    admitted,
    ([key, entry]) =>
      Effect.gen(function* insertAdmission() {
        yield* transaction
          .insert(sourceProcessingAdmissions)
          .values({
            ...scope,
            authorizationId,
            firstAdmittedAt: new Date(from),
            lastActionInvocationId: yield* nextId(),
            lastAdmittedAt: new Date(from),
            privacySubjectId: entry.subjectId,
            role: 'SUBJECT',
            sourceIdentityKey: key,
            sourceRecord: entry.record,
          })
          .onConflictDoNothing();
        const [stored] = yield* transaction
          .select({ subjectId: sourceProcessingAdmissions.privacySubjectId })
          .from(sourceProcessingAdmissions)
          .where(
            and(
              eq(sourceProcessingAdmissions.tenantId, scope.tenantId),
              eq(sourceProcessingAdmissions.legalEntityId, scope.legalEntityId),
              eq(sourceProcessingAdmissions.sourceIdentityKey, key),
              eq(sourceProcessingAdmissions.role, 'SUBJECT'),
            ),
          )
          .limit(1);
        if (stored?.subjectId !== entry.subjectId) {
          return yield* unavailable();
        }
        return yield* Effect.void;
      }),
    { concurrency: 1, discard: true },
  );
  return planSubjects;
});

const dataSubjectForProfile = Effect.fn('PrivacyNativeFixture.dataSubjectForProfile')(function* dataSubjectForProfile(
  transaction: PrivacyTransaction,
  scope: FixtureScope,
  admission: AdmittedProfile,
  from: string,
  nextId: () => Effect.Effect<string, SourceProcessingNativeFixtureError>,
) {
  const locator = { ...admission.sourceReference.source, recordId: admission.sourceReference.recordId };
  const [origin] = yield* transaction
    .select({ record: privacySubjects.subjectRecord })
    .from(privacySubjects)
    .where(
      and(
        eq(privacySubjects.tenantId, scope.tenantId),
        eq(privacySubjects.legalEntityId, scope.legalEntityId),
        eq(privacySubjects.subjectKind, 'SOURCE_ASSERTED'),
        eq(privacySubjects.sourceIdentityKey, privacySourceSubjectIdentityKey(locator)),
      ),
    )
    .limit(1);
  if (origin === undefined) {
    return yield* unavailable();
  }
  const sourceSubject = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)(origin.record);
  if (
    sourceSubject.subject.kind !== 'SOURCE_ASSERTED' ||
    sourceSubject.subjectRef.tenantId !== scope.tenantId ||
    privacySourceSubjectIdentityKey(sourceSubject.subject.source) !== privacySourceSubjectIdentityKey(locator)
  ) {
    return yield* unavailable();
  }
  const prior = yield* transaction
    .select({ record: privacySubjects.subjectRecord })
    .from(privacySubjects)
    .where(
      and(
        eq(privacySubjects.tenantId, scope.tenantId),
        eq(privacySubjects.legalEntityId, scope.legalEntityId),
        eq(privacySubjects.subjectKind, 'DATA_SUBJECT'),
        eq(
          sql<string>`${privacySubjects.subjectRecord}->'subject'->'sourceAdmission'->'sourceSubjectRef'->>'resourceId'`,
          sourceSubject.subjectRef.resourceId,
        ),
      ),
    )
    .limit(2);
  if (prior[0] !== undefined) {
    const record = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)(prior[0].record);
    if (
      prior.length !== 1 ||
      record.subject.kind !== 'DATA_SUBJECT' ||
      record.subject.partyRef.resourceId !== admission.ownerAdmission.partyRef.resourceId ||
      record.subject.partyRef.tenantId !== scope.tenantId
    ) {
      return yield* unavailable();
    }
    return {
      dataSubjectId: record.subjectRef.resourceId,
      personKey: privacySourceSubjectIdentityKey(locator),
      personSubjectId: sourceSubject.subjectRef.resourceId,
    };
  }
  const subjectId = yield* nextId();
  const record = yield* Schema.decodeUnknownEffect(PrivacySubjectRecordSchema)({
    createdAt: from,
    ownerAdmission: admission.ownerAdmission,
    subject: {
      kind: 'DATA_SUBJECT',
      partyRef: admission.ownerAdmission.partyRef,
      sourceAdmission: {
        occurrenceId: admission.sourceReference.occurrenceId,
        sourceSubjectRef: sourceSubject.subjectRef,
      },
    },
    subjectRef: {
      moduleId: PRIVACY_MODULE_ID,
      resourceId: subjectId,
      resourceType: PRIVACY_SUBJECT_TYPE,
      tenantId: scope.tenantId,
    },
    updatedAt: from,
  });
  yield* transaction.insert(privacySubjects).values({
    ...scope,
    privacySubjectId: subjectId,
    sourceIdentityKey: null,
    subjectKind: 'DATA_SUBJECT',
    subjectRecord: yield* Schema.encodeEffect(PrivacySubjectRecordSchema)(record),
  });
  return {
    dataSubjectId: subjectId,
    personKey: privacySourceSubjectIdentityKey(locator),
    personSubjectId: sourceSubject.subjectRef.resourceId,
  };
});
const IdentitySchema = Schema.Struct({
  address: Schema.OptionFromNullOr(Schema.String),
  bypass: Schema.Boolean,
  database: Schema.String,
  databaseOid: Schema.String,
  port: Schema.OptionFromNullOr(Schema.Number),
  role: Schema.String,
  roleOid: Schema.String,
  superuser: Schema.Boolean,
});
const sameNativePair = (
  administrative: readonly (typeof IdentitySchema.Type)[],
  operational: readonly (typeof IdentitySchema.Type)[],
  connections: DatabaseConnectionPair,
) => {
  const a = administrative.at(0);
  const r = operational.at(0);
  return (
    administrative.length === 1 &&
    operational.length === 1 &&
    a !== undefined &&
    r !== undefined &&
    a.database === connections.admin.database &&
    r.database === connections.runtime.database &&
    a.databaseOid === r.databaseOid &&
    a.role === connections.admin.user &&
    r.role === connections.runtime.user &&
    a.roleOid !== r.roleOid &&
    (a.superuser || a.bypass) &&
    !r.superuser &&
    !r.bypass &&
    Option.getOrElse(a.address, () => '') === Option.getOrElse(r.address, () => '') &&
    Option.getOrElse(a.port, () => 0) === Option.getOrElse(r.port, () => 0)
  );
};
const assertIsolatedConnections = Effect.fn('PrivacyNativeFixture.assertIsolatedConnections')(
  function* assertIsolatedConnections(connections: DatabaseConnectionPair) {
    const deployment = yield* Config.option(Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT'));
    const { admin, runtime } = connections;
    if (
      (Option.isSome(deployment) && ['stage', 'production'].includes(deployment.value)) ||
      !/^ontos_test_party_gateway_[a-f\d]{32}$/u.test(admin.database) ||
      admin.database !== runtime.database ||
      admin.user === runtime.user ||
      admin.host !== runtime.host ||
      admin.port !== runtime.port ||
      !['localhost', '127.0.0.1'].includes(admin.host)
    ) {
      return yield* unavailable();
    }
    return yield* Effect.void;
  },
);

/**
 * A canonical organization business intent keeps its exact context: one current applicability decision and contract
 * basis for the exact request, served to the Privacy owner through its configured contexts. No route grant covers it.
 */
const seedOrganizationContext = Effect.fn('PrivacyNativeFixture.seedOrganizationContext')(
  function* seedOrganizationContext(input: {
    readonly from: string;
    readonly nextId: () => Effect.Effect<string, SourceProcessingNativeFixtureError>;
    readonly plan: typeof PlanSchema.Type;
    readonly purposeId: string;
    readonly scope: FixtureScope;
    readonly seed: typeof SeedSchema.Type;
    readonly subjects: Map<string, string>;
    readonly transaction: PrivacyTransaction;
    readonly until: string;
    readonly versionId: string;
  }) {
    const { from, nextId, plan, purposeId, scope, seed, subjects, transaction, until, versionId } = input;
    const { source } = plan.request;
    if (source === null || new Set(seed.dataCategoryRefs).size !== 1) {
      return yield* unavailable(
        undefined,
        'An exact organization context needs a qualified source and one explicit internal processing category',
      );
    }
    const subjectId = yield* subjectForSource(transaction, scope, source, from, nextId, subjects);
    const fixtureId = yield* nextId();
    const processingScopeRef = { scopeId: `internal-source:${fixtureId}`, scopeType: PROCESSING_SCOPE_TYPE };
    const purposeRef = {
      moduleId: PRIVACY_MODULE_ID,
      resourceId: purposeId,
      resourceType: 'privacy.core.processing-purpose' as const,
      tenantId: seed.tenantId,
    };
    const authority = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityAuthoritySchema)({
      ...scope,
      controllerRef: {
        moduleId: PRIVACY_MODULE_ID,
        resourceId: seed.controllerRef,
        resourceType: 'privacy.core.controller',
        tenantId: seed.tenantId,
      },
      purposeRef,
      purposeVersionRef: {
        moduleId: PRIVACY_MODULE_ID,
        resourceId: versionId,
        resourceType: PURPOSE_VERSION_TYPE,
        tenantId: seed.tenantId,
      },
    });
    const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
      composition: { precedence: 1, strategy: 'EXPLICIT_PRECEDENCE' },
      effectiveFrom: from,
      effectiveTo: until,
      factPredicates: [{ dimension: 'CATEGORY', operator: 'ONE_OF', values: seed.dataCategoryRefs }],
      jurisdictionProfile: { profileKey: 'internal-fixture:explicit', profileVersion: '1' },
      mandatoryDimensions: ['CATEGORY'],
      policyKey: `internal-source-policy:${fixtureId}`,
      policyVersion: '1',
      scopeKey: `${processingScopeRef.scopeType}:${processingScopeRef.scopeId}:${plan.request.operation}`,
      sourceEvidenceRefs: [seed.contractEvidenceRef],
    });
    const applicabilityScope = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityScopeSchema)({
      facts: [
        ...seed.dataCategoryRefs.map((value) => ({ dimension: 'CATEGORY', value })),
        { dimension: 'CONTROLLER_SCOPE', value: seed.controllerRef },
        { dimension: 'PRIVACY_SUBJECT', value: subjectId },
        { dimension: 'PROCESSING_PURPOSE', value: purposeId },
        { dimension: 'PROCESSING_PURPOSE_VERSION', value: versionId },
        { dimension: 'RECIPIENT', value: plan.request.consumerModuleId },
      ],
      operation: plan.request.operation,
      processingScopeRef,
    });
    const receiptRef = `internal-source-authority:${fixtureId}`;
    const evidenceRefs = [seed.contractEvidenceRef];
    const decision = resolvePrivacyApplicability({
      authority,
      authorityEvidenceRefs: evidenceRefs,
      authorityReceiptRef: receiptRef,
      evaluatedAt: from,
      policies: [policy],
      proposedActivity: true,
      scope: applicabilityScope,
    });
    if (decision.outcome !== 'APPLICABLE') {
      return yield* unavailable(undefined, `Internal explicit fixture applicability is ${decision.outcome}`);
    }
    const decisionRef = `internal-source-decision:${fixtureId}`;
    yield* transaction.insert(applicabilityPolicies).values({
      ...scope,
      actionInvocationId: yield* nextId(),
      effectiveFrom: new Date(from),
      effectiveTo: new Date(until),
      policyKey: policy.policyKey,
      policyRecord: yield* Schema.encodeEffect(PrivacyApplicabilityPolicySchema)(policy),
      policyVersion: policy.policyVersion,
      scopeKey: policy.scopeKey,
    });
    yield* transaction.insert(applicabilityDecisions).values({
      ...scope,
      actionInvocationId: yield* nextId(),
      decisionId: decisionRef,
      decisionRecord: yield* Schema.encodeEffect(PrivacyApplicabilityDecisionSchema)(decision),
      evaluatedAt: new Date(from),
      operation: plan.request.operation,
      outcome: decision.outcome,
      processingScopeRef: processingScopeRef.scopeId,
    });
    const assignmentId = yield* nextId();
    const assignment = yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentSchema)({
      actor: { principalId: seed.governancePrincipalId, tenantId: seed.tenantId },
      applicabilityDecision: decision,
      assignmentRef: {
        moduleId: PRIVACY_MODULE_ID,
        resourceId: assignmentId,
        resourceType: LEGAL_BASIS_ASSIGNMENT_TYPE,
        tenantId: seed.tenantId,
      },
      basis: 'CONTRACT',
      basisVersion: 'INTERNAL_EXPLICIT_CONTRACT_FIXTURE_V1',
      decision: 'APPROVED',
      effectiveFrom: from,
      effectiveTo: until,
      provenance: {
        decisionEvidenceRefs: evidenceRefs,
        policyRef: policy.policyKey,
        policyVersion: policy.policyVersion,
        reason: 'INTERNAL ONLY explicit contract fixture; no production customer or consent assertion',
        recordedAt: from,
      },
      scope: {
        controllerRef: seed.controllerRef,
        operation: plan.request.operation,
        processingScopeRef,
        purposeRef,
        purposeVersionId: versionId,
      },
    });
    yield* transaction.insert(legalBasisAssignments).values({
      ...scope,
      actionInvocationId: yield* nextId(),
      assignmentRecord: yield* Schema.encodeEffect(PrivacyLegalBasisAssignmentSchema)(assignment),
      assignmentRef: assignmentId,
      decision: 'APPROVED',
      effectiveFrom: new Date(from),
      effectiveTo: new Date(until),
      processingScopeRef: processingScopeRef.scopeId,
    });
    return yield* Schema.decodeUnknownEffect(SourceProcessingContextSchema)({
      ...scope,
      ...plan,
      applicabilityAuthority: {
        asOf: from,
        authority,
        decisionEvaluatedAt: from,
        decisionOutcome: decision.outcome,
        decisionRef,
        evidenceRefs,
        receiptRef,
        scope: applicabilityScope,
        status: 'CURRENT',
        validUntil: until,
      },
      authorityIncarnation: `internal-source:${fixtureId}`,
      authorityRevision: 'internal:1',
      contentScopeRefs: seed.dataCategoryRefs,
      effectiveFrom: from,
      intendedScope: {
        controllerRef: seed.controllerRef,
        dataCategoryRefs: seed.dataCategoryRefs,
        operation: plan.request.operation,
        processingScopeRef,
        purposeRef: purposeId,
        purposeVersionId: versionId,
        recipientRefs: [plan.request.consumerModuleId],
        subjectRef: {
          moduleId: PRIVACY_MODULE_ID,
          resourceId: subjectId,
          resourceType: PRIVACY_SUBJECT_TYPE,
          tenantId: seed.tenantId,
        },
      },
      resourceRefs: plan.request.target === null ? [subjectId] : [subjectId, plan.request.target.resourceId],
      validUntil: until,
    });
  },
);

/** INTERNAL ONLY. Opens both connections itself; no executor or production grant escapes.
 * This creates explicit fixture governance, not a claim of a real customer's contract or consent.
 * Production receiving still uses the normal public Read, current ledgers and owner proof.
 */
const seedNativeProcessing = Effect.fn('PrivacyNativeFixture.seedSourceProcessing')(
  function* seedSourceProcessingNativeFixture(input: SeedInput, admission?: AdmittedProfile) {
    const seed = yield* Schema.decodeUnknownEffect(SeedSchema)(input).pipe(Effect.mapError(unavailable));
    yield* assertIsolatedConnections(input.connections);
    const { admin, runtime } = input.connections;
    if (
      seed.contexts.some(
        ({ request, targetAdmission }) =>
          request.source === null ||
          (admission === undefined
            ? request.target !== null && request.organizationBusinessUse === undefined
            : !(
                (request.target?.kind === 'RETAIL_CUSTOMER_PROFILE' &&
                  request.target.resourceId === admission.profileId) ||
                (request.target?.kind === 'PARTY' &&
                  request.target.resourceId === admission.ownerAdmission.partyRef.resourceId)
              ) || targetAdmission !== undefined),
      )
    ) {
      return yield* unavailable();
    }
    const [adminConfiguration, runtimeConfiguration] = yield* Effect.all([
      configureDatabasePool(Redacted.make(admin.connectionString), DATABASE_POOLS.operator),
      configureDatabasePool(Redacted.make(runtime.connectionString), DATABASE_POOLS.ownerRequest),
    ]).pipe(Effect.mapError(unavailable));
    const adminClient = yield* PgClient.make({ ...adminConfiguration, maxConnections: 1 }).pipe(
      Effect.mapError(unavailable),
    );
    const runtimeClient = yield* PgClient.make({ ...runtimeConfiguration, maxConnections: 1 }).pipe(
      Effect.mapError(unavailable),
    );
    const [adminRows, runtimeRows] = yield* Effect.all([
      adminClient`select current_database() as database, current_user as role,
        d.oid::text as "databaseOid", r.oid::text as "roleOid", r.rolsuper as superuser,
        r.rolbypassrls as bypass, inet_server_addr()::text as address, inet_server_port() as port
        from pg_database d cross join pg_roles r where d.datname=current_database() and r.rolname=current_user`,
      runtimeClient`select current_database() as database, current_user as role,
        d.oid::text as "databaseOid", r.oid::text as "roleOid", r.rolsuper as superuser,
        r.rolbypassrls as bypass, inet_server_addr()::text as address, inet_server_port() as port
        from pg_database d cross join pg_roles r where d.datname=current_database() and r.rolname=current_user`,
    ]).pipe(Effect.mapError(unavailable));
    const [administrative, operational] = yield* Effect.all([
      Schema.decodeUnknownEffect(Schema.Array(IdentitySchema))(adminRows),
      Schema.decodeUnknownEffect(Schema.Array(IdentitySchema))(runtimeRows),
    ]).pipe(Effect.mapError(unavailable));
    if (!sameNativePair(administrative, operational, input.connections)) {
      return yield* unavailable();
    }
    const database = yield* makeWithDefaults({ relations: privacyRelations }).pipe(
      Effect.provideService(PgClient.PgClient, adminClient),
    );
    const crypto = yield* SecureRandom.SecureRandom;
    const nextId = () => crypto.uuidV4();
    const now = yield* DateTime.now;
    const from = DateTime.formatIso(DateTime.subtract(now, { minutes: 1 }));
    const until = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
    const purposeId = yield* nextId();
    const versionId = yield* nextId();
    const scope = { legalEntityId: seed.legalEntityId, tenantId: seed.tenantId };
    const purposeRef = {
      moduleId: PRIVACY_MODULE_ID,
      resourceId: purposeId,
      resourceType: 'privacy.core.processing-purpose' as const,
      tenantId: seed.tenantId,
    };
    const subjects = new Map<string, string>();
    const planSubjects: {
      readonly request: typeof SourceProcessingEligibilityRequestSchema.Type;
      readonly subjectId: string;
    }[] = [];
    const authorizationRefs: (typeof SourceProcessingAuthorizationSchema.Type)['authorizationRef'][] = [];
    const contexts: SourceProcessingContext[] = [];
    let stage = 'native connection challenge';
    yield* database
      .transaction(
        Effect.fn('PrivacyNativeFixture.prepareOwner')(function* prepareOwner(transaction) {
          // An unpredictable live lock challenge proves both actual connections reach this
          // transaction's database, independently of matching configured names and catalog OIDs.
          const challengeRows = yield* transaction.execute(
            sql`select hashtextextended(gen_random_uuid()::text, 0)::text as key`,
            'objects',
          );
          const challenges = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ key: Schema.String.check(Schema.isPattern(/^-?\d+$/u)) })),
          )(challengeRows);
          const challenge = challenges.at(0);
          if (challenges.length !== 1 || challenge === undefined) {
            return yield* unavailable();
          }
          yield* transaction.execute(sql`select pg_advisory_xact_lock(${challenge.key}::bigint)`, 'objects');
          const response = yield* runtimeClient.withTransaction(
            runtimeClient`select pg_try_advisory_xact_lock(${challenge.key}::bigint) as acquired`,
          );
          const matched = yield* Schema.decodeUnknownEffect(
            Schema.Array(Schema.Struct({ acquired: Schema.Literal(false) })),
          )(response);
          if (matched.length !== 1) {
            return yield* unavailable();
          }
          stage = 'processing purpose';
          yield* transaction.insert(processingPurposes).values({
            ...scope,
            businessCode: `INTERNAL_${purposeId.replaceAll('-', '').toUpperCase()}`,
            governanceOwnerId: seed.governancePrincipalId,
            lifecycle: 'ACTIVE',
            processingPurposeId: purposeId,
          });
          yield* transaction.insert(purposeVersions).values({
            ...scope,
            actionInvocationId: yield* nextId(),
            effectiveFrom: new Date(from),
            effectiveTo: new Date(until),
            meaning: `INTERNAL FIXTURE: ${seed.meaning}`,
            processingPurposeId: purposeId,
            purposeVersionId: versionId,
            requiredConsentDimensions: [],
            versionNumber: 1,
          });
          stage = 'Privacy subject';
          const committedPerson =
            admission === undefined
              ? undefined
              : yield* dataSubjectForProfile(transaction, scope, admission, from, nextId);
          const dataSubjectId = committedPerson?.dataSubjectId;
          stage = 'organization business contexts';
          for (const plan of seed.contexts.filter(({ request }) => request.organizationBusinessUse !== undefined)) {
            contexts.push(
              yield* seedOrganizationContext({
                from,
                nextId,
                plan,
                purposeId,
                scope,
                seed,
                subjects,
                transaction,
                until,
                versionId,
              }),
            );
          }
          // Only personal plans belong to the standing authorization of the route.
          const routeSeed = {
            ...seed,
            contexts: seed.contexts.filter(({ request }) => request.organizationBusinessUse === undefined),
          };
          if (routeSeed.contexts.length === 0) {
            return yield* Effect.void;
          }
          stage = 'route plans';
          const [first] = routeSeed.contexts;
          const firstSource = first?.request.source;
          if (first === undefined || firstSource === null || firstSource === undefined) {
            return yield* unavailable();
          }
          const route = {
            issuer: firstSource.issuer,
            namespace: firstSource.namespace,
            routeRef: firstSource.routeRef,
          };
          const planSources = routeSeed.contexts.flatMap(({ request }) => {
            const own = request.source === null ? [] : [request.source];
            const person =
              request.partySourceReference === undefined
                ? []
                : [{ ...request.partySourceReference.source, recordId: request.partySourceReference.recordId }];
            return [...own, ...person];
          });
          if (
            planSources.some(
              (source) =>
                source.issuer !== route.issuer ||
                source.namespace !== route.namespace ||
                source.routeRef !== route.routeRef,
            )
          ) {
            return yield* unavailable(undefined, 'One fixture seeds the standing authorization of exactly one route');
          }
          stage = 'prior route authorization';
          const prior = yield* transaction
            .select({
              id: sourceProcessingAuthorizations.authorizationId,
              record: sourceProcessingAuthorizations.authorizationRecord,
            })
            .from(sourceProcessingAuthorizations)
            .where(
              and(
                eq(sourceProcessingAuthorizations.tenantId, scope.tenantId),
                eq(sourceProcessingAuthorizations.legalEntityId, scope.legalEntityId),
                eq(sourceProcessingAuthorizations.lifecycle, 'ACTIVE'),
                eq(sourceProcessingAuthorizations.sourceIssuer, route.issuer),
                eq(sourceProcessingAuthorizations.sourceNamespace, route.namespace),
                eq(sourceProcessingAuthorizations.sourceRouteRef, route.routeRef),
              ),
            );
          const priorAuthorizations = yield* Effect.forEach(
            prior,
            ({ record }) => Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)(record),
            { concurrency: 1 },
          );
          const endedAt = DateTime.formatIso(now);
          for (const authorization of priorAuthorizations) {
            const ended = {
              ...authorization,
              endedAt,
              endedBy: { principalId: seed.governancePrincipalId, tenantId: seed.tenantId },
              endReason: 'INTERNAL FIXTURE: superseded by a later fixture authorization of the same route',
              lifecycle: 'ENDED' as const,
              revision: authorization.revision + 1,
            };
            yield* transaction
              .update(sourceProcessingAuthorizations)
              .set({
                authorizationRecord: yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(ended),
                endedAt: new Date(endedAt),
                endedByActionInvocationId: yield* nextId(),
                lifecycle: 'ENDED',
                revision: ended.revision,
              })
              .where(
                and(
                  eq(sourceProcessingAuthorizations.tenantId, scope.tenantId),
                  eq(sourceProcessingAuthorizations.legalEntityId, scope.legalEntityId),
                  eq(sourceProcessingAuthorizations.authorizationId, authorization.authorizationRef.resourceId),
                ),
              );
          }
          const authorizationId = yield* nextId();
          const processingScopeRef = yield* sourceProcessingScopeRef(authorizationId);
          stage = 'controller responsibility';
          const controllerHolder = {
            moduleId: CORE_IDENTITY_MODULE_ID,
            resourceId: seed.controllerRef,
            resourceType: LEGAL_ENTITY_TYPE,
            tenantId: seed.tenantId,
          } as const;
          const responsibilityId = yield* nextId();
          const responsibility = yield* Schema.decodeUnknownEffect(PrivacyResponsibilityAssignmentSchema)({
            actor: { principalId: seed.governancePrincipalId, tenantId: seed.tenantId },
            assignmentRef: {
              moduleId: PRIVACY_MODULE_ID,
              resourceId: responsibilityId,
              resourceType: RESPONSIBILITY_ASSIGNMENT_TYPE,
              tenantId: seed.tenantId,
            },
            effectiveFrom: from,
            effectiveTo: until,
            holder: { holder: controllerHolder, holderKind: 'LEGAL_ENTITY' },
            provenance: {
              decisionEvidenceRefs: [seed.contractEvidenceRef],
              reason: 'INTERNAL ONLY explicit controller fixture',
              recordedAt: from,
            },
            role: 'CONTROLLER',
            scopeRef: processingScopeRef,
          });
          yield* transaction.insert(responsibilityAssignments).values({
            ...scope,
            actionInvocationId: yield* nextId(),
            assignmentRecord: yield* Schema.encodeEffect(PrivacyResponsibilityAssignmentSchema)(responsibility),
            assignmentRef: responsibilityId,
            effectiveFrom: new Date(from),
            effectiveTo: new Date(until),
            role: 'CONTROLLER',
            scopeRef: processingScopeRef.scopeId,
          });
          stage = 'applicability authority';
          const authority = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityAuthoritySchema)({
            ...scope,
            controllerRef: controllerHolder,
            purposeRef,
            purposeVersionRef: {
              moduleId: PRIVACY_MODULE_ID,
              resourceId: versionId,
              resourceType: PURPOSE_VERSION_TYPE,
              tenantId: seed.tenantId,
            },
          });
          const grants = mergeGrants([
            ...(seed.grants ?? []),
            ...priorAuthorizations.flatMap(({ grants: priorGrants }) => priorGrants),
            ...(yield* Effect.all(routeSeed.contexts.map(fixtureGrant))),
          ]);
          const principals = [
            ...new Map(
              [
                ...priorAuthorizations.flatMap(({ principals: priorPrincipals }) => priorPrincipals),
                ...routeSeed.contexts.map(({ authMethod, principalId }) => ({ authMethod, principalId })),
              ].map((principal) => [`${principal.authMethod}:${principal.principalId}`, principal]),
            ).values(),
          ];
          const scopeTemplate = yield* Schema.decodeUnknownEffect(SourceProcessingScopeTemplateSchema)({
            controllerRef: seed.controllerRef,
            dataCategoryRefs: seed.dataCategoryRefs,
            operation: SourceRouteProcessingOperation,
            processingScopeRef,
            purposeRef: purposeId,
            purposeVersionId: versionId,
            recipientRefs: [...new Set(grants.map(({ consumerModuleId }) => consumerModuleId))].toSorted(),
          });
          stage = 'applicability policy';
          const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
            composition: { precedence: 1, strategy: 'EXPLICIT_PRECEDENCE' },
            effectiveFrom: from,
            effectiveTo: until,
            factPredicates: [
              { dimension: 'CATEGORY', operator: 'ONE_OF', values: seed.dataCategoryRefs },
              { dimension: 'RECIPIENT', operator: 'ONE_OF', values: scopeTemplate.recipientRefs },
            ],
            jurisdictionProfile: { profileKey: 'internal-fixture:explicit', profileVersion: '1' },
            mandatoryDimensions: ['CATEGORY'],
            policyKey: `internal-source-policy:${authorizationId}`,
            policyVersion: '1',
            scopeKey: `${processingScopeRef.scopeType}:${processingScopeRef.scopeId}:${SourceRouteProcessingOperation}`,
            sourceEvidenceRefs: [seed.contractEvidenceRef],
          });
          const receiptRef = `privacy.source-processing-authorization:${authorizationId}`;
          const evidenceRefs = [seed.contractEvidenceRef];
          const decision = resolvePrivacyApplicability({
            authority,
            authorityEvidenceRefs: evidenceRefs,
            authorityReceiptRef: receiptRef,
            evaluatedAt: from,
            policies: [policy],
            proposedActivity: true,
            responsibilityAssignmentRefs: [responsibility.assignmentRef],
            scope: sourceProcessingApplicabilityScope(scopeTemplate),
          });
          if (decision.outcome !== 'APPLICABLE') {
            return yield* unavailable(undefined, `Internal explicit fixture applicability is ${decision.outcome}`);
          }
          const decisionRef = `internal-source-decision:${authorizationId}`;
          stage = 'applicability ledger';
          yield* transaction.insert(applicabilityPolicies).values({
            ...scope,
            actionInvocationId: yield* nextId(),
            effectiveFrom: new Date(from),
            effectiveTo: new Date(until),
            policyKey: policy.policyKey,
            policyRecord: yield* Schema.encodeEffect(PrivacyApplicabilityPolicySchema)(policy),
            policyVersion: policy.policyVersion,
            scopeKey: policy.scopeKey,
          });
          yield* transaction.insert(applicabilityDecisions).values({
            ...scope,
            actionInvocationId: yield* nextId(),
            decisionId: decisionRef,
            decisionRecord: yield* Schema.encodeEffect(PrivacyApplicabilityDecisionSchema)(decision),
            evaluatedAt: new Date(from),
            operation: SourceRouteProcessingOperation,
            outcome: decision.outcome,
            processingScopeRef: processingScopeRef.scopeId,
          });
          const assignmentId = yield* nextId();
          stage = 'explicit contract basis';
          const assignment = yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentSchema)({
            actor: { principalId: seed.governancePrincipalId, tenantId: seed.tenantId },
            applicabilityDecision: decision,
            assignmentRef: {
              moduleId: PRIVACY_MODULE_ID,
              resourceId: assignmentId,
              resourceType: LEGAL_BASIS_ASSIGNMENT_TYPE,
              tenantId: seed.tenantId,
            },
            basis: 'CONTRACT',
            basisVersion: 'INTERNAL_EXPLICIT_CONTRACT_FIXTURE_V1',
            decision: 'APPROVED',
            effectiveFrom: from,
            effectiveTo: until,
            provenance: {
              decisionEvidenceRefs: evidenceRefs,
              policyRef: policy.policyKey,
              policyVersion: policy.policyVersion,
              reason: 'INTERNAL ONLY explicit contract fixture; no production customer or consent assertion',
              recordedAt: from,
            },
            scope: {
              controllerRef: seed.controllerRef,
              operation: SourceRouteProcessingOperation,
              processingScopeRef,
              purposeRef,
              purposeVersionId: versionId,
            },
          });
          yield* transaction.insert(legalBasisAssignments).values({
            ...scope,
            actionInvocationId: yield* nextId(),
            assignmentRecord: yield* Schema.encodeEffect(PrivacyLegalBasisAssignmentSchema)(assignment),
            assignmentRef: assignmentId,
            decision: 'APPROVED',
            effectiveFrom: new Date(from),
            effectiveTo: new Date(until),
            processingScopeRef: processingScopeRef.scopeId,
          });
          stage = 'standing route authorization';
          const recordTypes = [
            ...new Set([
              ...priorAuthorizations.flatMap(({ source }) => source.recordTypes),
              ...planSources.map(({ recordType }) => recordType),
            ]),
          ];
          const authorization = yield* Schema.decodeUnknownEffect(SourceProcessingAuthorizationSchema)({
            applicability: { authority, decisionRef, evaluatedAt: from, evidenceRefs, receiptRef },
            authorizationRef: {
              moduleId: PRIVACY_MODULE_ID,
              resourceId: authorizationId,
              resourceType: 'privacy.core.source-processing-authorization',
              tenantId: seed.tenantId,
            },
            createdAt: from,
            createdBy: { principalId: seed.governancePrincipalId, tenantId: seed.tenantId },
            endedAt: null,
            endedBy: null,
            endReason: null,
            grants,
            legalBasisAssignmentRef: assignment.assignmentRef,
            legalEntityId: seed.legalEntityId,
            lifecycle: 'ACTIVE',
            principals,
            responsibilityAssignmentRefs: [responsibility.assignmentRef],
            revision: 1,
            scopeTemplate,
            source: { ...route, recordTypes },
          });
          yield* transaction.insert(sourceProcessingAuthorizations).values({
            ...scope,
            authorizationId,
            authorizationRecord: yield* Schema.encodeEffect(SourceProcessingAuthorizationSchema)(authorization),
            createdAt: new Date(from),
            createdByActionInvocationId: yield* nextId(),
            lifecycle: 'ACTIVE',
            revision: 1,
            sourceIssuer: route.issuer,
            sourceNamespace: route.namespace,
            sourceRouteRef: route.routeRef,
          });
          stage = 'admitted source subjects';
          planSubjects.push(
            ...(yield* seedRouteAdmissions({
              authorizationId,
              from,
              nextId,
              person: committedPerson,
              scope,
              seed: routeSeed,
              subjects,
              transaction,
            })),
          );
          if (dataSubjectId !== undefined) {
            subjects.set('DATA_SUBJECT', dataSubjectId);
          }
          authorizationRefs.push(authorization.authorizationRef);
          return yield* Effect.void;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          Schema.is(SourceProcessingNativeFixtureError)(cause)
            ? cause
            : unavailable(cause, `The isolated Privacy native fixture failed at ${stage}`),
        ),
      );
    return {
      authorizationRef: authorizationRefs[0],
      /** The exact contexts of the organization business plans, for the Privacy owner's configured contexts. */
      contexts,
      plans: planSubjects,
      purposeRef,
      subjectRefs: [...new Set(subjects.values())],
    };
  },
  Effect.scoped,
  Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
);

export const seedSourceProcessingNativeFixture = (input: SeedInput) => seedNativeProcessing(input);

interface NativeOwnerProofTransport {
  readonly authorization: Redacted.Redacted;
  readonly baseUrl: string;
  readonly compositionRevision: string;
  readonly requestCorrelation: string;
}
type CommittedProfileSeedInput = SeedInput & {
  readonly personAdmission?: NativeOwnerProofTransport;
  readonly profileReceipt: NativeOwnerProofTransport & {
    readonly request: typeof CustomerProfileSourceRequestSchema.Type;
  };
};

/** Separate INTERNAL governance setup BETWEEN independent jobs. A fresh public CCC receipt
 * projects the actual Party proof made under its live lease; no caller-supplied receipt is authority.
 * The original source anchor stays immutable; a new DATA_SUBJECT, purpose and basis are recorded.
 */
export const seedCommittedProfileSourceProcessingNativeFixture = Effect.fn('PrivacyNativeFixture.seedCommittedProfile')(
  function* seedCommittedProfile(input: CommittedProfileSeedInput) {
    yield* assertIsolatedConnections(input.connections);
    const request = yield* Schema.decodeUnknownEffect(CustomerProfileSourceRequestSchema)(
      input.profileReceipt.request,
    ).pipe(Effect.mapError((cause) => unavailable(cause, 'The committed Profile fixture request is invalid')));
    if (request.mode !== 'MINIMAL_RECEIPT') {
      return yield* unavailable(undefined, 'A minimal current Profile receipt is required');
    }
    const transport = input.profileReceipt;
    const result = yield* executeCustomerProfileSourceWithAuthorization(
      request,
      Redacted.value(transport.authorization),
      transport.requestCorrelation,
      { baseUrl: transport.baseUrl, compositionRevision: transport.compositionRevision },
    ).pipe(Effect.mapError((cause) => unavailable(cause, 'The current committed Profile receipt could not be read')));
    const decoded = yield* Schema.decodeUnknownEffect(Schema.toType(CustomerProfileSourceResponseSchema))(result).pipe(
      Effect.mapError((cause) => unavailable(cause, 'The decoded current committed Profile receipt is invalid')),
    );
    const admission = yield* Match.value(decoded).pipe(
      Match.tag('MINIMAL_RECEIPT', ({ currentAdmission, receipt }) =>
        Effect.gen(function* verifyCommittedProfile() {
          const { partySourceReference, source, subject } = receipt.intent;
          const { profileRef } = receipt.result;
          if (
            receipt.result.outcome !== 'PROFILE_CREATED' ||
            source === undefined ||
            partySourceReference === undefined ||
            profileRef.tenantId !== input.tenantId ||
            subject.partyRef.tenantId !== input.tenantId ||
            subject.sellingLegalEntityRef.resourceId !== input.legalEntityId ||
            source.issuer !== request.issuer ||
            source.namespace !== request.namespace ||
            source.recordType !== request.recordType ||
            source.mappingRevision !== request.mappingRevision ||
            source.route.id !== request.route.id ||
            source.route.revision !== request.route.revision ||
            source.effectId !== request.effectId ||
            receipt.result.sourceEffect?.effectId !== request.effectId
          ) {
            return yield* unavailable(
              undefined,
              'The current receipt does not attest the isolated committed Retail Profile',
            );
          }
          const partyRef = yield* Schema.decodeUnknownEffect(PrivacyPartyRefSchema)(subject.partyRef).pipe(
            Effect.mapError(unavailable),
          );
          const sourceEquivalent = Schema.toEquivalence(PrivacySourcePersonReferenceSchema);
          if (!sourceEquivalent(currentAdmission.sourceReference, partySourceReference)) {
            return yield* unavailable(
              undefined,
              'The projected Party citation does not match the committed Profile receipt',
            );
          }
          const resolvedPerson = yield* admitCurrentSourcePersonProof(partyRef, input.tenantId, currentAdmission).pipe(
            withStandInDatabaseClock,
            Effect.mapError((cause) => unavailable(cause, 'The committed Profile current Party proof is unavailable')),
          );
          return {
            ownerAdmission: resolvedPerson.evidence,
            personAdmission: resolvedPerson.proof,
            profileId: profileRef.resourceId,
            profileReceipt: receipt,
            sourceReference: partySourceReference,
          };
        }),
      ),
      Match.orElse(() => Effect.fail(unavailable(undefined, 'A current minimal Retail Profile receipt is required'))),
    );
    const seeded = yield* seedNativeProcessing(input, admission);
    return { ...seeded, personAdmission: admission.personAdmission, profileReceipt: admission.profileReceipt };
  },
);

/** Native export is a distinct plan, never a source fixture with its source guard relaxed.
 * All owner refs are supplied from normal fixture owner actions/configuration, not fabricated issuers.
 */
export const NativeProfileExportSeedPlanSchema = Schema.Struct({
  authMethod: Schema.Literal('api_key'),
  configuredRecipientRef: PrivacyOwnerResourceRefSchema,
  contractEvidenceRef: Ref,
  dataCategoryRef: PrivacyOwnerResourceRefSchema,
  exportMode: Schema.Literal('NAME_ONLY'),
  fixturePurpose: Schema.Literal(NATIVE_FIXTURE_PURPOSE),
  kind: Schema.Literal('NATIVE_PERSON_PROFILE_EXPORT'),
  legalEntityId: LegalEntityId,
  originalPrincipalId: PrincipalId,
  partyRef: PrivacyPartyRefSchema,
  privacySubjectId: PrivacySubjectRecordSchema.fields.subjectRef.fields.resourceId.check(Schema.isUUID()),
  processingScopeId: ProcessingScopeRefSchema.fields.scopeId.check(Schema.isUUID()),
  profileEffectiveAt: PrivacyIsoTimestampSchema,
  profileRef: RetailCustomerProfileRefSchema,
  retentionRequest: PrivacyRetentionRuleUpsertRequestSchema,
  systemOfRecordRef: PrivacyOwnerResourceRefSchema,
  tenantId: TenantId,
  validUntil: PrivacyIsoTimestampSchema,
}).check(
  Schema.makeFilter((plan) => {
    const refs = [
      plan.partyRef,
      plan.profileRef,
      plan.configuredRecipientRef,
      plan.dataCategoryRef,
      plan.systemOfRecordRef,
    ];
    if (refs.some((ref) => ref.tenantId !== plan.tenantId)) {
      return 'Every native export owner reference must belong to the fixture Tenant';
    }
    if (privacySubjectRefForParty(plan.partyRef).resourceId !== plan.privacySubjectId) {
      return 'Native PERSON export must use the Privacy subject identity for this exact Party';
    }
    if (
      plan.configuredRecipientRef.moduleId !== PRIVACY_MODULE_ID ||
      plan.configuredRecipientRef.resourceType !== 'privacy.core.recipient' ||
      !Schema.is(Schema.String.check(Schema.isUUID()))(plan.configuredRecipientRef.resourceId)
    ) {
      return 'Native export requires an explicit durable configured Recipient, never a consumer/receiver alias';
    }
    if (
      plan.dataCategoryRef.moduleId !== PRIVACY_MODULE_ID ||
      plan.dataCategoryRef.resourceType !== 'privacy.core.data-category' ||
      plan.systemOfRecordRef.moduleId !== PARTY_MODULE_ID ||
      plan.systemOfRecordRef.resourceType !== 'party.registry.system-of-record'
    ) {
      return 'Native name export requires exact Privacy category and Party system-of-record owner references';
    }
    if (
      plan.retentionRequest.applicability !== 'PROSPECTIVE_ONLY' ||
      Option.isSome(plan.retentionRequest.retroactiveApprovalRef)
    ) {
      return 'The native PERSON fixture cannot invent retroactive retention approval';
    }
    return plan.retentionRequest.contentScopeRef === ProfileExportContentScopes.PERSON_NAME
      ? undefined
      : 'The native PERSON fixture covers only the published PERSON_NAME content scope';
  }),
);
export type NativeProfileExportSeedPlan = typeof NativeProfileExportSeedPlanSchema.Encoded;

type NativeActionFixtureConfiguration = Parameters<typeof makeLiveOperationFixture>[0];
export type NativeProfileExportSetupConfiguration = Pick<NativeActionFixtureConfiguration, 'spiceDbEnvironment'> &
  Required<
    Pick<
      NativeActionFixtureConfiguration,
      | 'allowedAudiences'
      | 'applicationComposition'
      | 'compositionRevision'
      | 'databaseIdentities'
      | 'expectedDeployment'
      | 'moduleKeys'
    >
  >;

type NativeActionFixtureEffect = ReturnType<typeof makeLiveOperationFixture>;
type NativeActionFixture = Effect.Success<NativeActionFixtureEffect>;
type NativeExportSetupFailure =
  | SourceProcessingNativeFixtureError
  | NativeProfileExportFixturePrerequisiteError
  | Schema.SchemaError
  | Effect.Error<NativeActionFixtureEffect | ReturnType<typeof assertIsolatedConnections>>;
type NativeExportSetupRequirements = SecureRandom.SecureRandom | Scope.Scope;
interface NativeExportSetupInput {
  readonly configuration: NativeProfileExportSetupConfiguration;
  readonly ownedDatabase: OwnedNativeDatabaseFixture;
}
export interface NativeProfileExportSetupFixture {
  readonly actionContext: Context.Context<Layer.Success<NativeActionFixture['layer']>>;
  readonly actionFixture: NativeActionFixture;
  readonly connections: OwnedNativeDatabaseFixture['connections'];
  readonly governancePrincipal: NativeActionFixture['manager'] & {
    readonly legalEntityId: NativeActionFixture['legalEntityId'];
  };
  readonly legalEntityId: NativeActionFixture['legalEntityId'];
  readonly ownedDatabase: OwnedNativeDatabaseFixture;
  readonly planBase: Pick<
    typeof NativeProfileExportSeedPlanSchema.Type,
    | 'authMethod'
    | 'configuredRecipientRef'
    | 'contractEvidenceRef'
    | 'dataCategoryRef'
    | 'exportMode'
    | 'fixturePurpose'
    | 'kind'
    | 'legalEntityId'
    | 'processingScopeId'
    | 'systemOfRecordRef'
    | 'tenantId'
  >;
  readonly retentionRuleRef: string;
  readonly secondaryLegalEntity: NonNullable<NativeActionFixture['secondaryLegalEntity']>;
  readonly subjectRefForParty: typeof privacySubjectRefForParty;
  readonly tenantId: NativeActionFixture['tenantId'];
}

/** First phase: one normal Action creator on the SAME owned database. The HTTP consumer adopts
 * its tenancy before registering the original integration. The manager intentionally has its own
 * provider subject, never the browser operator's subject. Only named Privacy setup Actions get a gate.
 */
export const makeNativeProfileExportSetupFixture: (
  input: NativeExportSetupInput,
) => Effect.Effect<NativeProfileExportSetupFixture, NativeExportSetupFailure, NativeExportSetupRequirements> =
  Effect.fn('PrivacyNativeFixture.makeNativeExportSetup')(function* makeNativeProfileExportSetup(
    input: NativeExportSetupInput,
  ) {
    const { configuration, ownedDatabase } = input;
    const { connections } = ownedDatabase;
    yield* requireOwnedNativeDatabaseFixture(ownedDatabase, {
      adminConnectionString: Redacted.make(connections.admin.connectionString),
      purpose: NATIVE_FIXTURE_PURPOSE,
      runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
    }).pipe(Effect.mapError(unavailable));
    yield* assertIsolatedConnections(connections);
    if (
      !configuration.moduleKeys.includes(PRIVACY_MODULE_ID) ||
      !configuration.moduleKeys.includes(PARTY_MODULE_ID) ||
      !configuration.allowedAudiences.includes('privacy') ||
      !configuration.allowedAudiences.includes('party-registry')
    ) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason:
          'Native export setup needs explicit Privacy and Party modules/audiences from the actual application snapshot',
      });
    }
    const actions = [
      createPrivacySubjectAction,
      createProcessingPurposeAction,
      assignPrivacyResponsibilityAction,
      recordApplicabilityPolicyAction,
      recordPrivacyApplicabilityAction,
      assignLegalBasisAction,
      upsertRetentionRuleAction,
      createProcessingActivityAction,
      transitionProcessingActivityAction,
    ];
    const access: Record<string, 'allowed'> = {};
    for (const action of actions) {
      const key = action.descriptor.accessDeclaration?.key;
      if (key === undefined) {
        return yield* new NativeProfileExportFixturePrerequisiteError({
          reason: 'A normal Privacy setup Action has no access declaration',
        });
      }
      access[key] = 'allowed';
    }
    const actionFixture = yield* Effect.acquireRelease(
      makeLiveOperationFixture({
        ...configuration,
        access,
        actionExecutor: 'manager-only',
        actionKeys: actions.map((action) => action.descriptor.actionKey),
        additionalLegalEntity: 'same-tenant',
        adminConnectionString: Redacted.make(connections.admin.connectionString),
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        moduleAccess: 'configured-modules',
        ownerRegistration: privacyRegistration,
        runtimeConnectionString: Redacted.make(connections.runtime.connectionString),
      }),
      (fixture) => fixture.close().pipe(Effect.orDie),
    );
    const actionContext = yield* Layer.build(actionFixture.layer);
    if (actionFixture.secondaryLegalEntity === undefined) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason: 'The normal fixture creator did not create its requested second company',
      });
    }
    const crypto = yield* SecureRandom.SecureRandom;
    const nextId = () => crypto.uuidV4().pipe(Effect.mapError(unavailable));
    const processingScopeId = yield* nextId();
    const nativeRef = (moduleId: string, resourceType: string) =>
      Effect.gen(function* nativeExportOwnedReference() {
        return yield* Schema.decodeUnknownEffect(PrivacyOwnerResourceRefSchema)({
          moduleId,
          resourceId: yield* nextId(),
          resourceType,
          tenantId: actionFixture.tenantId,
        });
      });
    // This model records inventory references through governed Activity coverage, not standalone
    // Recipient/category/system tables. Declare fresh exact refs here; the normal Activity Action
    // durably records them under the bounded CI setup authority below, never by raw inserts.
    const planBase = {
      authMethod: 'api_key' as const,
      configuredRecipientRef: yield* nativeRef(PRIVACY_MODULE_ID, 'privacy.core.recipient'),
      contractEvidenceRef: `ci-only:native-person-contract:${processingScopeId}`,
      dataCategoryRef: yield* nativeRef(PRIVACY_MODULE_ID, 'privacy.core.data-category'),
      exportMode: 'NAME_ONLY' as const,
      fixturePurpose: NATIVE_FIXTURE_PURPOSE,
      kind: 'NATIVE_PERSON_PROFILE_EXPORT' as const,
      legalEntityId: actionFixture.legalEntityId,
      processingScopeId,
      systemOfRecordRef: yield* nativeRef(PARTY_MODULE_ID, 'party.registry.system-of-record'),
      tenantId: actionFixture.tenantId,
    } satisfies Partial<NativeProfileExportSeedPlan>;
    const setup: NativeProfileExportSetupFixture = {
      actionContext,
      actionFixture,
      connections,
      governancePrincipal: { ...actionFixture.manager, legalEntityId: actionFixture.legalEntityId },
      legalEntityId: actionFixture.legalEntityId,
      ownedDatabase,
      planBase,
      retentionRuleRef: yield* nextId(),
      secondaryLegalEntity: actionFixture.secondaryLegalEntity,
      subjectRefForParty: privacySubjectRefForParty,
      tenantId: actionFixture.tenantId,
    };
    return setup;
  });
const hasCreatorRuntime = (setup: NativeProfileExportSetupFixture) => {
  const { target } = setup.actionFixture.runtimeHandoff;
  const { runtime } = setup.connections;
  return (
    target.database === runtime.database &&
    target.host === runtime.host &&
    target.port === runtime.port &&
    target.user === runtime.user
  );
};
const privacyRefFor = (tenantId: string) => (resourceType: string, resourceId: string) => ({
  moduleId: PRIVACY_MODULE_ID,
  resourceId,
  resourceType,
  tenantId,
});
export interface NativeProfileExportFixtureInput {
  /** Actual current Party-audience gateway credential, used by the normal Party HTTP owner client. */
  readonly personOwnerProof: NativeOwnerProofTransport;
  readonly plan: NativeProfileExportSeedPlan;
  readonly setup: NativeProfileExportSetupFixture;
}

/** CI-only setup on a creator-owned isolated database and its existing normal Action fixture.
 * Caller creates the PERSON and Retail profile by their normal owner actions first, and supplies
 * the ORIGINAL normally registered integration principal. This helper neither enrolls receivers
 * nor grants an integration broad access. It authors no consent and inserts no synthetic Activity.
 * No setup authority escapes in the returned configuration or belongs in a compiled HTTP runtime.
 */
export const seedNativeProfileExportFixture = Effect.fn('PrivacyNativeFixture.seedNativeProfileExport')(
  function* seedNativeProfileExport(input: NativeProfileExportFixtureInput) {
    const plan = yield* Schema.decodeUnknownEffect(NativeProfileExportSeedPlanSchema)(input.plan, {
      onExcessProperty: 'error',
    }).pipe(Effect.mapError((cause) => unavailable(cause, 'The tagged native PERSON export plan is invalid')));
    const { setup } = input;
    yield* requireOwnedNativeDatabaseFixture(setup.ownedDatabase, {
      adminConnectionString: Redacted.make(setup.connections.admin.connectionString),
      purpose: plan.fixturePurpose,
      runtimeConnectionString: Redacted.make(setup.connections.runtime.connectionString),
    }).pipe(Effect.mapError(unavailable));
    yield* assertIsolatedConnections(setup.connections);
    const fixture = setup.actionFixture;
    if (
      fixture.tenantId !== plan.tenantId ||
      fixture.legalEntityId !== plan.legalEntityId ||
      fixture.manager.principalId === plan.originalPrincipalId ||
      !hasCreatorRuntime(setup)
    ) {
      return yield* unavailable(
        undefined,
        'Native export requires the normal Action fixture of this exact owned database, Tenant and company, and a distinct original integration principal',
      );
    }
    const sameOwnerRef = Schema.toEquivalence(PrivacyOwnerResourceRefSchema);
    if (
      plan.processingScopeId !== setup.planBase.processingScopeId ||
      plan.contractEvidenceRef !== setup.planBase.contractEvidenceRef ||
      plan.retentionRequest.ruleRef !== setup.retentionRuleRef ||
      !sameOwnerRef(plan.configuredRecipientRef, setup.planBase.configuredRecipientRef) ||
      !sameOwnerRef(plan.dataCategoryRef, setup.planBase.dataCategoryRef) ||
      !sameOwnerRef(plan.systemOfRecordRef, setup.planBase.systemOfRecordRef)
    ) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason:
          'Native export setup authority covers only its creator-owned exact subject/scope/recipient/category/system/rule references and explicit CI evidence',
      });
    }
    const now = yield* DateTime.now;
    const from = DateTime.formatIso(now);
    const until = DateTime.toEpochMillis(DateTime.makeUnsafe(plan.validUntil));
    if (until <= DateTime.toEpochMillis(now) || until > DateTime.toEpochMillis(DateTime.add(now, { hours: 1 }))) {
      return yield* unavailable(undefined, 'Native export fixture validity must end within the next hour');
    }
    if (
      DateTime.toEpochMillis(DateTime.makeUnsafe(plan.profileEffectiveAt)) > DateTime.toEpochMillis(now) ||
      DateTime.toEpochMillis(DateTime.makeUnsafe(plan.retentionRequest.effectiveFrom)) > DateTime.toEpochMillis(now)
    ) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason:
          'Native export requires the actual already-created Profile effective time and a current prospective retention intent',
      });
    }
    const ownerUrl = yield* Effect.try({
      catch: (cause) => unavailable(cause, 'The native Party owner HTTP endpoint is invalid'),
      try: () => new URL(input.personOwnerProof.baseUrl),
    });
    if (
      ownerUrl.protocol !== 'http:' ||
      !['localhost', '127.0.0.1'].includes(ownerUrl.hostname) ||
      input.personOwnerProof.compositionRevision !== fixture.runtimeHandoff.configuration.compositionRevision
    ) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason: 'Native export requires the actual local Party owner in this fixture composition',
      });
    }
    const partyOwner = Context.get(
      yield* Layer.build(
        PrivacySubjectPartyOwnerLive.pipe(
          Layer.provide(
            Layer.succeed(PrivacySubjectPartyCredentials, {
              acquire: () =>
                Effect.succeed({
                  authorization: input.personOwnerProof.authorization,
                  baseUrl: input.personOwnerProof.baseUrl,
                  compositionRevision: input.personOwnerProof.compositionRevision,
                }),
            }),
          ),
        ),
      ),
      PrivacySubjectPartyOwner,
    );
    const crypto = yield* SecureRandom.SecureRandom;
    const nextId = () => crypto.uuidV4().pipe(Effect.mapError(unavailable));
    const principal = setup.governancePrincipal;
    const transport = Effect.gen(function* nativeExportActionTransport() {
      return { correlationId: yield* nextId(), idempotencyKey: yield* nextId(), targetModuleKey: PRIVACY_MODULE_ID };
    });
    const ref = privacyRefFor(plan.tenantId);
    const scopeRef = {
      scopeId: plan.processingScopeId,
      scopeType: PROCESSING_SCOPE_TYPE,
    } satisfies typeof ProcessingScopeRefSchema.Type;
    let stage = 'normal owner subject admission';
    return yield* Effect.gen(function* nativeExportOwnerActions() {
      // One setup-only observation instant: retention coverage and the normal transition require
      // the exact same asOf. The compiled reader keeps its real clock and re-evaluates later.
      yield* TestClock.setTime(DateTime.toEpochMillis(now));
      // The ordinary action resolves PERSON through the supplied real Party HTTP owner service.
      // It receives no sourceAdmission and cannot reclassify an organization as a person.
      yield* fixture.grantResourceAccess(
        ref(PRIVACY_SUBJECT_TYPE, plan.privacySubjectId),
        principal.principalId,
        'writer',
      );
      const subject = yield* runAction({
        payload: {
          subject: { kind: 'DATA_SUBJECT', partyRef: plan.partyRef },
          subjectRef: ref(PRIVACY_SUBJECT_TYPE, plan.privacySubjectId),
        },
        principal,
        registration: createPrivacySubjectAction,
        transport: yield* transport,
      }).pipe(Effect.provideService(PrivacySubjectPartyOwner, partyOwner));
      stage = 'normal purpose creation';
      const purpose = yield* runAction({
        payload: {
          businessCode: `NATIVE_EXPORT_${plan.processingScopeId.replaceAll('-', '').toUpperCase()}`,
          effectiveFrom: from,
          governanceOwnerId: principal.principalId,
          meaning: 'CI-only explicit CONTRACT fixture for native PERSON name export; no live legal or consent claim',
        },
        principal,
        registration: createProcessingPurposeAction,
        transport: yield* transport,
      });
      const version = purpose.versions.at(0);
      if (version === undefined) {
        return yield* unavailable(undefined, 'The native purpose has no owner-created version');
      }
      const controllerRef = {
        moduleId: CORE_IDENTITY_MODULE_ID,
        resourceId: plan.legalEntityId,
        resourceType: LEGAL_ENTITY_TYPE,
        tenantId: plan.tenantId,
      };
      const actor = { principalId: principal.principalId, tenantId: plan.tenantId };
      stage = 'normal controller responsibility';
      const responsibility = yield* runAction({
        payload: {
          assignment: yield* Schema.encodeEffect(PrivacyResponsibilityAssignmentSchema)(
            yield* Schema.decodeUnknownEffect(PrivacyResponsibilityAssignmentSchema)({
              actor,
              assignmentRef: ref(RESPONSIBILITY_ASSIGNMENT_TYPE, yield* nextId()),
              effectiveFrom: from,
              effectiveTo: plan.validUntil,
              holder: { holder: controllerRef, holderKind: 'LEGAL_ENTITY' },
              provenance: {
                decisionEvidenceRefs: [plan.contractEvidenceRef],
                reason: 'Explicit CI-only Controller arrangement',
                recordedAt: from,
              },
              role: 'CONTROLLER',
              scopeRef,
            }),
          ),
        },
        principal,
        registration: assignPrivacyResponsibilityAction,
        transport: yield* transport,
      });
      const scope = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityScopeSchema)({
        facts: [
          { dimension: 'CATEGORY', value: plan.dataCategoryRef.resourceId },
          { dimension: 'CONTROLLER_SCOPE', value: plan.legalEntityId },
          { dimension: 'PRIVACY_SUBJECT', value: subject.subjectRef.resourceId },
          { dimension: 'PROCESSING_PURPOSE', value: purpose.purposeRef.resourceId },
          { dimension: 'PROCESSING_PURPOSE_VERSION', value: version.versionId },
          { dimension: 'RECIPIENT', value: plan.configuredRecipientRef.resourceId },
        ],
        operation: 'PROFILE_EXPORT',
        processingScopeRef: scopeRef,
      });
      const authority = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityAuthoritySchema)({
        controllerRef,
        legalEntityId: plan.legalEntityId,
        purposeRef: purpose.purposeRef,
        purposeVersionRef: ref(PURPOSE_VERSION_TYPE, version.versionId),
        tenantId: plan.tenantId,
      });
      const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
        composition: { precedence: 1, strategy: 'EXPLICIT_PRECEDENCE' },
        effectiveFrom: from,
        effectiveTo: plan.validUntil,
        factPredicates: scope.facts.map(({ dimension, value }) => ({ dimension, operator: 'EQUALS', values: [value] })),
        jurisdictionProfile: { profileKey: 'ci-only:native-person-name-export', profileVersion: '1' },
        mandatoryDimensions: scope.facts.map(({ dimension }) => dimension),
        policyKey: `ci-only:native-person-export:${plan.processingScopeId}`,
        policyVersion: '1',
        scopeKey: `${scopeRef.scopeType}:${scopeRef.scopeId}:PROFILE_EXPORT`,
        sourceEvidenceRefs: [plan.contractEvidenceRef],
      });
      stage = 'normal applicability policy and decision';
      yield* runAction({
        payload: { policy: yield* Schema.encodeEffect(PrivacyApplicabilityPolicySchema)(policy) },
        principal,
        registration: recordApplicabilityPolicyAction,
        transport: yield* transport,
      });
      const decisionRef = yield* nextId();
      const decision = yield* runAction({
        payload: {
          decisionId: decisionRef,
          proposedActivity: true,
          responsibilityAssignmentRefs: [responsibility.assignmentRef],
          scope: { operation: scope.operation, processingScopeRef: scopeRef },
        },
        principal,
        registration: recordPrivacyApplicabilityAction,
        transport: yield* transport,
      }).pipe(
        Effect.provideService(PrivacyApplicabilityBusinessFactAuthority, {
          ...privacyApplicabilityBusinessFactAuthorityUnavailable,
          // SETUP ONLY: authority is bounded to the normal-action-produced subject, purpose,
          // controller responsibility and exact declared CI category/recipient scope above.
          // resolveEligibility remains unavailable; this service can never answer ALLOWED.
          resolve: (request, operational) =>
            request.tenantId === plan.tenantId &&
            request.legalEntityId === plan.legalEntityId &&
            request.asOf === from &&
            operational?.principalId === principal.principalId &&
            request.scope.operation === 'PROFILE_EXPORT' &&
            request.scope.processingScopeRef.scopeId === scopeRef.scopeId &&
            request.scope.processingScopeRef.scopeType === scopeRef.scopeType
              ? Effect.succeed({
                  asOf: from,
                  authority,
                  evidenceRefs: [plan.contractEvidenceRef],
                  receiptRef: `ci-only:native-person-authority:${plan.processingScopeId}`,
                  scope,
                  status: 'CURRENT' as const,
                })
              : privacyApplicabilityBusinessFactAuthorityUnavailable.resolve(request, operational),
        }),
      );
      if (
        decision.outcome !== 'APPLICABLE' ||
        decision.authority === undefined ||
        decision.authorityEvidenceRefs === undefined ||
        decision.authorityReceiptRef === undefined ||
        decision.evidenceRefs.filter((value) => value === plan.contractEvidenceRef).length !== 1 ||
        !Schema.toEquivalence(PrivacyApplicabilityAuthoritySchema)(decision.authority, authority) ||
        !Schema.toEquivalence(PrivacyApplicabilityScopeSchema)(decision.evaluatedScope, scope)
      ) {
        return yield* unavailable(
          undefined,
          'The normal governance authority did not attest this exact native PERSON/category/recipient/purpose scope',
        );
      }
      stage = 'normal explicit CONTRACT assignment';
      const basisInput = yield* Schema.decodeUnknownEffect(PrivacyLegalBasisAssignmentInputSchema)({
        actor,
        assignmentRef: ref(LEGAL_BASIS_ASSIGNMENT_TYPE, yield* nextId()),
        basis: 'CONTRACT',
        basisVersion: 'CI_ONLY_NATIVE_PERSON_EXPORT_CONTRACT_V1',
        decision: 'APPROVED',
        effectiveFrom: decision.evaluatedAt,
        effectiveTo: plan.validUntil,
        provenance: {
          decisionEvidenceRefs: [plan.contractEvidenceRef],
          policyRef: policy.policyKey,
          policyVersion: policy.policyVersion,
          reason: 'Explicit CI-only CONTRACT assignment, never consent or a live legal assertion',
          recordedAt: decision.evaluatedAt,
        },
        scope: {
          controllerRef: plan.legalEntityId,
          operation: 'PROFILE_EXPORT',
          processingScopeRef: scopeRef,
          purposeRef: purpose.purposeRef,
          purposeVersionId: version.versionId,
        },
      });
      const basis = yield* runAction({
        payload: { assignment: yield* Schema.encodeEffect(PrivacyLegalBasisAssignmentInputSchema)(basisInput) },
        principal,
        registration: assignLegalBasisAction,
        transport: yield* transport,
      });
      stage = 'normal governed retention';
      const encodedRetentionRequest = yield* Schema.encodeEffect(PrivacyRetentionRuleUpsertRequestSchema)(
        plan.retentionRequest,
      );
      const retentionVersionId = yield* nextId();
      const resolution = yield* Schema.decodeUnknownEffect(RetentionRuleAuthorityResolutionSchema)({
        asOf: from,
        legalEntityId: plan.legalEntityId,
        rule: {
          ...encodedRetentionRequest,
          authorityRef: `ci-only:native-person-retention:${plan.processingScopeId}`,
          businessStartAt: plan.profileEffectiveAt,
          controllerRef: plan.legalEntityId,
          dispositionOutcome: 'DELETE',
          evidenceRefs: [plan.contractEvidenceRef],
          policyRef: policy.policyKey,
          policyVersion: 1,
          provenanceRef: `ci-only:native-person-retention-provenance:${plan.processingScopeId}`,
          ruleVersionId: retentionVersionId,
        },
        status: 'CURRENT',
        tenantId: plan.tenantId,
      });
      const persistedRule = yield* runAction({
        payload: { request: encodedRetentionRequest },
        principal,
        registration: upsertRetentionRuleAction,
        transport: yield* transport,
      }).pipe(
        Effect.provideService(RetentionRuleGovernanceAuthority, {
          ...retentionRuleGovernanceAuthorityUnavailable,
          // SETUP ONLY: exact prospective CI retention intent, never retroactive approval.
          resolveRule: (request) =>
            request.tenantId === plan.tenantId &&
            request.legalEntityId === plan.legalEntityId &&
            request.principalId === principal.principalId &&
            request.asOf === from &&
            Schema.toEquivalence(PrivacyRetentionRuleUpsertRequestSchema)(request.request, plan.retentionRequest)
              ? Effect.succeed(resolution)
              : Effect.fail(
                  new PrivacyActionRejected({
                    code: 'privacy_action_rejected',
                    reason: 'No exact native PERSON fixture retention arrangement',
                  }),
                ),
        }),
      );
      const rule = yield* Schema.decodeUnknownEffect(Schema.toType(AuthoritativePrivacyRetentionRuleVersionSchema))(
        persistedRule,
      );
      const at = DateTime.formatIso(yield* DateTime.now);
      if (
        rule.controllerRef !== plan.legalEntityId ||
        rule.contentScopeRef !== ProfileExportContentScopes.PERSON_NAME ||
        DateTime.toEpochMillis(DateTime.makeUnsafe(rule.effectiveFrom)) >
          DateTime.toEpochMillis(DateTime.makeUnsafe(at)) ||
        (Option.isSome(rule.effectiveTo) &&
          DateTime.toEpochMillis(DateTime.makeUnsafe(rule.effectiveTo.value)) <=
            DateTime.toEpochMillis(DateTime.makeUnsafe(at)))
      ) {
        return yield* unavailable(
          undefined,
          'The normal retention authority did not attest a current rule for this exact controller and PERSON_NAME scope',
        );
      }
      const dataCoverage = [
        {
          dataCategoryRef: plan.dataCategoryRef,
          ownerCapability: 'party.registry.customer-profile-export.read',
          ownerModuleId: PARTY_MODULE_ID,
          recordContentScope: ProfileExportContentScopes.PERSON_NAME,
          systemOfRecordRef: plan.systemOfRecordRef,
        },
      ];
      const activityInput = yield* Schema.decodeUnknownEffect(CreateProcessingActivityInputSchema)({
        applicabilityDecisions: [decision],
        dataCategoryRefs: [plan.dataCategoryRef],
        dataCoverage,
        legalBasisAssignmentRefs: [basis.assignmentRef],
        processingScope: {
          applicabilityScope: scope,
          purposeRef: purpose.purposeRef,
          purposeVersionId: version.versionId,
          responsibilityAssignmentRefs: [responsibility.assignmentRef],
        },
        recipientRefs: [plan.configuredRecipientRef],
        recipientTransfers: [
          {
            dataCategoryRefs: [plan.dataCategoryRef],
            downstreamSystemRefs: [],
            recipientTarget: { recipientRef: plan.configuredRecipientRef },
            role: 'RECIPIENT',
          },
        ],
        retentionCoverage: [
          {
            applicabilityDecisionRef: plan.contractEvidenceRef,
            asOf: at,
            controllerRef,
            dataCategoryRefs: [plan.dataCategoryRef],
            legalEntityId: plan.legalEntityId,
            purposeVersionId: version.versionId,
            recordContentScopes: [ProfileExportContentScopes.PERSON_NAME],
            ruleRef: ref('privacy.core.retention-rule', rule.ruleRef),
            ruleVersionId: rule.ruleVersionId,
            tenantId: plan.tenantId,
          },
        ],
        retentionRuleRefs: [ref('privacy.core.retention-rule', rule.ruleRef)],
        systemOfRecordRefs: [plan.systemOfRecordRef],
      });
      stage = 'normal proposed Activity creation';
      const proposed = yield* runAction({
        payload: yield* Schema.encodeEffect(CreateProcessingActivityInputSchema)(activityInput),
        principal,
        registration: createProcessingActivityAction,
        transport: yield* transport,
      });
      stage = 'normal governed Activity activation';
      // The private setup proof is assembled only after the owner has committed the proposal,
      // controller responsibility, applicability decision, CONTRACT basis and governed rule.
      // All public Activity inputs still go through the normal action and native repository.
      const coverage = yield* Schema.decodeUnknownEffect(ProcessingActivityAuthoritativeCoverageSchema)({
        activityRef: proposed.activityRef,
        applicabilityDecisions: [decision],
        authorityRef: `ci-only:native-person-owner-coverage:${plan.processingScopeId}`,
        controllerRefs: [controllerRef],
        dataCategoryRefs: [plan.dataCategoryRef],
        dataCoverage,
        evidenceRefs: [plan.contractEvidenceRef],
        legalEntityId: plan.legalEntityId,
        observedAt: at,
        ownerCapabilityBindings: dataCoverage.map(({ recordContentScope: _scope, ...binding }) => binding),
        processingScope: proposed.processingScope,
        processingScopeRef: scopeRef,
        recipientRefs: proposed.recipientRefs,
        recipientTransfers: proposed.recipientTransfers,
        retentionCoverage: proposed.retentionCoverage,
        revision: '1',
        systemOfRecordRefs: [plan.systemOfRecordRef],
        tenantId: plan.tenantId,
      }).pipe(
        Effect.mapError(
          () =>
            new NativeProfileExportFixturePrerequisiteError({
              reason:
                'The actual native PERSON fixture records do not supply complete owner coverage for governed Activity activation',
            }),
        ),
      );
      const activity = yield* runAction({
        payload: {
          activityRef: proposed.activityRef,
          decisionEvidenceRefs: [plan.contractEvidenceRef],
          effectiveAt: at,
          to: 'EFFECTIVE',
        },
        principal,
        registration: transitionProcessingActivityAction,
        transport: yield* transport,
      }).pipe(
        Effect.provideService(ProcessingActivityCoverageAuthority, {
          // SETUP ONLY: no general provider, no runtime Privacy eligibility decision.
          resolve: (request) =>
            request.tenantId === plan.tenantId &&
            request.legalEntityId === plan.legalEntityId &&
            request.principalId === principal.principalId &&
            request.activityRef.resourceId === proposed.activityRef.resourceId &&
            request.activityRef.moduleId === proposed.activityRef.moduleId &&
            request.activityRef.resourceType === proposed.activityRef.resourceType &&
            request.activityRef.tenantId === proposed.activityRef.tenantId
              ? Effect.succeed(coverage)
              : Effect.fail(
                  new ProcessingActivityRegistryError({
                    code: 'privacy_processing_activity_transition_rejected',
                    reason: 'No exact owner-backed native PERSON fixture activation coverage',
                  }),
                ),
        }),
      );
      if (activity.currentLifecycle !== 'EFFECTIVE') {
        return yield* unavailable(undefined, 'The normal Activity transition did not activate native name export');
      }
      stage = 'native context encoding';
      const context = yield* Schema.decodeUnknownEffect(SourceProcessingContextSchema)({
        applicabilityAuthority: {
          asOf: decision.evaluatedAt,
          authority: decision.authority,
          decisionEvaluatedAt: decision.evaluatedAt,
          decisionOutcome: decision.outcome,
          decisionRef,
          evidenceRefs: decision.authorityEvidenceRefs,
          receiptRef: decision.authorityReceiptRef,
          scope: decision.evaluatedScope,
          status: 'CURRENT',
          validUntil: plan.validUntil,
        },
        authMethod: 'api_key',
        authorityIncarnation: `ci-only:native-person:${plan.processingScopeId}`,
        authorityRevision: '1',
        contentScopeRefs: [ProfileExportContentScopes.PERSON_NAME],
        effectiveFrom: decision.evaluatedAt,
        intendedScope: {
          controllerRef: plan.legalEntityId,
          dataCategoryRefs: [plan.dataCategoryRef.resourceId],
          operation: 'PROFILE_EXPORT',
          processingScopeRef: scopeRef,
          purposeRef: purpose.purposeRef.resourceId,
          purposeVersionId: version.versionId,
          recipientRefs: [plan.configuredRecipientRef.resourceId],
          subjectRef: subject.subjectRef,
        },
        legalEntityId: plan.legalEntityId,
        principalId: plan.originalPrincipalId,
        request: {
          consumerModuleId: PARTY_MODULE_ID,
          operation: 'PROFILE_EXPORT',
          source: null,
          target: { kind: 'PARTY', resourceId: plan.partyRef.resourceId },
        },
        resourceRefs: [subject.subjectRef.resourceId, plan.partyRef.resourceId, plan.profileRef.resourceId],
        tenantId: plan.tenantId,
        validUntil: plan.validUntil,
      });
      const contexts = [context];
      const encodedContexts = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(SourceProcessingContextSchema)),
      )(contexts);
      return {
        activity,
        basis,
        contexts,
        encodedContexts,
        partyRef: plan.partyRef,
        profileRef: plan.profileRef,
        purpose,
        responsibility,
        retentionRule: rule,
        subject,
      };
    }).pipe(
      Effect.provideContext(setup.actionContext),
      withDatabaseClockOnTestClock,
      Effect.provideContext(yield* Layer.build(TestClock.layer())),
      Effect.mapError((cause) => {
        if (Schema.is(NativeProfileExportFixturePrerequisiteError)(cause)) {
          return cause;
        }
        if (stage === 'normal governed Activity activation') {
          return new NativeProfileExportFixturePrerequisiteError({
            cause: Redacted.make(cause),
            reason:
              'Normal Activity activation refused the native PERSON fixture: current Purpose, Controller, applicability, CONTRACT, owner mapping and retention prerequisites are required',
          });
        }
        return unavailable(cause, `The isolated native PERSON export fixture failed at ${stage}`);
      }),
    );
  },
  Effect.scoped,
);

/** Distinct nonpersonal business fixture. The owner HTTP proof, never a caller-supplied
 * type label, must establish the actual canonical ORGANIZATION/CUSTOMER in this company.
 * No source locator, GDPR subject, legal-basis assignment, Activity or contacts belong here.
 */
export const NativeOrganizationNameExportSeedPlanSchema = Schema.Struct({
  authMethod: Schema.Literal('api_key'),
  counterpartyRef: CurrentCanonicalOrganizationCustomerRecordFactsSchema.fields.counterpartyRef,
  exportMode: Schema.Literal('ORGANIZATION_NAME_ONLY'),
  fixturePurpose: Schema.Literal(NATIVE_FIXTURE_PURPOSE),
  kind: Schema.Literal('NATIVE_ORGANIZATION_NAME_EXPORT'),
  legalEntityId: LegalEntityId,
  originalPrincipalId: PrincipalId,
  partyRef: PrivacyPartyRefSchema,
  profileRef: CounterpartyPurchasingProfileRefSchema,
  recipientHolder: LegalEntityRefSchema,
  tenantId: TenantId,
  validUntil: PrivacyIsoTimestampSchema,
}).check(
  Schema.makeFilter((plan) =>
    [plan.partyRef, plan.counterpartyRef, plan.profileRef, plan.recipientHolder].every(
      (ref) => ref.tenantId === plan.tenantId,
    )
      ? undefined
      : 'Every native ORGANIZATION business fixture owner/recipient reference must belong to the same Tenant',
  ),
);
export type NativeOrganizationNameExportSeedPlan = typeof NativeOrganizationNameExportSeedPlanSchema.Encoded;

export interface NativeOrganizationNameExportFixtureInput {
  /** Fresh normal Party-audience credential for the real canonical organization/customer facts Read. */
  readonly organizationOwnerProof: NativeOwnerProofTransport;
  readonly plan: NativeOrganizationNameExportSeedPlan;
  readonly setup: NativeProfileExportSetupFixture;
}

/** Source-free ORGANIZATION business governance, not GDPR processing eligibility.
 * Reuses the existing creator and four of its nine exact normal Privacy Action capabilities.
 * The actual rich owner HTTP snapshot uses the SAME normal canonical business-proof/Record
 * digest semantics as native Read. No minimal mapper, owner-label fiction or ALLOWED seam.
 */
export const seedNativeOrganizationNameExportFixture = Effect.fn(
  'PrivacyNativeFixture.seedNativeOrganizationNameExport',
)(function* seedNativeOrganizationNameExport(input: NativeOrganizationNameExportFixtureInput) {
  const plan = yield* Schema.decodeUnknownEffect(NativeOrganizationNameExportSeedPlanSchema)(input.plan, {
    onExcessProperty: 'error',
  }).pipe(
    Effect.mapError((cause) => unavailable(cause, 'The separate tagged native ORGANIZATION name plan is invalid')),
  );
  const { setup } = input;
  yield* requireOwnedNativeDatabaseFixture(setup.ownedDatabase, {
    adminConnectionString: Redacted.make(setup.connections.admin.connectionString),
    purpose: plan.fixturePurpose,
    runtimeConnectionString: Redacted.make(setup.connections.runtime.connectionString),
  }).pipe(Effect.mapError(unavailable));
  yield* assertIsolatedConnections(setup.connections);
  const fixture = setup.actionFixture;
  if (
    plan.tenantId !== setup.tenantId ||
    plan.legalEntityId !== setup.legalEntityId ||
    plan.originalPrincipalId === setup.governancePrincipal.principalId ||
    plan.recipientHolder.resourceId !== setup.secondaryLegalEntity.legalEntityId ||
    !hasCreatorRuntime(setup)
  ) {
    return yield* new NativeProfileExportFixturePrerequisiteError({
      reason:
        'Native ORGANIZATION governance requires this exact owned creator/company, a distinct normally registered original integration, and its actual second-company legal recipient holder',
    });
  }
  const transport = input.organizationOwnerProof;
  const ownerUrl = yield* Effect.try({
    catch: (cause) => unavailable(cause, 'The organization owner HTTP endpoint is invalid'),
    try: () => new URL(transport.baseUrl),
  });
  if (
    ownerUrl.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(ownerUrl.hostname) ||
    transport.compositionRevision !== fixture.runtimeHandoff.configuration.compositionRevision
  ) {
    return yield* new NativeProfileExportFixturePrerequisiteError({
      reason: 'Native ORGANIZATION governance requires the actual local Party owner in this composition',
    });
  }
  // Real normal protected owner Read: no caller-supplied publication is treated as owner proof.
  const ownerResponse = yield* executeOrganizationRecordFactsWithAuthorization(
    { counterpartyRef: plan.counterpartyRef, target: 'COUNTERPARTY_CUSTOMER' },
    Redacted.value(transport.authorization),
    transport.requestCorrelation,
    { baseUrl: transport.baseUrl, compositionRevision: transport.compositionRevision },
  ).pipe(
    Effect.mapError((cause) =>
      unavailable(cause, 'The current canonical organization/customer owner proof could not be read'),
    ),
  );
  const owner = yield* Schema.decodeUnknownEffect(Schema.toType(CurrentCanonicalOrganizationCustomerRecordFactsSchema))(
    ownerResponse,
  ).pipe(
    Effect.mapError((cause) =>
      unavailable(
        cause,
        'The actual Party owner did not attest a canonical native ORGANIZATION with an active CUSTOMER role',
      ),
    ),
  );
  const ownerPartyRef = yield* Schema.decodeUnknownEffect(PrivacyPartyRefSchema)(owner.partyRef);
  const sameParty = Schema.toEquivalence(PrivacyPartyRefSchema);
  const sameCounterparty = Schema.toEquivalence(
    CurrentCanonicalOrganizationCustomerRecordFactsSchema.fields.counterpartyRef,
  );
  if (
    !sameParty(ownerPartyRef, plan.partyRef) ||
    !sameCounterparty(owner.counterpartyRef, plan.counterpartyRef) ||
    owner.legalEntityRef.resourceId !== plan.legalEntityId ||
    owner.legalEntityRef.tenantId !== plan.tenantId
  ) {
    return yield* new NativeProfileExportFixturePrerequisiteError({
      reason:
        'The current canonical organization/customer proof does not match the actual Party, Counterparty and selected company',
    });
  }
  // The publication is the actual rich canonical owner snapshot, not an inverted/minimal map.
  const nativeFacts = yield* Schema.encodeEffect(CurrentCanonicalOrganizationCustomerRecordFactsSchema)(owner).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(NativeOrganizationCustomerFactsSchema, { onExcessProperty: 'error' })),
    Effect.mapError((cause) =>
      unavailable(
        cause,
        'The actual canonical owner snapshot does not match the published native organization facts contract',
      ),
    ),
  );
  const nativeRequest = yield* Schema.decodeUnknownEffect(SourceProcessingEligibilityRequestSchema)({
    consumerModuleId: PARTY_MODULE_ID,
    nativeOrganizationFacts: nativeFacts,
    operation: 'PROFILE_EXPORT',
    source: null,
    target: { kind: 'PARTY', resourceId: plan.partyRef.resourceId },
  });
  // Declared input identity only, never a grant or replacement for the unchanged normal
  // Record receipt. Hash the exact encoded shared rich owner snapshot with the Core utility.
  // The sealed native delegation independently binds its entire request body.
  const encodedFacts = yield* Schema.encodeEffect(NativeOrganizationCustomerFactsSchema)(nativeFacts);
  const inputDigest = computeCanonicalValueHash(encodedFacts);
  const intent = yield* Schema.decodeUnknownEffect(NativeOrganizationProfileExportIntentSchema)({
    consumerModuleId: PARTY_MODULE_ID,
    counterpartyRef: plan.counterpartyRef,
    fields: ['ORGANIZATION_NAME'],
    inputDigest,
    kind: 'COUNTERPARTY_CUSTOMER',
    operation: 'PROFILE_EXPORT',
    partyRef: plan.partyRef,
    projectionVersion: NativeOrganizationProfileExportProjectionVersion,
    recipientRef: plan.recipientHolder.resourceId,
  });
  const now = yield* DateTime.now;
  const from = DateTime.formatIso(now);
  const until = DateTime.toEpochMillis(DateTime.makeUnsafe(plan.validUntil));
  if (until <= DateTime.toEpochMillis(now) || until > DateTime.toEpochMillis(DateTime.add(now, { hours: 1 }))) {
    return yield* new NativeProfileExportFixturePrerequisiteError({
      reason: 'Native ORGANIZATION fixture validity must end within the next hour',
    });
  }
  const crypto = yield* SecureRandom.SecureRandom;
  const nextId = () => crypto.uuidV4().pipe(Effect.mapError(unavailable));
  const principal = setup.governancePrincipal;
  const scopeId = yield* nextId();
  const scopeRef = { scopeId, scopeType: PROCESSING_SCOPE_TYPE } satisfies typeof ProcessingScopeRefSchema.Type;
  const ref = privacyRefFor(plan.tenantId);
  const actionTransport = Effect.gen(function* organizationSetupActionTransport() {
    return { correlationId: yield* nextId(), idempotencyKey: yield* nextId(), targetModuleKey: PRIVACY_MODULE_ID };
  });
  let stage = 'normal nonpersonal purpose creation';
  return yield* Effect.gen(function* nativeOrganizationGovernanceActions() {
    yield* TestClock.setTime(DateTime.toEpochMillis(now));
    const purpose = yield* runAction({
      payload: {
        businessCode: `NATIVE_ORG_NAME_${scopeId.replaceAll('-', '').toUpperCase()}`,
        effectiveFrom: from,
        governanceOwnerId: principal.principalId,
        meaning:
          'CI-only finite canonical ORGANIZATION name export classification; no personal processing, consent or legal-basis claim',
      },
      principal,
      registration: createProcessingPurposeAction,
      transport: yield* actionTransport,
    });
    const version = purpose.versions.at(0);
    if (version === undefined) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason: 'The normal ORGANIZATION purpose has no owner-created current version',
      });
    }
    const controllerRef = yield* Schema.decodeUnknownEffect(LegalEntityRefSchema)({
      moduleId: CORE_IDENTITY_MODULE_ID,
      resourceId: plan.legalEntityId,
      resourceType: LEGAL_ENTITY_TYPE,
      tenantId: plan.tenantId,
    });
    const authority = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityAuthoritySchema)({
      controllerRef,
      legalEntityId: plan.legalEntityId,
      purposeRef: purpose.purposeRef,
      purposeVersionRef: ref(PURPOSE_VERSION_TYPE, version.versionId),
      tenantId: plan.tenantId,
    });
    const decisionRef = yield* nextId();
    const context = yield* Schema.decodeUnknownEffect(OrganizationBusinessApplicabilityContextSchema)({
      authMethod: 'api_key',
      authority,
      authorityIncarnation: `ci-only:native-organization-name:${scopeId}`,
      authorityRevision: '1',
      decisionRef,
      effectiveFrom: from,
      legalEntityId: plan.legalEntityId,
      principalId: plan.originalPrincipalId,
      processingScopeRef: scopeRef,
      request: intent,
      tenantId: plan.tenantId,
      validUntil: plan.validUntil,
    });
    // Existing normal canonical business-proof/Record receipt semantics, using the actual
    // rich owner snapshot directly. Never invent a second live-proof kind or a reduced DTO.
    const proof = {
      kind: 'COUNTERPARTY_CUSTOMER',
      organization: nativeFacts,
    } satisfies Parameters<typeof organizationBusinessFacts>[1];
    const business = yield* organizationBusinessFacts(context, proof, from);
    stage = 'normal current controller and legal recipient assignments';
    const assignments: (typeof PrivacyResponsibilityAssignmentSchema.Type)[] = [];
    for (const [role, holder] of [
      ['CONTROLLER', controllerRef],
      ['RECIPIENT', plan.recipientHolder],
    ] as const) {
      const assignment = yield* Schema.decodeUnknownEffect(PrivacyResponsibilityAssignmentSchema)({
        actor: { principalId: principal.principalId, tenantId: plan.tenantId },
        assignmentRef: ref(RESPONSIBILITY_ASSIGNMENT_TYPE, yield* nextId()),
        effectiveFrom: from,
        effectiveTo: plan.validUntil,
        holder: { holder, holderKind: 'LEGAL_ENTITY' },
        provenance: {
          decisionEvidenceRefs: business.evidenceRefs,
          reason: `Explicit CI-only native ORGANIZATION name export ${role} arrangement`,
          recordedAt: from,
        },
        role,
        scopeRef,
      });
      assignments.push(
        yield* runAction({
          payload: { assignment: yield* Schema.encodeEffect(PrivacyResponsibilityAssignmentSchema)(assignment) },
          principal,
          registration: assignPrivacyResponsibilityAction,
          transport: yield* actionTransport,
        }),
      );
    }
    const controllerAssignment = assignments.find(({ role }) => role === 'CONTROLLER');
    const recipientAssignment = assignments.find(({ role }) => role === 'RECIPIENT');
    if (controllerAssignment === undefined || recipientAssignment === undefined) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason: 'Normal governance did not create both current Controller and legal Recipient assignments',
      });
    }
    const marker = yield* Schema.decodeUnknownEffect(NativeOrganizationProfileExportMarkerSchema)({
      allowedFields: ['ORGANIZATION_NAME'],
      classification: 'CANONICAL_ORGANIZATION',
      consumerModuleId: PARTY_MODULE_ID,
      holdBehavior: 'NO_ACTIVE_SCOPE_HOLD',
      kind: 'ORGANIZATION_BUSINESS_ONLY',
      operation: 'PROFILE_EXPORT',
      projectionVersion: NativeOrganizationProfileExportProjectionVersion,
    });
    stage = 'normal finite nonpersonal organization policy';
    const policy = yield* Schema.decodeUnknownEffect(PrivacyApplicabilityPolicySchema)({
      composition: { precedence: 1, strategy: 'EXPLICIT_PRECEDENCE' },
      effectiveFrom: from,
      effectiveTo: plan.validUntil,
      factPredicates: business.scope.facts.map(({ dimension, value }) => ({
        dimension,
        operator: 'EQUALS',
        values: [value],
      })),
      jurisdictionProfile: { profileKey: 'ci-only:native-organization-name', profileVersion: '1' },
      mandatoryDimensions: business.scope.facts.map(({ dimension }) => dimension),
      nonPersonalApplicability: marker,
      policyKey: `ci-only:native-organization-name-policy:${scopeId}`,
      policyVersion: '1',
      scopeKey: `${scopeRef.scopeType}:${scopeRef.scopeId}:PROFILE_EXPORT`,
      sourceEvidenceRefs: business.evidenceRefs,
    });
    yield* runAction({
      payload: { policy: yield* Schema.encodeEffect(PrivacyApplicabilityPolicySchema)(policy) },
      principal,
      registration: recordApplicabilityPolicyAction,
      transport: yield* actionTransport,
    });
    stage = 'normal native nonpersonal organization applicability Record';
    const responsibilityAssignmentRefs = assignments.map(({ assignmentRef }) => assignmentRef);
    const decision = yield* runAction({
      payload: {
        decisionId: decisionRef,
        proposedActivity: false,
        responsibilityAssignmentRefs,
        scope: { operation: 'PROFILE_EXPORT', processingScopeRef: scopeRef },
      },
      principal,
      registration: recordPrivacyApplicabilityAction,
      transport: yield* actionTransport,
    }).pipe(
      Effect.provideService(PrivacyApplicabilityBusinessFactAuthority, {
        ...privacyApplicabilityBusinessFactAuthorityUnavailable,
        // SETUP ONLY: normal Record consumes the complete actual canonical HTTP owner snapshot
        // with unchanged business-proof semantics. No resolveEligibility/provider reaches compiled Read.
        resolve: (request, operational) =>
          request.tenantId === plan.tenantId &&
          request.legalEntityId === plan.legalEntityId &&
          request.asOf === from &&
          operational?.principalId === principal.principalId &&
          request.scope.operation === 'PROFILE_EXPORT' &&
          request.scope.processingScopeRef.scopeId === scopeRef.scopeId &&
          request.scope.processingScopeRef.scopeType === scopeRef.scopeType
            ? organizationBusinessFacts(context, proof, request.asOf).pipe(
                Effect.mapError(
                  () =>
                    new PrivacyApplicabilityBusinessFactAuthorityError({
                      code: 'AUTHORITY_UNAVAILABLE',
                      reason:
                        'The actual native organization owner snapshot no longer matches the normal Record semantic scope',
                    }),
                ),
              )
            : privacyApplicabilityBusinessFactAuthorityUnavailable.resolve(request, operational),
      }),
    );
    const expected = resolvePrivacyApplicability({
      authority: business.authority,
      authorityEvidenceRefs: business.evidenceRefs,
      authorityReceiptRef: business.receiptRef,
      evaluatedAt: from,
      policies: [policy],
      proposedActivity: false,
      responsibilityAssignmentRefs,
      scope: business.scope,
    });
    if (
      decision.outcome !== 'APPLICABLE' ||
      decision.nonPersonalApplicability?.kind !== 'ORGANIZATION_BUSINESS_ONLY' ||
      !Schema.toEquivalence(PrivacyApplicabilityDecisionSchema)(decision, expected)
    ) {
      return yield* new NativeProfileExportFixturePrerequisiteError({
        reason:
          'Normal Record did not persist the exact current finite native ORGANIZATION-only business classification',
      });
    }
    const contexts = [context];
    const encodedContexts = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Array(OrganizationBusinessApplicabilityContextSchema)),
    )(contexts);
    return {
      contexts,
      controllerAssignment,
      counterpartyRef: plan.counterpartyRef,
      decision,
      encodedContexts,
      ownerFacts: nativeFacts,
      partyRef: plan.partyRef,
      policy,
      profileRef: plan.profileRef,
      purpose,
      recipientAssignment,
      request: nativeRequest,
    };
  }).pipe(
    Effect.provideContext(setup.actionContext),
    withDatabaseClockOnTestClock,
    Effect.provideContext(yield* Layer.build(TestClock.layer())),
    Effect.mapError((cause) =>
      Schema.is(NativeProfileExportFixturePrerequisiteError)(cause)
        ? cause
        : unavailable(cause, `The isolated native ORGANIZATION business fixture failed at ${stage}`),
    ),
  );
}, Effect.scoped);
