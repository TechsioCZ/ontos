import type { AuthBindingIdSchema, BindingRevisionSchema } from '@app/core-runtime/auth/external-identity-contracts';
import {
  AuthenticationNamespaceIdSchema,
  ReadPrincipalBindingPayloadSchema,
} from '@app/core-runtime/auth/external-identity-contracts';
import { ExternalIdentityClient } from '@app/shared-contracts/server/external-identity-client';
import type {
  ExternalIdentityClientError,
  ExternalIdentityClientOptions,
  ExternalIdentityClientPort,
} from '@app/shared-contracts/server/external-identity-client';
import { Context, Effect, Layer, Option, Result, Schema } from 'effect';

import type { CommerceTenantWorkloadCredentialUnavailable } from '../../../api/tenant-workload-credentials.ts';
import {
  CommerceCoreIdentityClientConfig,
  commerceCoreIdentityClientOptions,
} from '../../../api/portal-auth/provider/core-identity-client-config.ts';
import { SellingLegalEntityRefSchema } from '../../../shared/domain/profile-contracts.ts';
import { CommerceEnrollmentAuthenticationReferenceJsonSchema } from '../../../shared/portal-auth-enrollment-reference.ts';
import { retailRestartIdentity } from '../journeys/retail-enrollment-restart.ts';
import { PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY } from '../journeys/existing-account.ts';
import { PORTAL_ACCOUNT_CREATION_TRANSITION_KEY, PORTAL_AUTH_OWNER_MODULE_KEY } from './prepared-owner-authority.ts';
import {
  EnrollmentModuleKeySchema,
  EnrollmentTransitionKeySchema,
  ReadEnrollmentOwnerOperationInputSchema,
  isEnrollmentAttemptTerminal,
} from '../../../shared/enrollment-contracts.ts';
import type { EnrollmentAttemptSnapshot, ReadEnrollmentAttemptInput } from '../../../shared/enrollment-contracts.ts';
import { RetailPortalPrincipalRefSchema } from '../../../shared/resources/retail-portal-profile-binding.ts';
import { attemptRejected, attemptUnavailable } from '../attempts/errors.ts';
import type { CommerceEnrollmentAttemptError } from '../attempts/errors.ts';
import {
  PARTY_CANDIDATE_SUBMISSION_TRANSITION_KEY,
  PARTY_REGISTRY_OWNER_MODULE_KEY,
  retailPartyCandidateDigest,
  retailPartyRefFor,
  retailSelfEnrollmentEvidenceReference,
} from '../journeys/retail-self-enrollment-contracts.ts';
import type { RetailSelfEnrollmentPreparationSubject } from '../journeys/retail-self-enrollment-preparation.ts';
import type { CommerceEnrollmentOwnerAttemptStore } from './owner-transition-driver.ts';
import {
  CommerceEnrollmentOwnerTransactionRunner,
  commerceEnrollmentOwnerAttemptStoreForRun,
} from './owner-transition-production.ts';

/**
 * The journey subject for one durable Enrollment Attempt. Every field is recovered from state that
 * already survives a crash, so a re-run after an INDETERMINATE outcome reconciles onto the refs the
 * first run established instead of creating a second Party or a second Principal: Core's
 * exact-subject storage invariant makes the binding read idempotent, and every derived key comes
 * from the Attempt identity, so even a request lost in flight converges on the same binding.
 */

const PRINCIPAL_MODULE_ID = 'core.identity';
const LEGAL_ENTITY_RESOURCE_TYPE = 'core.identity.legal-entity';
const PRINCIPAL_RESOURCE_TYPE = 'core.identity.principal';

/** Namespaces the derived references below so two purposes can never collide on one Attempt. */
const CORE_BINDING_RESERVE_PURPOSE = 'commerce.portal-enrollment.core-binding.reserve';
const CORE_BINDING_ACTIVATE_PURPOSE = 'commerce.portal-enrollment.core-binding.activate';
const PARTY_CANDIDATE_DIGEST_PURPOSE = 'commerce.portal-enrollment.party-candidate';

export interface CommerceEnrollmentPreparationSubjectResolverService {
  /**
   * The subject for this Attempt, or a typed Attempt failure. A retryable failure means the subject
   * is not knowable yet (the account transition has not committed, or Core is unreachable); a
   * non-retryable one means this Attempt can never carry a Retail journey subject.
   */
  readonly resolve: CommerceEnrollmentPreparationSubjectResolve;
}

/**
 * The resolution itself, as a plain function. An owner preparation port has no requirements channel
 * of its own, so it receives this rather than the service: the port can then be built once at
 * composition time from a service the root already yielded.
 */
export type CommerceEnrollmentPreparationSubjectResolve = (
  input: ReadEnrollmentAttemptInput,
  mode?: 'establish' | 'observe',
) => Effect.Effect<RetailSelfEnrollmentPreparationSubject, CommerceEnrollmentAttemptError>;

export class CommerceEnrollmentPreparationSubjectResolver extends Context.Service<
  CommerceEnrollmentPreparationSubjectResolver,
  CommerceEnrollmentPreparationSubjectResolverService
>()(
  '@app/commerce-customer-context/enrollment/orchestration/preparation-subject/CommerceEnrollmentPreparationSubjectResolver',
) {}

const unavailable = (
  attempt: EnrollmentAttemptSnapshot,
  reason: string,
  cause?: unknown,
): CommerceEnrollmentAttemptError => attemptUnavailable(reason, attempt.portalEnrollmentAttemptId, cause);

const rejected = (
  attempt: EnrollmentAttemptSnapshot,
  reason: string,
  cause?: unknown,
): CommerceEnrollmentAttemptError => attemptRejected(reason, attempt.portalEnrollmentAttemptId, cause);

/**
 * A Core transport failure is retryable unless Core itself refused the request. A 4xx that is not a
 * throttle is a decision about this subject, so treating it as retryable would loop forever.
 */
const CoreStatusCarrierSchema = Schema.Struct({ status: Schema.Finite });
const CoreProblemSchema = Schema.Struct({
  detail: Schema.String,
  refusal: Schema.optionalKey(Schema.String),
  status: Schema.Finite,
});
const isCoreDecision = (cause: ExternalIdentityClientError): boolean => {
  if (!Schema.is(CoreStatusCarrierSchema)(cause)) {
    return false;
  }
  const { status } = cause;
  return status >= 400 && status < 500 && status !== 429;
};

/**
 * Core's own words for a refusal: its status, whether it refused the calling workload (the Commerce credential or its
 * deployment grant, never the customer) and its fixed problem detail. They travel in the reason, so the failed
 * Attempt and the log name the cause instead of a bare `attempt_invalid`.
 */
const coreAnswer = (cause: ExternalIdentityClientError): string => {
  if (!Schema.is(CoreProblemSchema)(cause)) {
    return '';
  }
  const refusedWorkload = cause.refusal === 'workload' ? ', the Commerce workload was refused' : '';
  return ` (Core answered ${cause.status}${refusedWorkload}: ${cause.detail})`;
};

const coreFailure =
  (attempt: EnrollmentAttemptSnapshot, reason: string) =>
  (cause: ExternalIdentityClientError): CommerceEnrollmentAttemptError =>
    isCoreDecision(cause)
      ? rejected(attempt, `${reason}${coreAnswer(cause)}`, cause)
      : unavailable(attempt, reason, cause);

/** Deterministic, non-secret reference derived from the Attempt's own durable identity. */
const attemptReference = (purpose: string, attempt: EnrollmentAttemptSnapshot): string =>
  retailSelfEnrollmentEvidenceReference([purpose, attempt.tenantId, attempt.portalEnrollmentAttemptId]);

const sellingLegalEntityRefFor = (
  attempt: EnrollmentAttemptSnapshot,
): Effect.Effect<RetailSelfEnrollmentPreparationSubject['sellingLegalEntityRef'], CommerceEnrollmentAttemptError> => {
  const { targetLegalEntityId } = attempt;
  if (targetLegalEntityId === undefined) {
    return Effect.fail(rejected(attempt, 'The Enrollment Attempt names no selling Legal Entity to enroll into'));
  }
  return Schema.decodeEffect(SellingLegalEntityRefSchema)({
    moduleId: PRINCIPAL_MODULE_ID,
    resourceId: targetLegalEntityId,
    resourceType: LEGAL_ENTITY_RESOURCE_TYPE,
    tenantId: attempt.tenantId,
  }).pipe(
    Effect.mapError((cause) =>
      rejected(attempt, 'The Attempt selling Legal Entity is not a usable Commerce reference', cause),
    ),
  );
};

/** Journey-owned literals, decoded once at load rather than on every subject resolution. */
const PARTY_TRANSITION_IDENTITY = {
  ownerModuleKey: Result.getOrThrow(Schema.decodeResult(EnrollmentModuleKeySchema)(PARTY_REGISTRY_OWNER_MODULE_KEY)),
  transitionKey: Result.getOrThrow(
    Schema.decodeResult(EnrollmentTransitionKeySchema)(PARTY_CANDIDATE_SUBMISSION_TRANSITION_KEY),
  ),
} as const;

/**
 * The Party the durable owner journal already names. An absent or unsuccessful transition is
 * `none` rather than a failure: the journey is simply not past its Party step yet, and the
 * preparation port answers `not_applicable` for the steps that need an exact Party.
 */
const partyRefFor = Effect.fn('CommerceEnrollmentPreparationSubjectResolver.partyRef')(function* partyRefForEffect(
  store: CommerceEnrollmentOwnerAttemptStore,
  attempt: EnrollmentAttemptSnapshot,
  depth = 0,
): Effect.fn.Return<RetailSelfEnrollmentPreparationSubject['partyRef'], CommerceEnrollmentAttemptError> {
  const operation = yield* store
    .readOwnerOperation({
      ownerModuleKey: PARTY_TRANSITION_IDENTITY.ownerModuleKey,
      portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
      tenantId: attempt.tenantId,
      transitionKey: PARTY_TRANSITION_IDENTITY.transitionKey,
    })
    .pipe(
      Effect.asSome,
      Effect.catchTag('CommerceEnrollmentAttemptNotFound', () => Effect.succeedNone),
    );
  if (Option.isNone(operation)) {
    const restart = retailRestartIdentity(attempt);
    if (Option.isNone(restart) || ![1, 3, 7].includes(restart.value.retainedMask) || depth >= 32) {
      return Option.none();
    }
    const identity = yield* Schema.decodeUnknownEffect(ReadEnrollmentOwnerOperationInputSchema)({
      ...PARTY_TRANSITION_IDENTITY,
      portalEnrollmentAttemptId: restart.value.sourceAttemptId,
      tenantId: attempt.tenantId,
    }).pipe(Effect.mapError((cause) => rejected(attempt, 'The predecessor identity is invalid', cause)));
    const source = yield* store.read({
      portalEnrollmentAttemptId: identity.portalEnrollmentAttemptId,
      tenantId: identity.tenantId,
    });
    if (
      source.state !== 'FAILED' ||
      source.createdByPrincipalId !== attempt.createdByPrincipalId ||
      source.targetLegalEntityId !== attempt.targetLegalEntityId ||
      source.accountSubject?.providerSubjectId !== attempt.accountSubject?.providerSubjectId ||
      source.accountSubject?.authenticationNamespaceId !== attempt.accountSubject?.authenticationNamespaceId
    ) {
      return Option.none();
    }
    return yield* partyRefFor(store, source, depth + 1);
  }
  const { resultReference, status } = operation.value;
  if (
    status !== 'SUCCEEDED' ||
    resultReference === undefined ||
    operation.value.actorPrincipalId !== attempt.createdByPrincipalId
  ) {
    return Option.none();
  }
  return Option.some(retailPartyRefFor(attempt.tenantId, resultReference));
});

interface CoreBindingIdentity {
  readonly authBindingId: typeof AuthBindingIdSchema.Type;
  readonly bindingRevision: typeof BindingRevisionSchema.Type;
  readonly bindingStatus: 'active' | 'disabled' | 'pending' | 'revoked';
  readonly principalId: string;
}

interface CoreCall {
  readonly attempt: EnrollmentAttemptSnapshot;
  readonly authenticationRef: string;
  readonly client: ExternalIdentityClientPort;
  readonly mode: 'establish' | 'observe';
  readonly options: ExternalIdentityClientOptions;
}

/**
 * Activate the binding this Attempt reserved. The idempotency key is derived from the Attempt, so
 * an activation whose response was lost is replayed by Core rather than repeated.
 */
const activateBinding = Effect.fn('CommerceEnrollmentPreparationSubjectResolver.activateBinding')(
  function* activateBindingEffect(
    call: CoreCall,
    binding: CoreBindingIdentity,
  ): Effect.fn.Return<string, CommerceEnrollmentAttemptError> {
    const result = yield* call.client
      .activatePrincipalBinding(
        {
          activation: { authBindingId: binding.authBindingId, expectedRevision: binding.bindingRevision },
          authenticationRef: call.authenticationRef,
          compositionRevision: call.attempt.compositionRevision,
        },
        {
          ...call.options,
          idempotencyKey: attemptReference(CORE_BINDING_ACTIVATE_PURPOSE, call.attempt),
        },
      )
      .pipe(
        Effect.mapError(
          coreFailure(call.attempt, 'The Core Principal Auth Binding for this Attempt could not be activated'),
        ),
      );
    return result.principalId;
  },
);

const principalFromBinding = (
  call: CoreCall,
  binding: CoreBindingIdentity,
): Effect.Effect<string, CommerceEnrollmentAttemptError> => {
  if (binding.bindingStatus === 'active') {
    return Effect.succeed(binding.principalId);
  }
  if (binding.bindingStatus === 'pending') {
    return activateBinding(call, binding);
  }
  // A disabled or revoked binding is a Core decision about this subject; enrolling over it would
  // resurrect an identity an operator deliberately withdrew.
  return Effect.fail(
    rejected(call.attempt, 'The retained Core Principal Auth Binding for this Attempt subject is not current'),
  );
};

const reserveBinding = Effect.fn('CommerceEnrollmentPreparationSubjectResolver.reserveBinding')(
  function* reserveBindingEffect(
    call: CoreCall,
    accountSubject: NonNullable<EnrollmentAttemptSnapshot['accountSubject']>,
  ): Effect.fn.Return<string, CommerceEnrollmentAttemptError> {
    const authenticationNamespaceId = yield* Schema.decodeEffect(AuthenticationNamespaceIdSchema)(
      accountSubject.authenticationNamespaceId,
    ).pipe(
      Effect.mapError((cause) =>
        rejected(
          call.attempt,
          'The Attempt authentication namespace could not be represented for Core identity',
          cause,
        ),
      ),
    );
    const result = yield* call.client
      .reservePrincipalBinding(
        {
          // The reservation names only the exact provider subject; no credential, display name or
          // provider payload of any kind reaches Core from this path.
          authenticationRef: call.authenticationRef,
          compositionRevision: call.attempt.compositionRevision,
          reservation: {
            authenticationNamespaceId,
            providerSubjectId: accountSubject.providerSubjectId,
            subjectType: accountSubject.subjectType,
          },
        },
        {
          ...call.options,
          idempotencyKey: attemptReference(CORE_BINDING_RESERVE_PURPOSE, call.attempt),
        },
      )
      .pipe(
        Effect.mapError(
          coreFailure(call.attempt, 'The Core Principal Auth Binding for this Attempt could not be reserved'),
        ),
      );
    return yield* principalFromBinding(call, result);
  },
);

const principalIdFor = Effect.fn('CommerceEnrollmentPreparationSubjectResolver.principalId')(
  function* principalIdForEffect(call: CoreCall): Effect.fn.Return<string, CommerceEnrollmentAttemptError> {
    const { accountSubject } = call.attempt;
    if (accountSubject === undefined) {
      // The provider account transition has not committed a subject yet, so there is nothing to
      // bind. This is the ordinary state of a just-started Attempt, not a broken one.
      return yield* unavailable(
        call.attempt,
        'The Enrollment Attempt has not recorded a provider account subject to bind a Principal to',
      );
    }
    const payload = yield* Schema.decodeEffect(ReadPrincipalBindingPayloadSchema)({
      authenticationNamespaceId: accountSubject.authenticationNamespaceId,
      lookup: 'subject' as const,
      providerSubjectId: accountSubject.providerSubjectId,
      subjectType: accountSubject.subjectType,
    }).pipe(
      Effect.mapError((cause) =>
        rejected(call.attempt, 'The Attempt provider subject could not be encoded for the Core read', cause),
      ),
    );
    const read = yield* call.client
      .readPrincipalBinding(payload, call.options)
      .pipe(
        Effect.mapError(
          coreFailure(call.attempt, 'The Core Principal Auth Binding for this Attempt subject could not be read'),
        ),
      );
    // A claimed transition must be reconciled from evidence that already exists. Never make
    // the very reservation or activation whose missing response we are about to investigate.
    if (call.mode === 'observe' && (read.outcome === 'NOT_FOUND' || read.bindingStatus === 'pending')) {
      return yield* unavailable(call.attempt, 'The original Core Principal Auth Binding is not established');
    }
    return read.outcome === 'NOT_FOUND'
      ? yield* reserveBinding(call, accountSubject)
      : yield* principalFromBinding(call, read);
  },
);

const principalRefFor = Effect.fn('CommerceEnrollmentPreparationSubjectResolver.principalRef')(
  function* principalRefForEffect(
    call: CoreCall,
  ): Effect.fn.Return<RetailSelfEnrollmentPreparationSubject['principalRef'], CommerceEnrollmentAttemptError> {
    const principalId = yield* principalIdFor(call);
    return yield* Schema.decodeEffect(RetailPortalPrincipalRefSchema)({
      moduleId: PRINCIPAL_MODULE_ID,
      resourceId: principalId,
      resourceType: PRINCIPAL_RESOURCE_TYPE,
      tenantId: call.attempt.tenantId,
    }).pipe(
      Effect.mapError((cause) =>
        rejected(call.attempt, 'The established Core Principal is not a usable Retail Portal reference', cause),
      ),
    );
  },
);

/**
 * The candidate facts are the Attempt's own immutable intent, never the caller's request body: the
 * digest is therefore reproduced exactly by every retry, and a caller cannot submit a candidate of
 * its own choosing by replaying a start request with different facts.
 */
const partyCandidateDigestFor = (attempt: EnrollmentAttemptSnapshot): string =>
  retailPartyCandidateDigest([
    PARTY_CANDIDATE_DIGEST_PURPOSE,
    attempt.journey,
    attempt.tenantId,
    attempt.portalEnrollmentAttemptId,
    attempt.intentKey,
    attempt.intentDigest,
  ]);

const resolveSubject = Effect.fn('CommerceEnrollmentPreparationSubjectResolver.resolve')(function* resolveSubjectEffect(
  store: CommerceEnrollmentOwnerAttemptStore,
  client: ExternalIdentityClientPort,
  clientOptions: (
    attempt: EnrollmentAttemptSnapshot,
  ) => Effect.Effect<ExternalIdentityClientOptions, CommerceTenantWorkloadCredentialUnavailable>,
  input: ReadEnrollmentAttemptInput,
  mode: 'establish' | 'observe' = 'establish',
): Effect.fn.Return<RetailSelfEnrollmentPreparationSubject, CommerceEnrollmentAttemptError> {
  const attempt = yield* store.read(input);
  if (isEnrollmentAttemptTerminal(attempt.state)) {
    return yield* rejected(attempt, 'A terminal Enrollment Attempt has no journey subject to prepare');
  }
  const sellingLegalEntityRef = yield* sellingLegalEntityRefFor(attempt);
  const providerOperationIdentity = yield* Schema.decodeEffect(ReadEnrollmentOwnerOperationInputSchema)({
    ownerModuleKey: PORTAL_AUTH_OWNER_MODULE_KEY,
    portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
    tenantId: attempt.tenantId,
    transitionKey:
      attempt.journey === 'EXISTING_ACCOUNT'
        ? PORTAL_ACCOUNT_VERIFICATION_TRANSITION_KEY
        : PORTAL_ACCOUNT_CREATION_TRANSITION_KEY,
  }).pipe(Effect.mapError((cause) => rejected(attempt, 'The original provider operation identity is invalid', cause)));
  const providerOperation = yield* store.readOwnerOperation(providerOperationIdentity);
  if (providerOperation.status !== 'SUCCEEDED') {
    return yield* unavailable(attempt, 'The original provider account proof is not settled');
  }
  const authenticationRef = yield* Schema.encodeUnknownEffect(CommerceEnrollmentAuthenticationReferenceJsonSchema)({
    enrollmentAttemptId: attempt.portalEnrollmentAttemptId,
    kind: 'commerce-enrollment-binding.v1',
    providerOwnerOperationId: providerOperation.portalEnrollmentOwnerOperationId,
    sellingLegalEntityId: sellingLegalEntityRef.resourceId,
  }).pipe(Effect.mapError((cause) => rejected(attempt, 'The enrollment binding reference is invalid', cause)));
  const call: CoreCall = {
    attempt,
    authenticationRef,
    client,
    mode,
    options: yield* clientOptions(attempt).pipe(
      Effect.mapError((cause) =>
        unavailable(attempt, 'No Core identity credential is configured for this Tenant', cause),
      ),
    ),
  };
  const { partyRef, principalRef } = yield* Effect.all(
    {
      partyRef: partyRefFor(store, attempt),
      principalRef: principalRefFor(call),
    },
    { concurrency: 2 },
  );
  return {
    partyCandidateDigest: partyCandidateDigestFor(attempt),
    partyRef,
    portalEnrollmentAttemptId: attempt.portalEnrollmentAttemptId,
    principalRef,
    sellingLegalEntityRef,
  };
});

/**
 * Resolve over the exact seams the caller holds. The Attempt store is a per-Tenant seam rather than
 * an ambient service because each resolution opens its own Attempt transaction, exactly as the
 * installed owner preparation port does: no owner read happens inside a governed Action
 * transaction.
 */
export const commerceEnrollmentPreparationSubjectForPorts = resolveSubject;

export const CommerceEnrollmentPreparationSubjectResolverLive = Layer.effect(
  CommerceEnrollmentPreparationSubjectResolver,
  Effect.gen(function* makePreparationSubjectResolver() {
    const runner = yield* CommerceEnrollmentOwnerTransactionRunner;
    const client = yield* ExternalIdentityClient;
    const configuration = yield* CommerceCoreIdentityClientConfig;
    /** One correlation per Attempt, so every Core call this resolver makes is traceable to it. */
    const clientOptions = (attempt: EnrollmentAttemptSnapshot) =>
      commerceCoreIdentityClientOptions(
        configuration,
        attempt.tenantId,
        `commerce-enrollment-subject:${attempt.portalEnrollmentAttemptId}`,
      );
    return {
      resolve: (input: ReadEnrollmentAttemptInput, mode?: 'establish' | 'observe') =>
        commerceEnrollmentPreparationSubjectForPorts(
          commerceEnrollmentOwnerAttemptStoreForRun({ tenantId: input.tenantId }, runner.run),
          client,
          clientOptions,
          input,
          mode,
        ),
    };
  }),
);
