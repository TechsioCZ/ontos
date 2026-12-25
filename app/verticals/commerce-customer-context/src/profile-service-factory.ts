import type {
  CreateCounterpartyPurchasingProfilePayload,
  CreateCounterpartyPurchasingProfileResult,
} from '../shared/actions/create-counterparty-purchasing-profile.ts';
import type { CurrentOrganizationCustomerRecordFactsSchema } from '@app/party-registry/apis/organization-record-facts';
import {
  fingerprintOrganizationProfileSourceCreate,
  OrganizationProfileSourceCurrentSchema,
  ORGANIZATION_PROFILE_SOURCE_CREATE_FIELDS,
  ORGANIZATION_PROFILE_SOURCE_CREATE_VERSION,
  ORGANIZATION_PROFILE_SOURCE_CREATE_TEMPLATE_VERSION,
  ORGANIZATION_PROFILE_SOURCE_CURRENT_FIELDS,
  ORGANIZATION_PROFILE_SOURCE_CURRENT_VERSION,
} from '../shared/domain/organization-profile-source.ts';
import { CommerceOrganizationBusinessEligibility } from './integrations/organization-business-eligibility.ts';
import type {
  CustomerProfilePartySourceReference,
  CustomerProfileSourceAssertion,
} from '../shared/domain/customer-profile-source.ts';
import { readVerifiedGatewayActor, requireModuleOperation, OperationContextUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import { EnsureRetailCustomerProfileRejected } from '../shared/actions/ensure-retail-customer-profile.ts';
import { CreateCounterpartyPurchasingProfileRejected } from '../shared/actions/create-counterparty-purchasing-profile.ts';
import { accessPortalWritesForTransaction } from '@app/core-runtime/access/portal';
import type { AccessPortalTransaction, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import {
  acquireSourceSyncProcessingPermit,
  sourceSyncProcessingSelected,
} from './integrations/source-sync-processing.ts';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { CommerceSourceProcessingEligibility } from './integrations/source-processing-eligibility.ts';
import type {
  CommerceSourceProcessingRejected,
  CommerceSourceProcessingRequest,
} from './integrations/source-processing-eligibility.ts';
import { CommerceSourceProfileOwnerProof } from './integrations/source-profile-owner-proof.ts';

import { ProfileReactivationEligibilityEvaluatorFactory } from './integrations/profile-reactivation-eligibility.ts';
import {
  ProfilePersistenceDependencyFailure,
  profilePersistenceServicesForTransaction,
  profileReconciliationOwnerVerifierForTransaction,
} from './persistence/profile-persistence.ts';
import { addressBookReconciliationOwnerVerifierForTransaction } from './persistence/address-persistence.ts';
import { paymentTermsReconciliationOwnerEvidenceVerifierForTransaction } from './persistence/payment-term-persistence.ts';
import type {
  ProfilePersistenceServices,
  ProfilePersistenceDependencies,
  ProfilePersistenceScope,
  ProfileScopedRoutineInvoker,
} from './persistence/profile-persistence.ts';
import { ProfileCounterpartyRoleEligibilityResolverFactory } from './profile-counterparty-role-eligibility.ts';
import type { ProfileReconciliationOwnerVerifierService } from './profile-reconciliation-owner-verifier.ts';
import { PartyRegistryGuestResolverFactory } from './integrations/party-registry-guest-resolver.ts';
import { PartyRegistryRetailPartyResolverFactory } from './integrations/party-registry-retail-party-resolver.ts';

const sourceDependencyFailure = (cause: unknown) =>
  Object.defineProperty(
    new ProfilePersistenceDependencyFailure({ reason: 'Current source owner authority is unavailable' }),
    'cause',
    { configurable: true, value: cause },
  );

const organizationSourceEligibility = (org: typeof CurrentOrganizationCustomerRecordFactsSchema.Type) => ({
  counterpartyResourceRevision: org.counterpartyRevision,
  managedLegalEntityId: org.legalEntityRef.resourceId,
  organizationProof: org,
  outcome: 'ELIGIBLE' as const,
  partyResourceId: org.partyRef.resourceId,
  partyResourceRevision: String(org.partyRevision),
  roleResourceId: org.currentCustomerRoleRef.resourceId,
  roleResourceRevision: org.currentCustomerRoleRevision,
});

/** The calling module of this module's own enrollment continuation (`retail-owner-gateway-credential.ts`). */
const preserveOrganizationFallbackFailure =
  (organization: CommerceSourceProcessingRejected) => (person: ProfilePersistenceDependencyFailure) =>
    sourceDependencyFailure({ organization, person });
const COMMERCE_MODULE_KEY = 'commerce.customer-context';
const PROFILE_SOURCE_WRITE_OPERATION = 'customer-profile-source.write';
const ENROLLMENT_CONTINUATION_APP_ID = 'commerce-customer-context';

/** The declared owner calls of one entrypoint that ensures source Profiles. */
export interface SourceProfileEnsureRequirements {
  readonly person: string;
  readonly privacy: string;
}
const ensureRequirements: SourceProfileEnsureRequirements = {
  person: 'commerce.customer-context.requirement.ensure-retail-profile-source-person',
  privacy: 'commerce.customer-context.requirement.ensure-retail-profile-source-privacy',
};

/** The declared owner calls of one entrypoint that creates source Counterparty Profiles. */
export interface SourceCounterpartyRequirements {
  readonly currentOrganization: string;
  readonly organization: string;
  readonly person: string;
  readonly privacy: string;
  readonly role: string;
}
const createCounterpartyRequirements: SourceCounterpartyRequirements = {
  currentOrganization: 'commerce.customer-context.requirement.customer-profile-source-organization',
  organization: 'commerce.customer-context.requirement.create-counterparty-profile-source-organization',
  person: 'commerce.customer-context.requirement.create-counterparty-profile-source-person',
  privacy: 'commerce.customer-context.requirement.create-counterparty-profile-source-privacy',
  role: 'commerce.customer-context.requirement.create-counterparty-profile-source-role',
};

/** The exact Privacy request of one source Profile effect on its Party or on the Profile it already has. */
export const sourceProfileEffectPrivacyRequest = (
  source: CustomerProfileSourceAssertion,
  target: CommerceSourceProcessingRequest['target'],
  operation: 'PROFILE_CREATE' | typeof PROFILE_SOURCE_WRITE_OPERATION,
): CommerceSourceProcessingRequest => ({
  operation,
  source: {
    issuer: source.issuer,
    namespace: source.namespace,
    occurrenceId: source.occurrenceId,
    recordId: source.recordId,
    recordType: source.recordType,
    routeRef: source.route.id,
  },
  target,
});

/**
 * The source-Profile owner dependencies: current source Privacy and the source Party admission, both read in the
 * owner transaction through their declared evidence calls. The prepared Ensure factory builds them too, so a source
 * Profile never depends on the actor-bound Retail Party read.
 */
const sourceProfileDependencies = (
  scope: OperationalScope,
  sourcePrivacy: Option.Option<typeof CommerceSourceProcessingEligibility.Service>,
  sourceProof: Option.Option<typeof CommerceSourceProfileOwnerProof.Service>,
  retailRequirements: SourceProfileEnsureRequirements = ensureRequirements,
  counterpartyPrivacy: string = createCounterpartyRequirements.privacy,
): Pick<ProfilePersistenceDependencies, 'checkSourceProfile' | 'resolveSourceRetailParty'> => ({
  checkSourceProfile: (
    source: CustomerProfileSourceAssertion,
    target: Readonly<{
      kind: 'PARTY' | 'RETAIL_CUSTOMER_PROFILE' | 'COUNTERPARTY_PURCHASING_PROFILE';
      resourceId: string;
    }>,
    profileKind: 'RETAIL' | 'COUNTERPARTY',
    partySourceReference?: CustomerProfilePartySourceReference,
  ) => {
    if (Option.isNone(sourcePrivacy)) {
      return Effect.fail(
        new ProfilePersistenceDependencyFailure({ reason: 'Current source processing authority is unavailable' }),
      );
    }
    const requirement = profileKind === 'RETAIL' ? retailRequirements.privacy : counterpartyPrivacy;
    const profileCreate = profileKind === 'RETAIL' && target.kind === 'PARTY';
    const baseRequest = sourceProfileEffectPrivacyRequest(
      source,
      target,
      profileCreate ? 'PROFILE_CREATE' : PROFILE_SOURCE_WRITE_OPERATION,
    );
    let request = baseRequest;
    if (profileCreate) {
      if (partySourceReference === undefined) {
        return Effect.fail(
          new ProfilePersistenceDependencyFailure({ reason: 'Original Party source admission is unavailable' }),
        );
      }
      request = { ...baseRequest, partySourceReference };
    }
    return requireModuleOperation(requirement).pipe(
      Effect.flatMap(() => sourcePrivacy.value.check(scope, request, requirement)),
      Effect.mapError(sourceDependencyFailure),
      Effect.asVoid,
    );
  },
  resolveSourceRetailParty: (
    input: { readonly partyResourceId: string; readonly tenantId: string },
    source: CustomerProfileSourceAssertion,
    partySourceReference: CustomerProfilePartySourceReference,
  ) => {
    if (Option.isNone(sourceProof)) {
      return Effect.fail(
        new ProfilePersistenceDependencyFailure({ reason: 'Current source Party admission is unavailable' }),
      );
    }
    return requireModuleOperation(retailRequirements.person).pipe(
      Effect.mapError(sourceDependencyFailure),
      Effect.flatMap(() =>
        sourceProof.value.retail(
          scope,
          {
            moduleId: 'party.registry',
            resourceId: input.partyResourceId,
            resourceType: 'party.registry.party',
            tenantId: input.tenantId,
          },
          source,
          partySourceReference,
          retailRequirements.person,
        ),
      ),
    );
  },
});

/** The owners a source Counterparty Profile is proved by. */
export interface SourceCounterpartyOwners {
  readonly organizationBusiness: Option.Option<typeof CommerceOrganizationBusinessEligibility.Service>;
  readonly sourcePrivacy: Option.Option<typeof CommerceSourceProcessingEligibility.Service>;
  readonly sourceProof: Option.Option<typeof CommerceSourceProfileOwnerProof.Service>;
}

/** A witness must be the genuine one of this admitted source effect; source-sync needs none. */
export const genuineSourceSyncWitness = (
  scope: OperationalScope,
  { source, sourceOrganizationWitness: witness }: CreateCounterpartyPurchasingProfilePayload,
): boolean =>
  witness === undefined ||
  (witness.semanticProjectionVersion === ORGANIZATION_PROFILE_SOURCE_CREATE_TEMPLATE_VERSION &&
    witness.effectId === source?.effectId &&
    witness.originalAdmissionInvocationId === readVerifiedGatewayWorkload(scope)?.admissionInvocationId);

/** Privacy's request about creating a source Counterparty Profile for the Party behind it. */
export const sourceCounterpartyPrivacyRequest = (source: CustomerProfileSourceAssertion, partyResourceId: string) =>
  sourceProfileEffectPrivacyRequest(
    source,
    { kind: 'PARTY', resourceId: partyResourceId },
    PROFILE_SOURCE_WRITE_OPERATION,
  );

/** The proofs of a source Counterparty Profile: its Party-owned customer role and, for an organization, its Profile. */
export const sourceCounterpartyDependencies = (
  scope: OperationalScope,
  { organizationBusiness, sourcePrivacy, sourceProof }: SourceCounterpartyOwners,
  requirements: SourceCounterpartyRequirements = createCounterpartyRequirements,
): Required<
  Pick<ProfilePersistenceDependencies, 'checkOrganizationSourceProfile' | 'resolveSourceCounterpartyRole'>
> => ({
  checkOrganizationSourceProfile: Effect.fn('ProfileSource.checkOrganizationProfile')(
    function* checkKnownOrganizationProfile(
      payload: CreateCounterpartyPurchasingProfilePayload,
      result: CreateCounterpartyPurchasingProfileResult,
      proof: typeof CurrentOrganizationCustomerRecordFactsSchema.Type,
    ) {
      if (
        Option.isNone(organizationBusiness) ||
        payload.source === undefined ||
        payload.partySourceReference === undefined
      ) {
        return yield* new ProfilePersistenceDependencyFailure({
          reason: 'Current Organization Profile authority is unavailable',
        });
      }
      const current = yield* Schema.decodeUnknownEffect(OrganizationProfileSourceCurrentSchema)({
        partyRef: proof.partyRef,
        partySourceReference: payload.partySourceReference,
        profile: {
          profileRef: { ...result.profileRef, kind: 'COUNTERPARTY' },
          revision: result.revision,
          state: result.state,
          subject: { counterpartyRef: payload.subject.counterpartyRef, kind: 'COUNTERPARTY' },
        },
        source: payload.source,
      }).pipe(Effect.mapError(sourceDependencyFailure));
      yield* organizationBusiness.value
        .check(
          scope,
          {
            consumerModuleId: COMMERCE_MODULE_KEY,
            expectedProfileRevision: result.revision,
            fields: ORGANIZATION_PROFILE_SOURCE_CURRENT_FIELDS,
            inputDigest: computeCanonicalValueHash(
              yield* Schema.encodeEffect(OrganizationProfileSourceCurrentSchema)(current).pipe(
                Effect.mapError(sourceDependencyFailure),
              ),
            ),
            kind: 'COUNTERPARTY_PROFILE',
            operation: PROFILE_SOURCE_WRITE_OPERATION,
            profileRef: result.profileRef,
            profileSource: payload.source,
            projectionVersion: ORGANIZATION_PROFILE_SOURCE_CURRENT_VERSION,
            sourceReference: payload.partySourceReference,
          },
          requirements.currentOrganization,
        )
        .pipe(Effect.mapError(sourceDependencyFailure));
      return yield* Effect.void;
    },
  ),
  resolveSourceCounterpartyRole: Effect.fn('ProfileSource.resolveCounterparty')(function* resolveSourceCounterparty(
    input: { readonly counterpartyResourceId: string; readonly tenantId: string },
    source: CustomerProfileSourceAssertion,
    partySourceReference: CustomerProfilePartySourceReference,
    payload: CreateCounterpartyPurchasingProfilePayload,
  ) {
    if (yield* sourceSyncProcessingSelected.pipe(Effect.mapError(sourceDependencyFailure))) {
      if (Option.isNone(sourcePrivacy) || Option.isNone(sourceProof)) {
        return yield* sourceDependencyFailure('Missing native source-sync processing dependencies');
      }
      if (!genuineSourceSyncWitness(scope, payload)) {
        return yield* sourceDependencyFailure('Source-sync processing requires the genuine admitted source witness');
      }
      const roleKey = requirements.role;
      yield* requireModuleOperation(roleKey).pipe(Effect.mapError(sourceDependencyFailure));
      const role = yield* sourceProof.value.counterparty(
        scope,
        input.counterpartyResourceId,
        source,
        partySourceReference,
        roleKey,
      );
      if (role.outcome !== 'ELIGIBLE' || role.partyResourceId === undefined) {
        return role;
      }
      const requirement = requirements.privacy;
      yield* requireModuleOperation(requirement).pipe(Effect.mapError(sourceDependencyFailure));
      const { value: privacy } = sourcePrivacy;
      const request = sourceCounterpartyPrivacyRequest(source, role.partyResourceId);
      const sourceSyncPermit = yield* acquireSourceSyncProcessingPermit(
        scope,
        request,
        Effect.suspend(() => privacy.check(scope, request, requirement)),
      ).pipe(Effect.mapError(sourceDependencyFailure));
      return role.outcome === 'ELIGIBLE' ? { ...role, sourceSyncPermit } : role;
    }
    if (payload.sourceOrganizationWitness !== undefined) {
      if (
        Option.isNone(organizationBusiness) ||
        payload.sourceOrganizationWitness.semanticProjectionVersion !==
          ORGANIZATION_PROFILE_SOURCE_CREATE_TEMPLATE_VERSION
      ) {
        return yield* new ProfilePersistenceDependencyFailure({
          reason: 'Current source Organization materialization authority is unavailable',
        });
      }
      const witness = payload.sourceOrganizationWitness;
      const authority = yield* organizationBusiness.value
        .check(
          scope,
          {
            consumerModuleId: COMMERCE_MODULE_KEY,
            fields: ORGANIZATION_PROFILE_SOURCE_CREATE_FIELDS,
            inputDigest: witness.semanticInputDigest,
            kind: 'SOURCE_ASSERTED',
            operation: 'COUNTERPARTY_PROFILE_CREATE',
            processingWitness: {
              effectId: witness.effectId,
              materializationWitness: {
                inputDigest: yield* fingerprintOrganizationProfileSourceCreate(payload).pipe(
                  Effect.mapError(sourceDependencyFailure),
                ),
                projectionVersion: ORGANIZATION_PROFILE_SOURCE_CREATE_VERSION,
              },
              originalAdmissionInvocationId: witness.originalAdmissionInvocationId,
              purpose: 'PROCESSING',
            },
            profileSource: source,
            projectionVersion: ORGANIZATION_PROFILE_SOURCE_CREATE_TEMPLATE_VERSION,
            resolvedTarget: { counterpartyRef: payload.subject.counterpartyRef, kind: 'COUNTERPARTY_CUSTOMER' },
            sourceReference: partySourceReference,
          },
          requirements.organization,
        )
        .pipe(Effect.mapError(sourceDependencyFailure));
      if (
        authority.liveProof.kind !== 'SOURCE_ASSERTED' ||
        authority.liveProof.resolvedOwner.kind !== 'COUNTERPARTY_CUSTOMER'
      ) {
        return yield* new ProfilePersistenceDependencyFailure({
          reason: 'The exact materialized Organization CUSTOMER authority is required',
        });
      }
      return organizationSourceEligibility(authority.liveProof.resolvedOwner.organization);
    }
    const person = Effect.gen(function* currentPersonCounterparty() {
      if (Option.isNone(sourceProof)) {
        return yield* new ProfilePersistenceDependencyFailure({
          reason: 'Current source Counterparty admission is unavailable',
        });
      }
      const roleKey = requirements.role;
      yield* requireModuleOperation(roleKey).pipe(Effect.mapError(sourceDependencyFailure));
      const role = yield* sourceProof.value.counterparty(
        scope,
        input.counterpartyResourceId,
        source,
        partySourceReference,
        roleKey,
      );
      if (role.outcome !== 'ELIGIBLE' || role.partyResourceId === undefined) {
        return role;
      }
      const personKey = requirements.person;
      yield* requireModuleOperation(personKey).pipe(Effect.mapError(sourceDependencyFailure));
      const admission = yield* sourceProof.value.retail(
        scope,
        {
          moduleId: 'party.registry',
          resourceId: role.partyResourceId,
          resourceType: 'party.registry.party',
          tenantId: scope.tenantId,
        },
        source,
        partySourceReference,
        personKey,
      );
      if (admission.outcome !== 'CURRENT_PARTY_RESOLVED' || admission.partyResourceId !== role.partyResourceId) {
        return yield* new ProfilePersistenceDependencyFailure({
          reason: 'Current source PERSON classification is required for personal Counterparty admission',
        });
      }
      return role;
    });
    if (Option.isNone(organizationBusiness)) {
      return yield* person;
    }
    return yield* organizationBusiness.value
      .check(
        scope,
        {
          consumerModuleId: COMMERCE_MODULE_KEY,
          counterpartyRef: payload.subject.counterpartyRef,
          fields: ORGANIZATION_PROFILE_SOURCE_CREATE_FIELDS,
          inputDigest: yield* fingerprintOrganizationProfileSourceCreate(payload).pipe(
            Effect.mapError(sourceDependencyFailure),
          ),
          kind: 'COUNTERPARTY_CUSTOMER',
          operation: 'COUNTERPARTY_PROFILE_CREATE',
          profileSource: source,
          projectionVersion: ORGANIZATION_PROFILE_SOURCE_CREATE_VERSION,
          sourceReference: partySourceReference,
        },
        requirements.organization,
      )
      .pipe(
        Effect.matchEffect({
          onFailure: (organizationFailure) =>
            person.pipe(Effect.mapError(preserveOrganizationFallbackFailure(organizationFailure))),
          onSuccess: (authority) => {
            if (authority.liveProof.kind !== 'COUNTERPARTY_CUSTOMER') {
              return Effect.fail(
                new ProfilePersistenceDependencyFailure({
                  reason: 'Exact Organization CUSTOMER authority is required',
                }),
              );
            }
            return Effect.succeed(organizationSourceEligibility(authority.liveProof.organization));
          },
        }),
      );
  }),
});

/**
 * A registered source workload must name its exact admitted source; it never ensures an ordinary Profile. The scope
 * is the factory's own verified scope object, which the workload admission seal is bound to.
 */
const ensureWithSourceCarrier = (
  transaction: ProfileScopedRoutineInvoker,
  scope: OperationalScope,
  service: ProfilePersistenceServices['ensureRetailCustomerProfile'],
): ProfilePersistenceServices['ensureRetailCustomerProfile'] => ({
  ensure: Effect.fn('SourceProfile.ensureWithCarrier')(function* ensureWithCarrier(payload, context) {
    if (payload.source === undefined) {
      const sourceSelected = yield* readScopedAdmittedWorkload(
        transaction,
        scope,
        'commerce.customer-context.source-write',
      ).pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new EnsureRetailCustomerProfileRejected({
              code: 'DEPENDENCY_UNAVAILABLE',
              reason: 'Current Profile carrier authority is unavailable',
              retryable: true,
            }),
            'cause',
            { value: cause },
          ),
        ),
      );
      if (sourceSelected) {
        return yield* new EnsureRetailCustomerProfileRejected({
          code: 'SOURCE_AUTHORITY_DENIED',
          reason: 'Source workloads require an exact admitted source assertion',
          retryable: false,
        });
      }
    }
    return yield* service.ensure(payload, context);
  }),
});

/** The Counterparty Profile counterpart of {@link ensureWithSourceCarrier}, bound to the same verified scope object. */
export const createWithSourceCarrier = (
  carrier: Readonly<{ scope: OperationalScope; transaction: ProfileScopedRoutineInvoker }>,
  service: ProfilePersistenceServices['createCounterpartyPurchasingProfile'],
): ProfilePersistenceServices['createCounterpartyPurchasingProfile'] => ({
  create: Effect.fn('SourceProfile.createWithCarrier')(function* createWithCarrier(payload, context) {
    if (payload.source === undefined) {
      const sourceSelected = yield* readScopedAdmittedWorkload(
        carrier.transaction,
        carrier.scope,
        'commerce.customer-context.source-write',
      ).pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new CreateCounterpartyPurchasingProfileRejected({
              code: 'DEPENDENCY_UNAVAILABLE',
              reason: 'Current Profile carrier authority is unavailable',
              retryable: true,
            }),
            'cause',
            { value: cause },
          ),
        ),
      );
      if (sourceSelected) {
        return yield* new CreateCounterpartyPurchasingProfileRejected({
          code: 'SOURCE_AUTHORITY_DENIED',
          reason: 'Source workloads require an exact admitted source assertion',
          retryable: false,
        });
      }
    }
    return yield* service.create(payload, context);
  }),
});

/**
 * The Ensure services of one prepared invocation (D14): an ordinary Retail Profile consumes the Party evidence its
 * preflight prepared for the Action's own actor; a source Profile proves its Party and Privacy through the source
 * owner dependencies in this transaction, exactly as the unprepared factory does.
 */
export const preparedRetailProfileEnsureServices = (
  transaction: ProfileScopedRoutineInvoker,
  scope: OperationalScope,
  legalEntityId: string,
  resolveRetailParty: NonNullable<ProfilePersistenceDependencies['resolveRetailParty']>,
  sourceOwners: Readonly<{
    sourcePrivacy: Option.Option<typeof CommerceSourceProcessingEligibility.Service>;
    sourceProof: Option.Option<typeof CommerceSourceProfileOwnerProof.Service>;
  }>,
): ProfilePersistenceServices['ensureRetailCustomerProfile'] =>
  ensureWithSourceCarrier(
    transaction,
    scope,
    profilePersistenceServicesForTransaction(
      transaction,
      { legalEntityId, principalId: scope.principalId, tenantId: scope.tenantId },
      { ...sourceProfileDependencies(scope, sourceOwners.sourcePrivacy, sourceOwners.sourceProof), resolveRetailParty },
    ).ensureRetailCustomerProfile,
  );

/**
 * Where one item of a bulk source command runs. The scope is the call's own verified scope object: its workload
 * admission is bound to that object, so a copy would ask Privacy inside the transaction without it.
 */
export interface SourceProfileItemScope {
  readonly legalEntityId: string;
  readonly scope: OperationalScope;
}

/** The owners' answers for one item of a bulk source command, given before its transaction opened. */
export interface PreparedSourceProfileAnswers {
  readonly party: ReturnType<NonNullable<ProfilePersistenceDependencies['resolveSourceRetailParty']>>;
  readonly privacy: Effect.Effect<void, ProfilePersistenceDependencyFailure>;
}

/**
 * The Ensure services of one item of a bulk source command: the single command's own, except that the Party admission
 * and the Privacy decision every item needs are the prepared ones. Only a Profile that already existed makes the item
 * ask Privacy again in the transaction, about that Profile, as the single command does.
 */
export const sourceProfileItemEnsureServices = (
  transaction: ProfileScopedRoutineInvoker,
  { legalEntityId, scope }: SourceProfileItemScope,
  prepared: PreparedSourceProfileAnswers,
  owners: Readonly<{
    requirements: SourceProfileEnsureRequirements;
    sourcePrivacy: Option.Option<typeof CommerceSourceProcessingEligibility.Service>;
  }>,
): ProfilePersistenceServices['ensureRetailCustomerProfile'] => {
  const { checkSourceProfile } = sourceProfileDependencies(
    scope,
    owners.sourcePrivacy,
    Option.none(),
    owners.requirements,
  );
  return profilePersistenceServicesForTransaction(
    transaction,
    { legalEntityId, principalId: scope.principalId, tenantId: scope.tenantId },
    {
      checkSourceProfile: (source, target, ...rest) =>
        target.kind === 'PARTY' || checkSourceProfile === undefined
          ? prepared.privacy
          : checkSourceProfile(source, target, ...rest),
      resolveSourceRetailParty: () => prepared.party,
    },
  ).ensureRetailCustomerProfile;
};

/** The owners' answers for one company of a bulk source command, given before its transaction opened. */
export interface PreparedSourceCounterpartyAnswers {
  readonly privacy: Effect.Effect<void, ProfilePersistenceDependencyFailure>;
  readonly role: ReturnType<NonNullable<ProfilePersistenceDependencies['resolveSourceCounterpartyRole']>>;
}

/**
 * The create services of one item of a bulk source command: the single command's own, except that the Counterparty's
 * role and Privacy's decision about its Party are the prepared ones. The decision about the Profile itself needs the
 * Profile's id, so it is asked for in the transaction, as the single command asks.
 */
export const sourceCounterpartyItemCreateServices = (
  transaction: ProfileScopedRoutineInvoker,
  { legalEntityId, scope }: SourceProfileItemScope,
  prepared: PreparedSourceCounterpartyAnswers,
  owners: SourceCounterpartyOwners,
  requirements: SourceCounterpartyRequirements,
): ProfilePersistenceServices['createCounterpartyPurchasingProfile'] => {
  const { checkSourceProfile } = sourceProfileDependencies(
    scope,
    owners.sourcePrivacy,
    Option.none(),
    ensureRequirements,
    requirements.privacy,
  );
  const { checkOrganizationSourceProfile } = sourceCounterpartyDependencies(scope, owners, requirements);
  return profilePersistenceServicesForTransaction(
    transaction,
    { legalEntityId, principalId: scope.principalId, tenantId: scope.tenantId },
    {
      checkOrganizationSourceProfile,
      checkSourceProfile: (source, target, ...rest) =>
        target.kind === 'PARTY' || checkSourceProfile === undefined
          ? prepared.privacy
          : checkSourceProfile(source, target, ...rest),
      resolveSourceCounterpartyRole: () => prepared.role,
    },
  ).createCounterpartyPurchasingProfile;
};

const profileServicesFor = (
  transaction: ProfileScopedRoutineInvoker,
  scope: OperationalScope,
  portalAccess?: AccessPortalWrites,
  resolveEnrollmentTargetBinding?: ProfilePersistenceDependencies['resolveEnrollmentTargetBinding'],
): Effect.Effect<
  ProfilePersistenceServices,
  OperationContextUnavailable,
  | SecureRandom.SecureRandom
  | ProfileCounterpartyRoleEligibilityResolverFactory
  | ProfileReactivationEligibilityEvaluatorFactory
  | PartyRegistryGuestResolverFactory
  | PartyRegistryRetailPartyResolverFactory
> => {
  if (scope.legalEntityId === undefined) {
    return Effect.fail(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Customer Profile persistence requires a trusted Legal Entity scope',
      }),
    );
  }
  const baseScope = {
    legalEntityId: scope.legalEntityId,
    principalId: scope.principalId,
    tenantId: scope.tenantId,
  };
  let verifiedScope: ProfilePersistenceScope = baseScope;
  if (scope.authBindingId !== undefined) {
    verifiedScope = { ...verifiedScope, authBindingId: scope.authBindingId };
  }
  if (readVerifiedGatewayActor(scope)?.appId === ENROLLMENT_CONTINUATION_APP_ID) {
    verifiedScope = { ...verifiedScope, enrollmentContinuation: true };
  }
  return Effect.gen(function* profileServices() {
    const roleResolverFactory = yield* ProfileCounterpartyRoleEligibilityResolverFactory;
    const reactivationEvaluatorFactory = yield* ProfileReactivationEligibilityEvaluatorFactory;
    const guestResolverFactory = yield* PartyRegistryGuestResolverFactory;
    const crypto = yield* SecureRandom.SecureRandom;
    const sourcePrivacy = yield* Effect.serviceOption(CommerceSourceProcessingEligibility);
    const sourceProof = yield* Effect.serviceOption(CommerceSourceProfileOwnerProof);
    const organizationBusiness = yield* Effect.serviceOption(CommerceOrganizationBusinessEligibility);
    const retailPartyResolverFactory = yield* PartyRegistryRetailPartyResolverFactory;
    const resolveCounterpartyRole = roleResolverFactory.make({
      legalEntityId: verifiedScope.legalEntityId,
      operationalScope: scope,
      requestCorrelation: scope.correlationId,
      tenantId: verifiedScope.tenantId,
    });
    const evaluateReactivation = reactivationEvaluatorFactory.make({
      resolveCounterpartyRole,
      scope: verifiedScope,
      transaction,
    });
    const guestParty = guestResolverFactory.make({ crypto, scope });
    const retailParty = retailPartyResolverFactory.make({
      legalEntityId: verifiedScope.legalEntityId,
      principalId: verifiedScope.principalId,
      requestCorrelation: scope.correlationId,
      tenantId: verifiedScope.tenantId,
    });
    const resolveGuestParty: typeof guestParty = (input) =>
      requireModuleOperation('commerce.customer-context.requirement.attribute-guest-retail-customer-party').pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new ProfilePersistenceDependencyFailure({ reason: 'Required Party guest resolution is unavailable' }),
            'cause',
            { configurable: true, value: cause },
          ),
        ),
        Effect.flatMap(() => guestParty(input)),
      );
    const resolveRetailParty: typeof retailParty = (input) =>
      requireModuleOperation('commerce.customer-context.requirement.ensure-retail-customer-profile-party').pipe(
        Effect.mapError((cause) =>
          Object.defineProperty(
            new ProfilePersistenceDependencyFailure({ reason: 'Required Party identity resolution is unavailable' }),
            'cause',
            { configurable: true, value: cause },
          ),
        ),
        Effect.flatMap(() => retailParty(input)),
      );
    const profileOwnerVerifier = profileReconciliationOwnerVerifierForTransaction(transaction, verifiedScope);
    const paymentTermsOwnerVerifier = paymentTermsReconciliationOwnerEvidenceVerifierForTransaction(transaction);
    const addressBookOwnerVerifier = addressBookReconciliationOwnerVerifierForTransaction(transaction, scope);
    const reconciliationOwnerVerifier: ProfileReconciliationOwnerVerifierService = {
      verify: (request, context) => {
        if (request.desiredOutcome.owner === 'PAYMENT_TERMS') {
          return paymentTermsOwnerVerifier.verify(request, context);
        }
        if (request.desiredOutcome.owner === 'ADDRESS_BOOK') {
          return addressBookOwnerVerifier.verify(request, context);
        }
        return profileOwnerVerifier.verify(request, context);
      },
    };
    const targetBinding =
      readVerifiedGatewayActor(scope)?.appId === ENROLLMENT_CONTINUATION_APP_ID
        ? resolveEnrollmentTargetBinding
        : undefined;
    let dependencies: ProfilePersistenceDependencies = {
      ...sourceCounterpartyDependencies(scope, { organizationBusiness, sourcePrivacy, sourceProof }),
      ...sourceProfileDependencies(scope, sourcePrivacy, sourceProof),
      evaluateReactivation,
      reconciliationOwnerVerifier,
      resolveCounterpartyRole,
      resolveGuestParty,
      resolveRetailParty,
    };
    if (targetBinding !== undefined) {
      dependencies = { ...dependencies, resolveEnrollmentTargetBinding: targetBinding };
    }
    const services = profilePersistenceServicesForTransaction(
      transaction,
      verifiedScope,
      portalAccess === undefined ? dependencies : { ...dependencies, portalAccess },
    );
    return {
      ...services,
      createCounterpartyPurchasingProfile: createWithSourceCarrier(
        { scope, transaction },
        services.createCounterpartyPurchasingProfile,
      ),
      ensureRetailCustomerProfile: ensureWithSourceCarrier(transaction, scope, services.ensureRetailCustomerProfile),
    } satisfies ProfilePersistenceServices;
  });
};

export const profileServicesForVerifiedScope = (transaction: ProfileScopedRoutineInvoker, scope: OperationalScope) =>
  profileServicesFor(transaction, scope);

/**
 * Profile Reads need only the verified scope and the Counterparty role resolver. They never build the
 * write-side Party, guest, reactivation or source-carrier dependencies of the Action factory above.
 */
const profileReadServicesFor = (
  transaction: ProfileScopedRoutineInvoker,
  scope: OperationalScope,
): Effect.Effect<
  ProfilePersistenceServices,
  OperationContextUnavailable,
  ProfileCounterpartyRoleEligibilityResolverFactory
> => {
  if (scope.legalEntityId === undefined) {
    return Effect.fail(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'Customer Profile persistence requires a trusted Legal Entity scope',
      }),
    );
  }
  const baseScope = {
    legalEntityId: scope.legalEntityId,
    principalId: scope.principalId,
    tenantId: scope.tenantId,
  };
  let verifiedScope: ProfilePersistenceScope = baseScope;
  if (scope.authBindingId !== undefined) {
    verifiedScope = { ...verifiedScope, authBindingId: scope.authBindingId };
  }
  if (readVerifiedGatewayActor(scope)?.appId === ENROLLMENT_CONTINUATION_APP_ID) {
    verifiedScope = { ...verifiedScope, enrollmentContinuation: true };
  }
  return Effect.gen(function* profileReadServices() {
    const roleResolverFactory = yield* ProfileCounterpartyRoleEligibilityResolverFactory;
    const resolveCounterpartyRole = roleResolverFactory.make({
      legalEntityId: verifiedScope.legalEntityId,
      operationalScope: scope,
      requestCorrelation: scope.correlationId,
      tenantId: verifiedScope.tenantId,
    });
    const dependencies: ProfilePersistenceDependencies = { resolveCounterpartyRole };
    return profilePersistenceServicesForTransaction(transaction, verifiedScope, dependencies);
  });
};

export const profileReadServicesForVerifiedScope = (
  transaction: ProfileScopedRoutineInvoker,
  scope: OperationalScope,
) => profileReadServicesFor(transaction, scope);

/**
 * The profile services of an Action that changes a Retail Portal binding: the binding and the bound person's
 * portal access commit in the Action's one transaction, so these services carry Core's portal writes over it.
 */
export const retailPortalBindingServicesForVerifiedScope = (
  transaction: ProfileScopedRoutineInvoker & AccessPortalTransaction,
  scope: OperationalScope,
  resolveEnrollmentTargetBinding?: ProfilePersistenceDependencies['resolveEnrollmentTargetBinding'],
) =>
  profileServicesFor(
    transaction,
    scope,
    accessPortalWritesForTransaction(transaction, scope),
    resolveEnrollmentTargetBinding,
  );
