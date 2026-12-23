import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../../shared/portal-auth-contracts.ts';
import type { ReadHandlerUnavailable } from '@app/core-runtime';
import { ReadPrincipalBindingPayloadSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { PartyMatchRequestSchema, RetailEnrollmentSubjectSchema } from '@app/party-registry/api';
import { ExternalIdentityClient } from '@app/shared-contracts/server/external-identity-client';
import type {
  ExternalIdentityClientOptions,
  ExternalIdentityClientPort,
  ReadPrincipalBindingRequest,
} from '@app/shared-contracts/server/external-identity-client';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { CommercePortalAuthAccountLookupService } from '../../../api/portal-auth/provider/account-lookup-service.ts';
import type { CommercePortalAuthAccountLookup } from '../../../api/portal-auth/provider/account-lookup-service.ts';
import { CommercePortalAuthAccountCreationReconciliationService } from '../../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import type { CommercePortalAuthAccountCreationReconciliation } from '../../../api/portal-auth/provider/account-creation-reconciliation-service.ts';
import {
  CommerceCoreIdentityClientConfig,
  commerceCoreIdentityClientOptions,
} from '../../../api/portal-auth/provider/core-identity-client-config.ts';
import type { CommerceTenantWorkloadCredentialUnavailable } from '../../../api/tenant-workload-credentials.ts';
import { CommerceEnrollmentOwnerEffectUnavailable } from './owner-transition-errors.ts';
import {
  readRetailEnrollmentRestartContext,
  retailRestartIdentity,
  RETAIN_RETAIL_RESULTS_TRANSITION,
} from '../journeys/retail-enrollment-restart.ts';
import { retailEnrollmentRetainedResultsOwnerEffect } from '../journeys/retail-enrollment-restart-owner.ts';
import type { RetailEnrollmentRestartContext } from '../journeys/retail-enrollment-restart.ts';
import { EnrollmentDigestSchema } from '../../../shared/enrollment-contracts.ts';
import { CommerceEnrollmentAuthenticationReferenceJsonSchema } from '../../../shared/portal-auth-enrollment-reference.ts';
import type {
  EnrollmentAttemptSnapshot,
  EnrollmentOwnerOperationSnapshot,
  EnrollmentResourceIdSchema,
  ReconcileEnrollmentResolution,
} from '../../../shared/enrollment-contracts.ts';
import { readRetailEnrollmentRegistration } from '../attempts/registration-persistence.ts';
import { retailCustomerDirectoryOwnerEffect } from '../journeys/retail-self-enrollment-customer-owner.ts';
import { RetailCustomerProfileRefSchema } from '../../../shared/resources/retail-customer-profile.ts';
import {
  readEnrollmentInvitationClaimCurrent,
  readCounterpartyInvitationClaimability,
} from '../../persistence/access-persistence.ts';
import type { CounterpartyInvitationClaimability } from '../../persistence/access-persistence.ts';
import {
  readRetailPortalBindingForPrincipal,
  retailEnrollmentBindingIsCurrentForPrincipal,
  readRetailProfileByParty,
} from '../../persistence/profile-persistence.ts';
import {
  CLAIM_COUNTERPARTY_ACCESS_INVITATION_TRANSITION_KEY,
  COUNTERPARTY_ACCESS_OWNER_MODULE_KEY,
} from '../journeys/counterparty-invitation.ts';
import type { CommerceEnrollmentOwnerEffectError } from './owner-transition-errors.ts';
import type {
  EnrollmentAttemptScopedRoutineInvoker,
  CommerceEnrollmentOwnerScope,
} from '../attempts/attempt-persistence.ts';
import { commerceEnrollmentAttemptPersistenceForTransaction } from '../attempts/attempt-persistence.ts';
import type { PartyRef } from '@app/party-registry/resources/party';
import { attemptRejected, attemptUnavailable, withCause } from '../attempts/errors.ts';
import type { CommerceEnrollmentAttemptError } from '../attempts/errors.ts';
import {
  ACTIVATE_PRINCIPAL_BINDING_TRANSITION_KEY,
  CORE_IDENTITY_OWNER_MODULE_KEY,
  PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY,
  RESERVE_PRINCIPAL_BINDING_TRANSITION_KEY,
  existingAccountCoreIdentityActivateRequest,
  existingAccountCoreIdentityReadByBindingRequest,
  existingAccountCoreIdentityReserveRequest,
  existingAccountRequestDigest,
} from '../journeys/existing-account.ts';
import type { JourneyTransitionSpec } from '../journeys/journey-contracts.ts';
import { retailPartyCandidateOwnerEffect } from '../journeys/retail-self-enrollment-party-owner.ts';
import type { RetailPartyCandidateOwnerInput } from '../journeys/retail-self-enrollment-party-owner.ts';
import type { RetailSelfEnrollmentPreparationSubject } from '../journeys/retail-self-enrollment-preparation.ts';
import {
  CommerceActionCommitResolutionFailed,
  resolveRetailOwnerCommand,
  retailCustomerProfileActionExecutor,
  retailCustomerProfileOwnerEffect,
  retailPortalBindingActionExecutor,
  retailPortalBindingOwnerEffect,
} from '../journeys/retail-self-enrollment-profile-owners.ts';
import type {
  RetailCustomerProfileOwnerInput,
  RetailCustomerProfileOwnerExecutors,
  RetailPortalBindingOwnerExecutors,
} from '../journeys/retail-self-enrollment-profile-owners.ts';
import {
  BIND_RETAIL_PORTAL_PROFILE_TRANSITION_KEY,
  COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY,
  ENSURE_RETAIL_CUSTOMER_PROFILE_TRANSITION_KEY,
  PARTY_CANDIDATE_SUBMISSION_TRANSITION_KEY,
  RETAIL_CUSTOMER_DIRECTORY_TRANSITION_KEY,
  PARTY_REGISTRY_OWNER_MODULE_KEY,
  retailSelfEnrollmentEvidenceReference,
  retailSelfEnrollmentRequestDigest,
  OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
} from '../journeys/retail-self-enrollment-contracts.ts';
import type { RetailSelfEnrollmentStepIntent } from '../journeys/retail-self-enrollment-contracts.ts';
import { decodeOwnerResolution, ownerUnavailable } from './owner-effect-codec.ts';
import type { OwnerResolutionDraft } from './owner-effect-codec.ts';
import { providerAccountCreationObservationFor, providerObservationFor } from './owner-transition-composition.ts';
import { commerceEnrollmentCoreIdentityOwnerEffectFor } from './owner-transition-driver.ts';
import type {
  CommerceEnrollmentCoreIdentityOwnerEffectOptions,
  CommerceEnrollmentOwnerEffect,
  CommerceEnrollmentOwnerReconciliationInput,
} from './owner-transition-driver.ts';
import { CommerceEnrollmentOwnerTransactionRunner } from './owner-transition-production.ts';
import type { CommerceEnrollmentOwnerTransactionRun } from './owner-transition-production.ts';
import { PORTAL_ACCOUNT_CREATION_TRANSITION_KEY, PORTAL_AUTH_OWNER_MODULE_KEY } from './prepared-owner-authority.ts';
import { commerceEnrollmentPortalAuthOwnerReconciliationForLookup } from './provider-owner-effect.ts';

/**
 * The owner effects a deployment may run for one Enrollment Attempt, keyed by the exact
 * `ownerModuleKey/transitionKey` pair the journey declared.
 *
 * Everything an entry reads comes from state that already survives a crash — the durable Attempt
 * row, the durable owner journal, and the journey subject resolved from both — so a re-run rebuilds
 * byte-identical effects and identical request digests, and the durable claim replays.
 *
 * A pair no entry declares is a miss, never a wildcard.
 */

interface RetailPartyProducer {
  readonly attempt: EnrollmentAttemptSnapshot;
  readonly operations: readonly EnrollmentOwnerOperationSnapshot[];
  readonly ownerInvocationId: EnrollmentOwnerOperationSnapshot['ownerInvocationId'];
  readonly providerOwnerInvocationId: EnrollmentOwnerOperationSnapshot['ownerInvocationId'];
}
interface RetailPartyProducerSearch {
  readonly attempt: EnrollmentAttemptSnapshot;
  readonly operations: readonly EnrollmentOwnerOperationSnapshot[];
  readonly result: Option.Option<RetailPartyProducer>;
  readonly visited: readonly string[];
}
const partyProducerMatches = (
  producer: EnrollmentOwnerOperationSnapshot,
  attempt: EnrollmentAttemptSnapshot,
  scope: CommerceEnrollmentOwnerScope,
  partyRef: PartyRef,
) =>
  producer.tenantId === scope.tenantId &&
  producer.portalEnrollmentAttemptId === attempt.portalEnrollmentAttemptId &&
  producer.required &&
  producer.status === 'SUCCEEDED' &&
  producer.resultReference === partyRef.resourceId;

const retainedPartyRestartMatches = (
  identity: ReturnType<typeof retailRestartIdentity>,
  restart: Option.Option<RetailEnrollmentRestartContext>,
  partyRef: PartyRef,
) =>
  Option.isNone(identity) ||
  (Option.isSome(restart) &&
    restart.value.sourceAttemptId === identity.value.sourceAttemptId &&
    (restart.value.partyId === undefined || restart.value.partyId === partyRef.resourceId));

/** Retained results may have been created by an intermediate restart, rather than the original Attempt. */
export const resolveRetailEnrollmentPartyProducer = Effect.fn('RetailEnrollmentRestart.resolvePartyProducer')(
  function* resolvePartyProducer(
    transaction: EnrollmentAttemptScopedRoutineInvoker,
    scope: CommerceEnrollmentOwnerScope,
    input: {
      readonly attempt: EnrollmentAttemptSnapshot;
      readonly operations: readonly EnrollmentOwnerOperationSnapshot[];
      readonly partyRef: PartyRef;
    },
  ) {
    const unavailable = () =>
      attemptUnavailable(
        'The original enrollment Party producer cannot be proved',
        input.attempt.portalEnrollmentAttemptId,
      );
    const subject = input.attempt.accountSubject;
    if (subject === undefined || scope.legalEntityId === undefined || input.partyRef.tenantId !== scope.tenantId) {
      return yield* unavailable();
    }
    const persistence = commerceEnrollmentAttemptPersistenceForTransaction(transaction, scope);
    const visit = Effect.fn('RetailEnrollmentRestart.visitPartyProducer')(function* visit(
      search: RetailPartyProducerSearch,
    ): Effect.fn.Return<RetailPartyProducerSearch, CommerceEnrollmentAttemptError> {
      const { attempt, operations, visited } = search;
      if (
        visited.includes(attempt.portalEnrollmentAttemptId) ||
        attempt.tenantId !== scope.tenantId ||
        attempt.targetLegalEntityId !== scope.legalEntityId ||
        attempt.accountSubject?.authenticationNamespaceId !== subject.authenticationNamespaceId ||
        attempt.accountSubject.providerSubjectId !== subject.providerSubjectId
      ) {
        return yield* unavailable();
      }
      const restartIdentity = retailRestartIdentity(attempt);
      const restart = Option.isSome(restartIdentity)
        ? yield* readRetailEnrollmentRestartContext(transaction, attempt.portalEnrollmentAttemptId, false)
        : Option.none<RetailEnrollmentRestartContext>();
      if (!retainedPartyRestartMatches(restartIdentity, restart, input.partyRef)) {
        return yield* unavailable();
      }
      const producer = operations.find(
        (operation) =>
          operation.ownerModuleKey === 'party.registry' && operation.transitionKey === 'party.candidate.submit',
      );
      if (producer !== undefined) {
        if (!partyProducerMatches(producer, attempt, scope, input.partyRef)) {
          return yield* unavailable();
        }
        const provider = operations.find(
          (operation) =>
            operation.ownerModuleKey === 'commerce.portal-auth' &&
            operation.transitionKey === 'provider.account.create' &&
            operation.required &&
            operation.status === 'SUCCEEDED' &&
            operation.tenantId === scope.tenantId &&
            operation.portalEnrollmentAttemptId === attempt.portalEnrollmentAttemptId,
        );
        const providerOwnerInvocationId = Option.isSome(restart)
          ? restart.value.providerOwnerInvocationId
          : provider?.ownerInvocationId;
        if (
          providerOwnerInvocationId === undefined ||
          (attempt.journey !== 'RETAIL_SELF_ENROLLMENT' &&
            (attempt.journey !== 'EXISTING_ACCOUNT' || Option.isNone(restart)))
        ) {
          return yield* unavailable();
        }
        return {
          ...search,
          result: Option.some({
            attempt,
            operations,
            ownerInvocationId: producer.ownerInvocationId,
            providerOwnerInvocationId,
          }),
        };
      }
      if (Option.isNone(restart) || restart.value.partyId !== input.partyRef.resourceId) {
        return yield* unavailable();
      }
      const previous = { portalEnrollmentAttemptId: restart.value.sourceAttemptId, tenantId: attempt.tenantId };
      const [prior, priorOperations] = yield* Effect.all(
        [persistence.read(previous), persistence.readOperations(previous)],
        { concurrency: 1 },
      );
      return {
        attempt: prior,
        operations: priorOperations,
        result: Option.none(),
        visited: [...visited, attempt.portalEnrollmentAttemptId],
      };
    });
    const initial: RetailPartyProducerSearch = {
      attempt: input.attempt,
      operations: input.operations,
      result: Option.none(),
      visited: [],
    };
    const walk = Effect.fn('RetailEnrollmentRestart.walkPartyProducer')(function* walk(
      search: RetailPartyProducerSearch,
    ): Effect.fn.Return<RetailPartyProducerSearch, CommerceEnrollmentAttemptError> {
      if (Option.isSome(search.result) || search.visited.length >= 32) {
        return search;
      }
      return yield* walk(yield* visit(search));
    });
    const resolved = yield* walk(initial);
    return Option.isSome(resolved.result) ? resolved.result.value : yield* unavailable();
  },
);

type EnrollmentDigest = typeof EnrollmentDigestSchema.Type;
type EnrollmentResourceId = typeof EnrollmentResourceIdSchema.Type;

/** What this deployment is allowed to do for one transition of one Attempt. */
export interface CommerceEnrollmentRegisteredOwnerEffect {
  /**
   * `none` when a continuation may not dispatch the transition. The portal account-creation
   * transition is dispatched exactly once by the enrollment start route — the only caller that ever
   * holds the credential.
   */
  readonly dispatch: Option.Option<{
    readonly effect: CommerceEnrollmentOwnerEffect['dispatch'];
    /** The digest an equivalent retry of this transition must reproduce exactly. */
    readonly requestDigest: EnrollmentDigest;
  }>;
  readonly reconcile: CommerceEnrollmentOwnerEffect['reconcile'];
}

/** Everything the registry reads about one Attempt, all of it durable. */
export interface CommerceEnrollmentOwnerEffectResolutionContext {
  readonly attempt: EnrollmentAttemptSnapshot;
  /** The durable owner journal of this Attempt: one entry per transition ever claimed. */
  readonly operations: readonly EnrollmentOwnerOperationSnapshot[];
  readonly requestCorrelation: string;
  /** Absent only while the account-creation transition is being reconciled before a subject exists. */
  readonly subject?: RetailSelfEnrollmentPreparationSubject;
}

export interface CommerceEnrollmentOwnerEffectContext extends CommerceEnrollmentOwnerEffectResolutionContext {
  readonly subject: RetailSelfEnrollmentPreparationSubject;
}

export interface CommerceEnrollmentOwnerEffectRegistryService {
  /**
   * The owner effect for one declared transition, or `none` when this deployment registers none —
   * either because no entry declares the pair, or because the Attempt does not yet carry the exact
   * durable facts the entry needs.
   */
  readonly resolve: (
    transition: JourneyTransitionSpec,
    context: CommerceEnrollmentOwnerEffectResolutionContext,
  ) => Effect.Effect<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError>;
  /** Check provider-owned verification before resolving subjects or claiming downstream work. */
  readonly verificationRequired: (
    context: Pick<CommerceEnrollmentOwnerEffectResolutionContext, 'attempt' | 'operations'>,
  ) => Effect.Effect<boolean, CommerceEnrollmentAttemptError>;
}

export class CommerceEnrollmentOwnerEffectRegistry extends Context.Service<
  CommerceEnrollmentOwnerEffectRegistry,
  CommerceEnrollmentOwnerEffectRegistryService
>()(
  '@app/commerce-customer-context/enrollment/orchestration/owner-effect-registry/CommerceEnrollmentOwnerEffectRegistry',
) {}

const CORE_BINDING_RECONCILIATION_PURPOSE = 'commerce.portal-enrollment.core-binding.reconciliation';
const PARTY_CANDIDATE_EVIDENCE_PURPOSE = 'commerce.portal-enrollment.party-candidate.evidence';
const RETAIL_PORTAL_BINDING_REASON = 'Retail self-enrollment established the portal profile binding';

type RegistryEntry = (
  transition: JourneyTransitionSpec,
  context: CommerceEnrollmentOwnerEffectContext,
) => Effect.Effect<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError>;
type PortalAccountRegistryEntry = (
  transition: JourneyTransitionSpec,
  context: CommerceEnrollmentOwnerEffectResolutionContext,
) => Effect.Effect<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError>;

const registryKey = (ownerModuleKey: string, transitionKey: string): string => `${ownerModuleKey}/${transitionKey}`;

const none: Option.Option<CommerceEnrollmentRegisteredOwnerEffect> = Option.none();

const registered = (
  effect: CommerceEnrollmentOwnerEffect,
  requestDigest: EnrollmentDigest,
): Option.Option<CommerceEnrollmentRegisteredOwnerEffect> =>
  Option.some({
    dispatch: Option.some({ effect: effect.dispatch, requestDigest }),
    reconcile: effect.reconcile,
  });

/** Every entry reports an unusable derivation the same way: a non-retryable Attempt rejection. */
const rejectFor =
  (context: CommerceEnrollmentOwnerEffectContext, reason: string) =>
  (cause: unknown): CommerceEnrollmentAttemptError =>
    attemptRejected(reason, context.attempt.portalEnrollmentAttemptId, cause);

/** The exact result reference a prior transition durably recorded, or `none` while it has not. */
const succeededResultReference = (
  context: CommerceEnrollmentOwnerEffectContext,
  ownerModuleKey: string,
  transitionKey: string,
): Option.Option<EnrollmentResourceId> =>
  Option.fromNullishOr(
    context.operations.find(
      (operation) => operation.ownerModuleKey === ownerModuleKey && operation.transitionKey === transitionKey,
    ),
  ).pipe(
    Option.flatMap((operation) =>
      operation.status === 'SUCCEEDED' ? Option.fromNullishOr(operation.resultReference) : Option.none(),
    ),
  );

const restartContextFor = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  context: CommerceEnrollmentOwnerEffectContext,
) =>
  Option.isNone(run) || Option.isNone(retailRestartIdentity(context.attempt))
    ? Effect.succeedNone
    : run.value(
        { legalEntityId: context.subject.sellingLegalEntityRef.resourceId, tenantId: context.attempt.tenantId },
        (transaction) =>
          readRetailEnrollmentRestartContext(transaction, context.attempt.portalEnrollmentAttemptId, false),
      );

const retailDigestFor = (
  intent: RetailSelfEnrollmentStepIntent,
  transition: JourneyTransitionSpec,
  context: CommerceEnrollmentOwnerEffectContext,
): Effect.Effect<EnrollmentDigest, CommerceEnrollmentAttemptError> =>
  Schema.decodeEffect(EnrollmentDigestSchema)(
    retailSelfEnrollmentRequestDigest({
      intent,
      ownerModuleKey: transition.ownerModuleKey,
      portalEnrollmentAttemptId: context.attempt.portalEnrollmentAttemptId,
      transitionKey: transition.transitionKey,
    }),
  ).pipe(Effect.mapError(rejectFor(context, 'The Retail self-enrollment request digest is not representable')));

/**
 * The exact provider subject Commerce already observed is the candidate's subject key and the
 * deterministic Attempt evidence reference is its only evidence, so the candidate — and therefore
 * the exact-claim a re-run matches on — is byte-identical on every run.
 */
const partyCandidateFor = Effect.fn('CommerceEnrollmentOwnerEffectRegistry.partyCandidate')(
  function* partyCandidateForEffect(
    context: CommerceEnrollmentOwnerEffectContext,
    displayName?: string,
  ): Effect.fn.Return<RetailPartyCandidateOwnerInput['candidate'], CommerceEnrollmentAttemptError> {
    const { attempt } = context;
    const { accountSubject } = attempt;
    if (accountSubject === undefined) {
      return yield* attemptUnavailable(
        'The Enrollment Attempt has not recorded a provider account subject to submit a Party candidate for',
        attempt.portalEnrollmentAttemptId,
      );
    }
    const evidenceRef = retailSelfEnrollmentEvidenceReference([
      PARTY_CANDIDATE_EVIDENCE_PURPOSE,
      attempt.tenantId,
      attempt.portalEnrollmentAttemptId,
    ]);
    const candidate: (typeof PartyMatchRequestSchema.Encoded)['candidate'] = {
      evidenceRefs: [evidenceRef],
      officialIdentifiers: [],
      partyType: 'PERSON',
      provenance: {
        method: 'commerce.portal-enrollment.self-enrollment',
        source: 'commerce.customer-context',
      },
      subjectEvidence: [
        {
          basis: 'DIRECT_INTERACTION',
          evidenceRef,
          kind: 'ACTOR_ATTESTATION',
          observedSubject: 'PERSON',
          statement: 'The enrolling person authenticated as this exact Commerce Portal Account subject',
          subjectKey: accountSubject.providerSubjectId,
        },
      ],
      validFrom: DateTime.formatIso(attempt.createdAt),
    };
    const [firstName, ...surname] = displayName?.trim().split(/\s+/u) ?? [];
    let namedCandidate = candidate;
    if (firstName !== undefined) {
      namedCandidate = { ...candidate, firstName };
      if (surname.length > 0) {
        namedCandidate = { ...namedCandidate, lastName: surname.join(' ') };
      }
    }
    const request = yield* Schema.decodeEffect(PartyMatchRequestSchema)({ candidate: namedCandidate }).pipe(
      Effect.mapError(
        rejectFor(context, 'The Attempt does not describe a Party candidate the Party Registry vocabulary can carry'),
      ),
    );
    return request.candidate;
  },
);

/** A provider account is not evidence of verified ownership. This read precedes every Retail
 * downstream claim, and uses only the subject and invocation the durable journal already proved. */
export const retailEnrollmentVerificationRequired = Effect.fn(
  'CommerceEnrollmentOwnerEffectRegistry.verificationRequired',
)(function* verificationRequired(
  { attempt, operations }: Pick<CommerceEnrollmentOwnerEffectResolutionContext, 'attempt' | 'operations'>,
  accountLookup: CommercePortalAuthAccountLookup,
): Effect.fn.Return<boolean, CommerceEnrollmentAttemptError> {
  if (attempt.journey !== 'RETAIL_SELF_ENROLLMENT') {
    return false;
  }
  const provider = operations.find(
    (operation) =>
      operation.ownerModuleKey === PORTAL_AUTH_OWNER_MODULE_KEY &&
      operation.transitionKey === PORTAL_ACCOUNT_CREATION_TRANSITION_KEY &&
      operation.status === 'SUCCEEDED' &&
      operation.tenantId === attempt.tenantId &&
      operation.portalEnrollmentAttemptId === attempt.portalEnrollmentAttemptId,
  );
  const { accountSubject } = attempt;
  if (provider === undefined || accountSubject?.authenticationNamespaceId !== COMMERCE_AUTHENTICATION_NAMESPACE_ID) {
    return yield* attemptUnavailable(
      'Retail email verification requires the exact successful provider creation',
      attempt.portalEnrollmentAttemptId,
    );
  }
  return !(yield* accountLookup
    .verifiedEmailForOwnerInvocation({
      ownerInvocationId: provider.ownerInvocationId,
      providerSubjectId: accountSubject.providerSubjectId,
    })
    .pipe(
      Effect.mapError((cause) =>
        attemptUnavailable(
          'Current provider email verification is unavailable',
          attempt.portalEnrollmentAttemptId,
          cause,
        ),
      ),
    ));
});

const retailEnrollmentSubject = Effect.fn('CommerceEnrollmentOwnerEffectRegistry.retailEnrollmentSubject')(
  function* durableSubject(
    input: {
      readonly attempt: EnrollmentAttemptSnapshot;
      readonly operations: readonly EnrollmentOwnerOperationSnapshot[];
      readonly sellingLegalEntityId: string;
    },
    candidate: (typeof PartyMatchRequestSchema.Type)['candidate'],
    restart?: Pick<RetailEnrollmentRestartContext, 'providerOwnerInvocationId'>,
  ) {
    const { attempt, operations, sellingLegalEntityId } = input;
    const providerOperation = operations.find(
      (operation) =>
        operation.ownerModuleKey === PORTAL_AUTH_OWNER_MODULE_KEY &&
        operation.transitionKey === PORTAL_ACCOUNT_CREATION_TRANSITION_KEY &&
        operation.status === 'SUCCEEDED' &&
        operation.tenantId === attempt.tenantId &&
        operation.portalEnrollmentAttemptId === attempt.portalEnrollmentAttemptId,
    );
    const providerOwnerInvocationId = restart?.providerOwnerInvocationId ?? providerOperation?.ownerInvocationId;
    const { accountSubject } = attempt;
    const [candidateEvidenceRef] = candidate.evidenceRefs;
    if (
      (attempt.journey !== 'RETAIL_SELF_ENROLLMENT' &&
        (attempt.journey !== 'EXISTING_ACCOUNT' || restart === undefined)) ||
      attempt.targetLegalEntityId !== sellingLegalEntityId ||
      providerOwnerInvocationId === undefined ||
      accountSubject === undefined ||
      candidateEvidenceRef === undefined ||
      accountSubject.authenticationNamespaceId !== COMMERCE_AUTHENTICATION_NAMESPACE_ID
    ) {
      return yield* ownerUnavailable('retail_subject_unavailable', 'The durable enrollment subject cannot be proved');
    }
    return yield* Schema.decodeUnknownEffect(RetailEnrollmentSubjectSchema)({
      authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1' as const,
      candidateEvidenceRef,
      enrollmentAttemptId: attempt.portalEnrollmentAttemptId,
      journey:
        attempt.journey === 'EXISTING_ACCOUNT' ? ('EXISTING_ACCOUNT' as const) : ('RETAIL_SELF_ENROLLMENT' as const),
      providerOwnerInvocationId,
      providerSubjectId: accountSubject.providerSubjectId,
      sellingLegalEntityId,
      tenantId: attempt.tenantId,
    }).pipe(
      Effect.mapError((cause) =>
        ownerUnavailable('retail_subject_unavailable', 'The durable retail subject is invalid', cause),
      ),
    );
  },
);

export const verifiedRetailEnrollmentEvidence = Effect.fn(
  'CommerceEnrollmentOwnerEffectRegistry.verifiedRetailEnrollmentEvidence',
)(function* verifiedEvidence(
  input: {
    readonly attempt: EnrollmentAttemptSnapshot;
    readonly operations: readonly EnrollmentOwnerOperationSnapshot[];
    readonly sellingLegalEntityId: string;
  },
  candidate: (typeof PartyMatchRequestSchema.Type)['candidate'],
  accountLookup: CommercePortalAuthAccountLookup,
  restart?: Pick<RetailEnrollmentRestartContext, 'providerOwnerInvocationId'>,
) {
  const subject = yield* retailEnrollmentSubject(input, candidate, restart);
  const verified = yield* accountLookup
    .verifiedEmailForOwnerInvocation({
      ownerInvocationId: subject.providerOwnerInvocationId,
      providerSubjectId: subject.providerSubjectId,
    })
    .pipe(
      Effect.mapError((cause) =>
        ownerUnavailable(
          'provider_verification_unavailable',
          'Current provider email verification is unavailable',
          cause,
        ),
      ),
    );
  if (!verified) {
    return yield* ownerUnavailable(
      'provider_email_verification_required',
      'This exact Enrollment Attempt requires verified provider email ownership',
    );
  }
  return { ...subject, emailOwnership: 'VERIFIED' as const };
});

const originatorFor = (context: CommerceEnrollmentOwnerEffectContext) =>
  context.attempt.originatorActionInvocationId === undefined
    ? Effect.fail(
        attemptRejected(
          'The Attempt has no recorded original Action invocation',
          context.attempt.portalEnrollmentAttemptId,
        ),
      )
    : Effect.succeed({
        actionInvocationId: context.attempt.originatorActionInvocationId,
        compositionRevision: context.attempt.compositionRevision,
        tenantId: context.attempt.tenantId,
      });

const partyEntry = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  accountLookup: CommercePortalAuthAccountLookup,
  crypto: SecureRandom.SecureRandom['Service'],
): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.party')(function* partyEntryEffect(
    transition: JourneyTransitionSpec,
    context: CommerceEnrollmentOwnerEffectContext,
  ): Effect.fn.Return<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError> {
    // Two independent in-memory derivations from the same durable Attempt; neither reaches a shared
    // downstream resource.
    const registration = Option.isNone(run)
      ? Option.none()
      : yield* run.value(
          { legalEntityId: context.subject.sellingLegalEntityRef.resourceId, tenantId: context.attempt.tenantId },
          (transaction) => readRetailEnrollmentRegistration(transaction, context.attempt.portalEnrollmentAttemptId),
        );
    const { candidate, requestDigest } = yield* Effect.all(
      {
        candidate: partyCandidateFor(context, Option.isSome(registration) ? registration.value.displayName : undefined),
        requestDigest: retailDigestFor(
          {
            partyCandidateDigest: context.subject.partyCandidateDigest,
            sellingLegalEntityRef: context.subject.sellingLegalEntityRef,
            step: 'PARTY_CANDIDATE',
          },
          transition,
          context,
        ),
      },
      { concurrency: 2 },
    );
    const restart = yield* restartContextFor(run, context);
    return registered(
      retailPartyCandidateOwnerEffect({
        candidate,
        compositionRevision: context.attempt.compositionRevision,
        crypto,
        legalEntityId: context.subject.sellingLegalEntityRef.resourceId,
        originator: yield* originatorFor(context),
        requestCorrelation: context.requestCorrelation,
        subject: yield* retailEnrollmentSubject(
          {
            attempt: context.attempt,
            operations: context.operations,
            sellingLegalEntityId: context.subject.sellingLegalEntityRef.resourceId,
          },
          candidate,
          Option.getOrUndefined(restart),
        ).pipe(Effect.mapError(rejectFor(context, 'The Attempt has no proven durable retail subject'))),
        tenantId: context.attempt.tenantId,
        verifiedEvidence: verifiedRetailEnrollmentEvidence(
          {
            attempt: context.attempt,
            operations: context.operations,
            sellingLegalEntityId: context.subject.sellingLegalEntityRef.resourceId,
          },
          candidate,
          accountLookup,
          Option.getOrUndefined(restart),
        ),
      }),
      requestDigest,
    );
  });

const retainResultsEntry = (run: Option.Option<CommerceEnrollmentOwnerTransactionRun>): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.retainResults')(function* retainResults(transition, context) {
    const proof = yield* restartContextFor(run, context);
    if (Option.isNone(proof)) {
      return none;
    }
    if (Option.isNone(run)) {
      return none;
    }
    const requestDigest = yield* retailDigestFor(
      { sellingLegalEntityRef: context.subject.sellingLegalEntityRef, step: 'PORTAL_ACCOUNT' },
      transition,
      context,
    );
    return registered(retailEnrollmentRetainedResultsOwnerEffect(run.value, context.attempt), requestDigest);
  });

const customerDirectoryEntry = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  crypto: SecureRandom.SecureRandom['Service'],
  accountLookup: CommercePortalAuthAccountLookup,
): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.customerDirectory')(
    function* customerDirectoryEntryEffect(transition, context) {
      if (Option.isNone(run) || Option.isNone(context.subject.partyRef)) {
        return none;
      }
      const registration = yield* run.value(
        { legalEntityId: context.subject.sellingLegalEntityRef.resourceId, tenantId: context.attempt.tenantId },
        (transaction) => readRetailEnrollmentRegistration(transaction, context.attempt.portalEnrollmentAttemptId),
      );
      if (Option.isNone(registration)) {
        return none;
      }
      const partyRef = context.subject.partyRef.value;
      const { producer, requestDigest } = yield* Effect.all(
        {
          producer: run.value(
            { legalEntityId: context.subject.sellingLegalEntityRef.resourceId, tenantId: context.attempt.tenantId },
            (transaction) =>
              resolveRetailEnrollmentPartyProducer(
                transaction,
                { legalEntityId: context.subject.sellingLegalEntityRef.resourceId, tenantId: context.attempt.tenantId },
                { attempt: context.attempt, operations: context.operations, partyRef },
              ),
          ),
          requestDigest: retailDigestFor(
            {
              partyRef,
              sellingLegalEntityRef: context.subject.sellingLegalEntityRef,
              step: 'RETAIL_CUSTOMER_DIRECTORY',
            },
            transition,
            context,
          ),
        },
        { concurrency: 1 },
      );
      const candidate = yield* partyCandidateFor({
        ...context,
        attempt: producer.attempt,
        operations: producer.operations,
      });
      return registered(
        retailCustomerDirectoryOwnerEffect({
          compositionRevision: context.attempt.compositionRevision,
          crypto,
          legalEntityId: context.subject.sellingLegalEntityRef.resourceId,
          originalPartyOwnerInvocationId: producer.ownerInvocationId,
          originator: yield* originatorFor(context),
          partyRef,
          registration: registration.value,
          requestCorrelation: context.requestCorrelation,
          subject: yield* retailEnrollmentSubject(
            {
              attempt: producer.attempt,
              operations: producer.operations,
              sellingLegalEntityId: context.subject.sellingLegalEntityRef.resourceId,
            },
            candidate,
            { providerOwnerInvocationId: producer.providerOwnerInvocationId },
          ).pipe(Effect.mapError(rejectFor(context, 'The retained Party producer has no proven retail subject'))),
          tenantId: context.attempt.tenantId,
          verifiedEvidence: verifiedRetailEnrollmentEvidence(
            {
              attempt: producer.attempt,
              operations: producer.operations,
              sellingLegalEntityId: context.subject.sellingLegalEntityRef.resourceId,
            },
            candidate,
            accountLookup,
            { providerOwnerInvocationId: producer.providerOwnerInvocationId },
          ),
        }),
        requestDigest,
      );
    },
  );

/**
 * The governed Action runtime resolves whether one invocation committed, but it republishes no
 * Action result, and an owner verdict about a profile or a binding is a reading of that exact
 * result. Answering "unavailable" keeps the transition indeterminate, and therefore retryable.
 *
 * This stays the answer for a deployment that installed no owner transaction runner: without one
 * there is no way to read the Commerce owner at all, so nothing about the transition can be settled.
 */
const actionResultNotRepublished = (): Effect.Effect<never, CommerceActionCommitResolutionFailed> =>
  Effect.fail(
    new CommerceActionCommitResolutionFailed({
      code: 'commit_resolution_unavailable',
      reason: 'The governed Action runtime republishes no Action result to reconcile this transition against',
    }),
  );

const commitResolutionUnavailable = (reason: string, cause: unknown): CommerceActionCommitResolutionFailed =>
  withCause(
    new CommerceActionCommitResolutionFailed({
      code: 'commit_resolution_unavailable',
      reason: reason.slice(0, 500),
    }),
    cause,
  );

/** Read owner result only after exact native caller-owned command commit is proven. */
const ownerReadFor =
  (run: CommerceEnrollmentOwnerTransactionRun, context: CommerceEnrollmentOwnerEffectContext) =>
  <Value>(
    read: (invoker: EnrollmentAttemptScopedRoutineInvoker) => Effect.Effect<Value, ReadHandlerUnavailable>,
  ): Effect.Effect<Value, CommerceActionCommitResolutionFailed> =>
    run(
      {
        legalEntityId: context.subject.sellingLegalEntityRef.resourceId,
        tenantId: context.attempt.tenantId,
      },
      (invoker) =>
        read(invoker).pipe(
          Effect.mapError((failure) =>
            attemptUnavailable(failure.reason, context.attempt.portalEnrollmentAttemptId, failure),
          ),
        ),
    ).pipe(Effect.mapError((failure) => commitResolutionUnavailable(failure.reason, failure)));

/**
 * The ensure Action's own result, rebuilt from the Retail Customer Profile the owner holds for the
 * Attempt's exact Party. `none` is that ensure never having committed, so the transition reopens
 * for a retry instead of staying stuck.
 */
export const retailCustomerProfileCommitResolutionFor = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  input: RetailCustomerProfileOwnerInput,
  crypto: SecureRandom.SecureRandom['Service'],
  resolveCommand: typeof resolveRetailOwnerCommand = resolveRetailOwnerCommand,
): RetailCustomerProfileOwnerExecutors['commitResolution'] =>
  Option.isNone(run)
    ? actionResultNotRepublished
    : Effect.fn('RetailOwnerEffectRegistry.resolveExactCommand')(function* resolveExactCommand(idempotencyKey) {
        const resolution = yield* resolveCommand(
          {
            compositionRevision: input.compositionRevision,
            legalEntityId: input.sellingLegalEntityRef.resourceId,
            originator: input.originator,
            requestCorrelation: input.requestCorrelation,
            tenantId: input.partyRef.tenantId,
          },
          { actionKey: 'commerce.customer-context.ensure-retail-customer-profile', idempotencyKey },
          crypto,
        ).pipe(
          Effect.mapError((cause) =>
            commitResolutionUnavailable('The exact native Commerce command could not be resolved', cause),
          ),
        );
        if (resolution.state !== 'COMMITTED') {
          return { state: resolution.state };
        }
        return yield* run
          .value(
            { legalEntityId: input.sellingLegalEntityRef.resourceId, tenantId: input.partyRef.tenantId },
            (invoker) =>
              readRetailProfileByParty(invoker, input.partyRef.resourceId).pipe(
                Effect.mapError((failure) => attemptUnavailable(failure.reason, undefined, failure)),
              ),
          )
          .pipe(
            Effect.mapError((failure) => commitResolutionUnavailable(failure.reason, failure)),
            Effect.flatMap((found) =>
              Option.isNone(found)
                ? Effect.fail(
                    commitResolutionUnavailable('The committed command has no retained owner result', resolution),
                  )
                : Effect.succeed({ result: found.value, state: 'COMMITTED' as const }),
            ),
          );
      });

/**
 * The binding Action's own result, rebuilt from the Retail Portal Profile Binding the owner holds
 * for the Attempt's exact profile and enrolling Principal, with the durable authorization state
 * carrying grant completeness. `none` is that binding never having committed.
 */
const bindProfileCommitResolution = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  context: CommerceEnrollmentOwnerEffectContext,
  profileResourceId: string,
  crypto: SecureRandom.SecureRandom['Service'],
  originator: RetailCustomerProfileOwnerInput['originator'],
): RetailPortalBindingOwnerExecutors['commitResolution'] =>
  Option.isNone(run)
    ? actionResultNotRepublished
    : Effect.fn('RetailOwnerEffectRegistry.resolveExactCommand')(function* resolveExactCommand(idempotencyKey) {
        const resolution = yield* resolveRetailOwnerCommand(
          {
            compositionRevision: context.attempt.compositionRevision,
            legalEntityId: context.subject.sellingLegalEntityRef.resourceId,
            originator,
            requestCorrelation: context.requestCorrelation,
            tenantId: context.attempt.tenantId,
          },
          { actionKey: 'commerce.customer-context.bind-retail-portal-profile', idempotencyKey },
          crypto,
        ).pipe(
          Effect.mapError((cause) =>
            commitResolutionUnavailable('The exact native Commerce command could not be resolved', cause),
          ),
        );
        if (resolution.state !== 'COMMITTED') {
          return { state: resolution.state };
        }
        return yield* ownerReadFor(
          run.value,
          context,
        )((invoker) =>
          readRetailPortalBindingForPrincipal(
            invoker,
            {
              legalEntityId: context.subject.sellingLegalEntityRef.resourceId,
              principalId: context.subject.principalRef.resourceId,
              tenantId: context.attempt.tenantId,
            },
            profileResourceId,
          ),
        ).pipe(
          Effect.flatMap((found) =>
            Option.isNone(found)
              ? Effect.fail(
                  commitResolutionUnavailable('The committed command has no retained owner result', resolution),
                )
              : Effect.succeed({ result: found.value, state: 'COMMITTED' as const }),
          ),
        );
      });

const ensureProfileEntry = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  crypto: SecureRandom.SecureRandom['Service'],
): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.ensureProfile')(function* ensureProfileEntryEffect(
    transition: JourneyTransitionSpec,
    context: CommerceEnrollmentOwnerEffectContext,
  ): Effect.fn.Return<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError> {
    const { partyRef } = context.subject;
    const originator = yield* originatorFor(context);
    if (Option.isNone(partyRef)) {
      return none;
    }
    const requestDigest = yield* retailDigestFor(
      {
        partyRef: partyRef.value,
        sellingLegalEntityRef: context.subject.sellingLegalEntityRef,
        step: 'RETAIL_CUSTOMER_PROFILE',
      },
      transition,
      context,
    );
    const input = {
      compositionRevision: context.attempt.compositionRevision,
      effectiveAt: context.attempt.createdAt,
      originator,
      partyRef: partyRef.value,
      requestCorrelation: context.requestCorrelation,
      sellingLegalEntityRef: context.subject.sellingLegalEntityRef,
    };
    return registered(
      retailCustomerProfileOwnerEffect(input, {
        commitResolution: retailCustomerProfileCommitResolutionFor(run, input, crypto),
        ensureProfile: retailCustomerProfileActionExecutor(input, crypto),
      }),
      requestDigest,
    );
  });

const bindProfileEntry = (
  run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
  crypto: SecureRandom.SecureRandom['Service'],
): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.bindProfile')(function* bindProfileEntryEffect(
    transition: JourneyTransitionSpec,
    context: CommerceEnrollmentOwnerEffectContext,
  ): Effect.fn.Return<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError> {
    const { partyRef } = context.subject;
    // The binding attaches to the profile the ensure transition durably recorded; it never names a
    // profile the owner journal has not already proven.
    const { originator, restart } = yield* Effect.all(
      { originator: originatorFor(context), restart: restartContextFor(run, context) },
      { concurrency: 1 },
    );
    const profileResourceId = succeededResultReference(
      context,
      COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY,
      ENSURE_RETAIL_CUSTOMER_PROFILE_TRANSITION_KEY,
    ).pipe(
      Option.orElse(() => (Option.isSome(restart) ? Option.fromNullishOr(restart.value.profileId) : Option.none())),
    );
    if (Option.isNone(partyRef) || Option.isNone(profileResourceId)) {
      return none;
    }
    const profileRef = yield* Schema.decodeEffect(RetailCustomerProfileRefSchema)({
      moduleId: 'commerce.customer-context',
      resourceId: String(profileResourceId.value),
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId: context.attempt.tenantId,
    }).pipe(
      Effect.mapError(rejectFor(context, 'The ensured Retail Customer Profile is not a usable Commerce reference')),
    );
    const requestDigest = yield* retailDigestFor(
      {
        partyRef: partyRef.value,
        principalRef: context.subject.principalRef,
        sellingLegalEntityRef: context.subject.sellingLegalEntityRef,
        step: 'RETAIL_PORTAL_BINDING',
      },
      transition,
      context,
    );
    const input = {
      compositionRevision: context.attempt.compositionRevision,
      effectiveAt: context.attempt.createdAt,
      enrollmentEvidenceRef: String(context.attempt.portalEnrollmentAttemptId),
      originator,
      principalRef: context.subject.principalRef,
      profileRef,
      reason: RETAIL_PORTAL_BINDING_REASON,
      requestCorrelation: context.requestCorrelation,
      sellingLegalEntityRef: context.subject.sellingLegalEntityRef,
    };
    return registered(
      retailPortalBindingOwnerEffect(input, {
        bindProfile: retailPortalBindingActionExecutor(input, crypto),
        commitResolution: bindProfileCommitResolution(
          run,
          context,
          String(profileResourceId.value),
          crypto,
          originator,
        ),
        confirmCurrentBinding: (result) => {
          if (Option.isNone(run)) {
            return Effect.succeed(false);
          }
          const scope = {
            legalEntityId: input.sellingLegalEntityRef.resourceId,
            principalId: input.principalRef.resourceId,
            tenantId: context.attempt.tenantId,
          };
          return ownerReadFor(
            run.value,
            context,
          )((invoker) =>
            retailEnrollmentBindingIsCurrentForPrincipal(invoker, scope, {
              bindingId: result.bindingRef.resourceId,
              enrollmentEvidenceRef: input.enrollmentEvidenceRef,
              profileId: input.profileRef.resourceId,
            }),
          );
        },
      }),
      requestDigest,
    );
  });

/**
 * Reconcile-only: the credential-carrying dispatch belongs to the enrollment start route alone, and
 * so does the Existing-account ownership proof — only the start request holds the caller's portal
 * session. Existing-account verification reconciles through the exact-subject provider lookup;
 * account creation additionally observes, read-only, whether the account correlated to the
 * original owner invocation is verified (OD-4): it never sends, and stays unresolved until the
 * user verifies.
 */
const portalAccountEntry =
  (
    accountLookup: CommercePortalAuthAccountLookup,
    accountCreationReconciliation: CommercePortalAuthAccountCreationReconciliation,
  ): PortalAccountRegistryEntry =>
  (transition, context) =>
    Effect.succeedSome({
      dispatch: Option.none(),
      reconcile: commerceEnrollmentPortalAuthOwnerReconciliationForLookup((reconciliation) =>
        transition.transitionKey === PORTAL_ACCOUNT_CREATION_TRANSITION_KEY
          ? providerAccountCreationObservationFor(
              context.attempt,
              accountCreationReconciliation,
              reconciliation.ownerInvocationId,
            )
          : providerObservationFor(context.attempt, accountLookup, reconciliation.ownerInvocationId),
      ).reconcile,
    });

const COUNTERPARTY_INVITATION_CLAIM_UNAVAILABLE_CODE = 'counterparty_invitation_claim_unavailable';
const COUNTERPARTY_INVITATION_CLAIM_RECONCILIATION_PURPOSE =
  'commerce.portal-enrollment.counterparty-invitation-claim.reconciliation';
/** The outcome code a settled claim carries, byte-identical to the one the claim route records. */
const COUNTERPARTY_INVITATION_CLAIMED_OUTCOME_CODE = 'counterparty_invitation_claimed';
export const COUNTERPARTY_INVITATION_CLAIM_PENDING_OUTCOME_CODE = 'counterparty_invitation_claim_pending';
/**
 * The claim never committed. It is recorded as an ordinary terminal-shaped failure rather than as a
 * pending owner decision, because that is exactly what reopens the transition: the durable claim
 * accepts a new lease over a FAILED operation, so the recipient's next request dispatches its
 * re-presented proof instead of finding the Attempt fenced for ever.
 */
export const COUNTERPARTY_INVITATION_CLAIM_OPEN_OUTCOME_CODE = 'counterparty_invitation_claim_open';
const COUNTERPARTY_INVITATION_CLAIM_OPEN_FAILURE_CODE = 'counterparty_invitation_claim_not_recorded';

const claimUnavailable = (reason: string, cause?: unknown) =>
  ownerUnavailable(COUNTERPARTY_INVITATION_CLAIM_UNAVAILABLE_CODE, reason, cause);

/** Everything the claim reconciliation needs, all of it durable on the Attempt and its subject. */
export interface CounterpartyInvitationClaimReconciliationSubject {
  /** The Principal this Attempt's journey bound; the only claimant its claim may be settled under. */
  readonly boundPrincipalId: string;
  readonly invitationId: string;
  readonly legalEntityId: string;
  readonly portalEnrollmentAttemptId: EnrollmentAttemptSnapshot['portalEnrollmentAttemptId'];
  readonly tenantId: string;
}

type CounterpartyInvitationClaimVerdict =
  | { readonly kind: 'OPEN' }
  | { readonly kind: 'REFUSED'; readonly outcomeCode: string; readonly reason: string }
  | { readonly kind: 'ACCEPTED'; readonly resultReference: string }
  | { readonly kind: 'UNKNOWN'; readonly reason: string };

/** The three lifecycles the claim Action's own transaction can leave an invitation in. */
const CLAIMED_INVITATION_LIFECYCLES: ReadonlySet<string> = new Set(['CLAIMED', 'CLAIMING', 'RECONCILIATION_REQUIRED']);

/**
 * The invitation's own reading of one claim.
 *
 * Redemption never moves the invitation, so a still PENDING invitation is a claim that did not
 * commit. A claim that did commit stamps the claimant and the claim proof in the Action's own
 * transaction — whether its staged grants have finished or not — so those two fields, not the
 * lifecycle a later grant pass moves on, are what identify this Attempt's own claim.
 */
const counterpartyInvitationClaimVerdict = (
  claimability: CounterpartyInvitationClaimability,
  boundPrincipalId: string,
): CounterpartyInvitationClaimVerdict => {
  const { claimedByPrincipalId, claimProofReference, lifecycle } = claimability;
  if (lifecycle === undefined) {
    return {
      kind: 'REFUSED',
      outcomeCode: 'invitation_invalid',
      reason: 'The Counterparty Access invitation this Attempt names no longer exists in its scope',
    };
  }
  if (claimedByPrincipalId !== undefined && claimedByPrincipalId !== boundPrincipalId) {
    return {
      kind: 'REFUSED',
      outcomeCode: 'invitation_claimed_by_other',
      reason: 'The Counterparty Access invitation was claimed by another Principal',
    };
  }
  if (CLAIMED_INVITATION_LIFECYCLES.has(lifecycle)) {
    return claimedByPrincipalId === boundPrincipalId && claimProofReference !== undefined
      ? { kind: 'ACCEPTED', resultReference: claimProofReference }
      : { kind: 'UNKNOWN', reason: 'The Counterparty Access invitation names no claimant for this claim yet' };
  }
  if (lifecycle === 'PENDING') {
    return { kind: 'OPEN' };
  }
  return {
    kind: 'REFUSED',
    outcomeCode: lifecycle === 'REVOKED' ? 'invitation_revoked' : 'invitation_expired',
    reason: 'The Counterparty Access invitation can no longer be claimed',
  };
};

/**
 * Settle one invitation claim by reading the invitation it was made against.
 *
 * The secret itself exists nowhere the server may read, so no caller but the recipient can *make*
 * the claim — but the invitation the claim commits against is durable, and reading it is what
 * separates "the answer was lost after it committed" from "it never committed at all". A claim that
 * committed replays from the invitation's own attestation; one that did not reopens the transition.
 */
type CounterpartyInvitationClaimReconciliationFactory = (
  run: CommerceEnrollmentOwnerTransactionRun,
  subject: CounterpartyInvitationClaimReconciliationSubject,
) => CommerceEnrollmentOwnerEffect['reconcile'];

const decodeInvitationClaimResolution = (draft: OwnerResolutionDraft) =>
  decodeOwnerResolution(
    draft,
    COUNTERPARTY_INVITATION_CLAIM_UNAVAILABLE_CODE,
    'The Counterparty Access invitation reconciliation result is not representable',
  );

const claimabilityFor = (
  run: CommerceEnrollmentOwnerTransactionRun,
  subject: CounterpartyInvitationClaimReconciliationSubject,
) =>
  run({ legalEntityId: subject.legalEntityId, tenantId: subject.tenantId }, (transaction) =>
    readCounterpartyInvitationClaimability(transaction, subject.invitationId).pipe(
      Effect.mapError((failure) => attemptUnavailable(failure.reason, subject.portalEnrollmentAttemptId, failure)),
    ),
  ).pipe(Effect.mapError((failure) => claimUnavailable(failure.reason, failure)));

const originalClaimFor = (
  run: CommerceEnrollmentOwnerTransactionRun,
  subject: CounterpartyInvitationClaimReconciliationSubject,
  input: CommerceEnrollmentOwnerReconciliationInput,
) => {
  const base = { invitationId: subject.invitationId, principalId: subject.boundPrincipalId };
  const identity =
    input.ownerResultReference === undefined ? base : { ...base, expectedAttestation: input.ownerResultReference };
  return run({ legalEntityId: subject.legalEntityId, tenantId: subject.tenantId }, (transaction) =>
    readEnrollmentInvitationClaimCurrent(transaction, subject, identity).pipe(
      Effect.mapError((failure) =>
        attemptUnavailable('The original accepted claim is unavailable', subject.portalEnrollmentAttemptId, failure),
      ),
    ),
  ).pipe(Effect.mapError((failure) => claimUnavailable(failure.reason, failure)));
};

/** Reconciliation reads the retained claim and current owner authority through the bound runner. */
export const counterpartyInvitationClaimReconciliationFactory: Effect.Effect<CounterpartyInvitationClaimReconciliationFactory> =
  Effect.succeed((run, subject) =>
    Effect.fn('CommerceEnrollmentCounterpartyInvitationClaim.reconcile')(function* reconcileInvitationClaim(
      input: CommerceEnrollmentOwnerReconciliationInput,
    ): Effect.fn.Return<ReconcileEnrollmentResolution, CommerceEnrollmentOwnerEffectError> {
      const claimability = yield* claimabilityFor(run, subject);
      const verdict = counterpartyInvitationClaimVerdict(claimability, subject.boundPrincipalId);
      if (verdict.kind === 'UNKNOWN') {
        return yield* claimUnavailable(verdict.reason);
      }
      const reconciliationRef = retailSelfEnrollmentEvidenceReference([
        COUNTERPARTY_INVITATION_CLAIM_RECONCILIATION_PURPOSE,
        subject.tenantId,
        String(subject.portalEnrollmentAttemptId),
        CLAIM_COUNTERPARTY_ACCESS_INVITATION_TRANSITION_KEY,
      ]);
      if (verdict.kind === 'ACCEPTED') {
        const accepted = yield* originalClaimFor(run, subject, input);
        if (Option.isNone(accepted)) {
          return yield* claimUnavailable('The invitation names no exact original accepted claim');
        }
        if (!accepted.value.current) {
          return yield* decodeInvitationClaimResolution({
            actorPrincipalId: input.actorPrincipalId,
            failureCode: OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
            failureReason: 'The accepted invitation claim does not yet prove every Current Permission',
            nextState: 'RECONCILIATION_REQUIRED',
            outcomeCode: COUNTERPARTY_INVITATION_CLAIM_PENDING_OUTCOME_CODE,
            reconciliationRef,
            resultReference: accepted.value.attestationReference,
            status: 'FAILED',
          });
        }
        return yield* decodeInvitationClaimResolution({
          actorPrincipalId: input.actorPrincipalId,
          outcomeCode: COUNTERPARTY_INVITATION_CLAIMED_OUTCOME_CODE,
          reconciliationRef,
          resultReference: accepted.value.attestationReference,
          status: 'SUCCEEDED',
        });
      }
      if (verdict.kind === 'OPEN') {
        return yield* decodeInvitationClaimResolution({
          actorPrincipalId: input.actorPrincipalId,
          failureCode: COUNTERPARTY_INVITATION_CLAIM_OPEN_FAILURE_CODE,
          failureReason: 'The invitation is still unclaimed, so this claim never committed',
          outcomeCode: COUNTERPARTY_INVITATION_CLAIM_OPEN_OUTCOME_CODE,
          reconciliationRef,
          status: 'FAILED',
        });
      }
      return yield* decodeInvitationClaimResolution({
        actorPrincipalId: input.actorPrincipalId,
        failureCode: 'owner_rejected',
        failureReason: verdict.reason,
        outcomeCode: verdict.outcomeCode,
        reconciliationRef,
        status: 'FAILED',
      });
    }),
  );

export const counterpartyInvitationClaimReconciliationFor = Effect.fn(
  'CommerceEnrollmentCounterpartyInvitationClaim.make',
)(function* makeCounterpartyInvitationClaimReconciliation(
  run: CommerceEnrollmentOwnerTransactionRun,
  subject: CounterpartyInvitationClaimReconciliationSubject,
) {
  const factory = yield* counterpartyInvitationClaimReconciliationFactory;
  return factory(run, subject);
});

/**
 * Reconcile-only: the invitation's one-time secret was delivered to the recipient and exists
 * nowhere the server may read, so no continuation pass and no sweep may dispatch this transition —
 * `dispatch: none` is what stops one from trying.
 *
 * Its reconciliation still settles, because the invitation is durable even though the secret is
 * not: a claim whose answer never arrived is resolved by reading the invitation, and only an
 * Attempt with no invitation to read, or a deployment with no owner transaction runner, is left
 * with nothing to answer from.
 */
const invitationClaimEntry =
  (
    run: Option.Option<CommerceEnrollmentOwnerTransactionRun>,
    factory: CounterpartyInvitationClaimReconciliationFactory,
  ): RegistryEntry =>
  (_transition, context) => {
    const { invitationId, targetLegalEntityId } = context.attempt;
    if (Option.isNone(run) || invitationId === undefined || targetLegalEntityId === undefined) {
      return Effect.succeedSome({
        dispatch: Option.none(),
        reconcile: () =>
          Effect.fail(
            claimUnavailable('Only the invitation recipient can settle a Counterparty Access invitation claim'),
          ),
      });
    }
    return Effect.succeedSome({
      dispatch: Option.none(),
      reconcile: factory(run.value, {
        boundPrincipalId: context.subject.principalRef.resourceId,
        invitationId: String(invitationId),
        legalEntityId: String(targetLegalEntityId),
        portalEnrollmentAttemptId: context.attempt.portalEnrollmentAttemptId,
        tenantId: String(context.attempt.tenantId),
      }),
    });
  };

interface CoreIdentitySeam {
  readonly client: ExternalIdentityClientPort;
  readonly clientOptions: (
    context: CommerceEnrollmentOwnerEffectContext,
  ) => Effect.Effect<ExternalIdentityClientOptions, CommerceTenantWorkloadCredentialUnavailable>;
}

const coreAuthenticationRef = (context: CommerceEnrollmentOwnerEffectContext) => {
  const provider = context.operations.find(
    (operation) =>
      operation.ownerModuleKey === PORTAL_AUTH_OWNER_MODULE_KEY &&
      operation.transitionKey ===
        (context.attempt.journey === 'EXISTING_ACCOUNT'
          ? PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY
          : PORTAL_ACCOUNT_CREATION_TRANSITION_KEY) &&
      operation.status === 'SUCCEEDED',
  );
  return provider === undefined
    ? Effect.fail(
        attemptRejected(
          'The enrollment binding has no original provider proof',
          context.attempt.portalEnrollmentAttemptId,
        ),
      )
    : Schema.encodeUnknownEffect(CommerceEnrollmentAuthenticationReferenceJsonSchema)({
        enrollmentAttemptId: context.attempt.portalEnrollmentAttemptId,
        kind: 'commerce-enrollment-binding.v1',
        providerOwnerOperationId: provider.portalEnrollmentOwnerOperationId,
        sellingLegalEntityId: context.subject.sellingLegalEntityRef.resourceId,
      }).pipe(Effect.mapError(rejectFor(context, 'The enrollment binding reference is invalid')));
};

const coreIdentityDigest = (
  context: CommerceEnrollmentOwnerEffectContext,
  transition: JourneyTransitionSpec,
  accountSubject: NonNullable<EnrollmentAttemptSnapshot['accountSubject']>,
): Effect.Effect<EnrollmentDigest, CommerceEnrollmentAttemptError> =>
  existingAccountRequestDigest({
    journey: 'EXISTING_ACCOUNT',
    ownerModuleKey: transition.ownerModuleKey,
    portalEnrollmentAttemptId: context.attempt.portalEnrollmentAttemptId,
    subject: { accountSubject, targetTenantId: context.attempt.tenantId },
    transitionKey: transition.transitionKey,
  }).pipe(
    Effect.mapError(
      rejectFor(context, 'The Core identity request digest could not be derived for this Attempt subject'),
    ),
  );

/**
 * Both Core identity transitions reconcile through one exact Core read, so a lost reserve or
 * activate response is resolved by reading Core rather than by reserving or activating a second
 * time. What counts as proof differs per transition, so each entry supplies its own predicate.
 */
const coreIdentityEffect = (
  seam: CoreIdentitySeam,
  context: CommerceEnrollmentOwnerEffectContext,
  transition: JourneyTransitionSpec,
  makeDispatchRequest: Parameters<typeof commerceEnrollmentCoreIdentityOwnerEffectFor>[0]['makeDispatchRequest'],
  readRequest: ReadPrincipalBindingRequest,
  readResultIsOriginal: NonNullable<CommerceEnrollmentCoreIdentityOwnerEffectOptions['readResultIsOriginal']>,
): CommerceEnrollmentOwnerEffect =>
  commerceEnrollmentCoreIdentityOwnerEffectFor({
    client: seam.client,
    clientOptions: () =>
      seam.clientOptions(context).pipe(
        Effect.mapError((cause) =>
          withCause(
            new CommerceEnrollmentOwnerEffectUnavailable({
              code: 'core_identity_tenant_unconfigured',
              reason: 'No Core identity credential is configured for this Tenant',
            }),
            cause,
          ),
        ),
      ),
    interpretReadResult: (input, result) =>
      decodeOwnerResolution(
        {
          actorPrincipalId: input.actorPrincipalId,
          outcomeCode:
            transition.transitionKey === RESERVE_PRINCIPAL_BINDING_TRANSITION_KEY
              ? 'core_binding_existing'
              : 'core_binding_activated',
          reconciliationRef: retailSelfEnrollmentEvidenceReference([
            CORE_BINDING_RECONCILIATION_PURPOSE,
            context.attempt.tenantId,
            context.attempt.portalEnrollmentAttemptId,
            transition.transitionKey,
          ]),
          resultReference: result.authBindingId,
          status: 'SUCCEEDED',
        },
        'core_identity_unavailable',
        'The Core identity reconciliation result is not representable',
      ),
    makeDispatchRequest,
    makeReconciliationRequest: () => readRequest,
    readResultIsOriginal,
  });

/**
 * Activation's proof is the binding's own activation provenance, not an invocation id: Core
 * populates the read result's `originalInvocationId` from the *reservation* that created the
 * binding and publishes no reference for the activation that followed, so comparing it against the
 * activation's invocation reports every lost activation response as unavailable and leaves the
 * Attempt stuck. The exact reserved binding, in the namespace the Attempt's subject names, standing
 * `active` is that activation having committed — whichever invocation carried it.
 */
const activationCommittedFor =
  (
    authBindingId: EnrollmentResourceId,
    accountSubject: NonNullable<EnrollmentAttemptSnapshot['accountSubject']>,
  ): NonNullable<Parameters<typeof commerceEnrollmentCoreIdentityOwnerEffectFor>[0]['readResultIsOriginal']> =>
  (_input, result) =>
    result.bindingStatus === 'active' &&
    result.authBindingId === String(authBindingId) &&
    String(result.authenticationNamespaceId) === String(accountSubject.authenticationNamespaceId);

const coreReserveEntry = (seam: CoreIdentitySeam): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.coreReserve')(function* coreReserveEntryEffect(
    transition: JourneyTransitionSpec,
    context: CommerceEnrollmentOwnerEffectContext,
  ): Effect.fn.Return<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError> {
    const { accountSubject } = context.attempt;
    if (accountSubject === undefined) {
      return none;
    }
    const authenticationRef = yield* coreAuthenticationRef(context);
    const { readRequest, request, requestDigest } = yield* Effect.all(
      {
        // Reserve has no binding identifier of its own yet, so its reconciliation is the exact
        // subject read Core's exact-subject storage invariant makes unambiguous.
        readRequest: Schema.decodeEffect(ReadPrincipalBindingPayloadSchema)({
          authenticationNamespaceId: accountSubject.authenticationNamespaceId,
          lookup: 'subject',
          providerSubjectId: accountSubject.providerSubjectId,
          subjectType: accountSubject.subjectType,
        }).pipe(
          Effect.mapError(
            rejectFor(context, 'The Attempt provider subject could not be encoded for the Core reconciliation read'),
          ),
        ),
        request: existingAccountCoreIdentityReserveRequest({
          accountSubject,
          authenticationRef,
          compositionRevision: context.attempt.compositionRevision,
        }).pipe(
          Effect.mapError(
            rejectFor(
              context,
              'The Core Principal Auth Binding reservation could not be built for this Attempt subject',
            ),
          ),
        ),
        requestDigest: coreIdentityDigest(context, transition, accountSubject),
      },
      { concurrency: 3 },
    );
    // Preparation already established the verified account's binding. Core's creator invocation
    // therefore cannot identify the later, idempotent EXISTING response. The driver checks the
    // journal identity; reproduce its intent and confirm the same active Principal by exact subject.
    const { attempt, subject } = context;
    return registered(
      coreIdentityEffect(
        seam,
        context,
        transition,
        () => ({ operation: 'reserve', payload: request }),
        readRequest,
        (input, result) =>
          attempt.journey === 'EXISTING_ACCOUNT' &&
          input.requestDigest === requestDigest &&
          input.actorPrincipalId === attempt.createdByPrincipalId &&
          input.portalEnrollmentAttemptId === attempt.portalEnrollmentAttemptId &&
          subject.portalEnrollmentAttemptId === attempt.portalEnrollmentAttemptId &&
          input.tenantId === attempt.tenantId &&
          subject.principalRef.tenantId === attempt.tenantId &&
          result.bindingStatus === 'active' &&
          result.principalStatus === 'active' &&
          result.tenantStatus === 'active' &&
          result.principalId === subject.principalRef.resourceId &&
          String(result.authenticationNamespaceId) === String(accountSubject.authenticationNamespaceId) &&
          (input.ownerResultReference === undefined || result.authBindingId === String(input.ownerResultReference)),
      ),
      requestDigest,
    );
  });

const coreActivateEntry = (seam: CoreIdentitySeam): RegistryEntry =>
  Effect.fn('CommerceEnrollmentOwnerEffectRegistry.coreActivate')(function* coreActivateEntryEffect(
    transition: JourneyTransitionSpec,
    context: CommerceEnrollmentOwnerEffectContext,
  ): Effect.fn.Return<Option.Option<CommerceEnrollmentRegisteredOwnerEffect>, CommerceEnrollmentAttemptError> {
    const { accountSubject } = context.attempt;
    const reserved = succeededResultReference(
      context,
      CORE_IDENTITY_OWNER_MODULE_KEY,
      RESERVE_PRINCIPAL_BINDING_TRANSITION_KEY,
    );
    if (accountSubject === undefined || Option.isNone(reserved)) {
      return none;
    }
    const { clientOptions, readRequest } = yield* Effect.all(
      {
        clientOptions: seam
          .clientOptions(context)
          .pipe(
            Effect.mapError((cause) =>
              attemptUnavailable(
                'No Core identity credential is configured for this Tenant',
                context.attempt.portalEnrollmentAttemptId,
                cause,
              ),
            ),
          ),
        readRequest: existingAccountCoreIdentityReadByBindingRequest(reserved.value).pipe(
          Effect.mapError(rejectFor(context, 'The reserved Core Principal Auth Binding reference is unusable')),
        ),
      },
      { concurrency: 2 },
    );
    // Activation is a compare-and-set on the binding revision and only Core knows it. This read is
    // an owner read outside every Attempt transaction, exactly as the dispatch that follows it is.
    const binding = yield* seam.client
      .readPrincipalBinding(readRequest, clientOptions)
      .pipe(
        Effect.mapError((cause) =>
          attemptUnavailable(
            'The reserved Core Principal Auth Binding could not be read before activation',
            context.attempt.portalEnrollmentAttemptId,
            cause,
          ),
        ),
      );
    if (binding.outcome !== 'FOUND') {
      return none;
    }
    const authenticationRef = yield* coreAuthenticationRef(context);
    const { request, requestDigest } = yield* Effect.all(
      {
        request: existingAccountCoreIdentityActivateRequest({
          authBindingId: reserved.value,
          authenticationRef,
          compositionRevision: context.attempt.compositionRevision,
          expectedRevision: binding.bindingRevision,
        }).pipe(
          Effect.mapError(
            rejectFor(context, 'The Core Principal Auth Binding activation could not be built for this Attempt'),
          ),
        ),
        requestDigest: coreIdentityDigest(context, transition, accountSubject),
      },
      { concurrency: 2 },
    );
    return registered(
      coreIdentityEffect(
        seam,
        context,
        transition,
        () => ({ operation: 'activate', payload: request }),
        readRequest,
        activationCommittedFor(reserved.value, accountSubject),
      ),
      requestDigest,
    );
  });

export const CommerceEnrollmentOwnerEffectRegistryLive = Layer.effect(
  CommerceEnrollmentOwnerEffectRegistry,
  Effect.gen(function* makeCommerceEnrollmentOwnerEffectRegistry() {
    const accountLookup = yield* CommercePortalAuthAccountLookupService;
    const claimReconciliationFactory = yield* counterpartyInvitationClaimReconciliationFactory;
    const accountCreationReconciliation = yield* CommercePortalAuthAccountCreationReconciliationService;
    const client = yield* ExternalIdentityClient;
    const crypto = yield* SecureRandom.SecureRandom;
    const configuration = yield* CommerceCoreIdentityClientConfig;
    /**
     * Optional on purpose: the two Commerce-owned transitions reconcile by reading the Commerce
     * owner, and a composition that installs no owner transaction runner — the fail-closed and
     * preparation-only wirings — keeps the old refusal rather than gaining a new hard requirement.
     */
    const ownerTransactionRun = (yield* Effect.serviceOption(CommerceEnrollmentOwnerTransactionRunner)).pipe(
      Option.map((runner) => runner.run),
    );
    const core: CoreIdentitySeam = {
      client,
      clientOptions: (context) =>
        commerceCoreIdentityClientOptions(
          configuration,
          context.attempt.tenantId,
          `commerce-enrollment-continuation:${context.attempt.portalEnrollmentAttemptId}`,
        ),
    };
    const portalAccount = portalAccountEntry(accountLookup, accountCreationReconciliation);
    const entries: ReadonlyMap<string, RegistryEntry> = new Map([
      [
        registryKey(COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY, RETAIN_RETAIL_RESULTS_TRANSITION),
        retainResultsEntry(ownerTransactionRun),
      ],
      [
        registryKey(PARTY_REGISTRY_OWNER_MODULE_KEY, PARTY_CANDIDATE_SUBMISSION_TRANSITION_KEY),
        partyEntry(ownerTransactionRun, accountLookup, crypto),
      ],
      [
        registryKey(PARTY_REGISTRY_OWNER_MODULE_KEY, RETAIL_CUSTOMER_DIRECTORY_TRANSITION_KEY),
        customerDirectoryEntry(ownerTransactionRun, crypto, accountLookup),
      ],
      [
        registryKey(COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY, ENSURE_RETAIL_CUSTOMER_PROFILE_TRANSITION_KEY),
        ensureProfileEntry(ownerTransactionRun, crypto),
      ],
      [
        registryKey(COMMERCE_CUSTOMER_CONTEXT_OWNER_MODULE_KEY, BIND_RETAIL_PORTAL_PROFILE_TRANSITION_KEY),
        bindProfileEntry(ownerTransactionRun, crypto),
      ],
      [
        registryKey(COUNTERPARTY_ACCESS_OWNER_MODULE_KEY, CLAIM_COUNTERPARTY_ACCESS_INVITATION_TRANSITION_KEY),
        invitationClaimEntry(ownerTransactionRun, claimReconciliationFactory),
      ],
      [registryKey(CORE_IDENTITY_OWNER_MODULE_KEY, RESERVE_PRINCIPAL_BINDING_TRANSITION_KEY), coreReserveEntry(core)],
      [registryKey(CORE_IDENTITY_OWNER_MODULE_KEY, ACTIVATE_PRINCIPAL_BINDING_TRANSITION_KEY), coreActivateEntry(core)],
    ]);
    return {
      resolve: (transition, context) => {
        const key = registryKey(transition.ownerModuleKey, transition.transitionKey);
        if (
          key === registryKey(PORTAL_AUTH_OWNER_MODULE_KEY, PORTAL_ACCOUNT_CREATION_TRANSITION_KEY) ||
          key === registryKey(PORTAL_AUTH_OWNER_MODULE_KEY, PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY)
        ) {
          return portalAccount(transition, context);
        }
        const { subject } = context;
        if (subject === undefined) {
          return Effect.succeed(none);
        }
        const entry = entries.get(key);
        if (entry === undefined) {
          return Effect.succeed(none);
        }
        const ownerContext = { ...context, subject };
        const resolved = entry(transition, ownerContext);
        return transition.ownerModuleKey === PARTY_REGISTRY_OWNER_MODULE_KEY
          ? originatorFor(ownerContext).pipe(Effect.andThen(resolved))
          : resolved;
      },
      verificationRequired: (context) => retailEnrollmentVerificationRequired(context, accountLookup),
    };
  }),
);
