import type { RetailEnrollmentSubjectSchema } from '@app/party-registry/api';
import { PartyCommandAlreadyCommittedProblemSchema } from '@app/party-registry/api';
import {
  acceptRetailEnrollmentEvidenceWithAuthorization,
  createPartyWithAuthorization,
  executeOwnedRetailPartyResultWithAuthorization,
} from '@app/party-registry/api/client';
import type { acceptRetailEnrollmentEvidence, createParty, recoverPartyCreate } from '@app/party-registry/api/client';
import { SupportedGatewayContextClaimsSchema } from '@app/shared-contracts';
import { issueApiKeyGatewayContext } from '@app/shared-contracts/server/gateway-context-api-key';
import { shellGatewayBaseUrlConfig } from '@app/shared-contracts/shell-gateway-url';
import { Config, Effect, Match, Redacted, Schema } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import { Base64Url } from 'effect/encoding';
import { commerceTenantGatewayApiKey } from '../../../api/tenant-workload-credentials.ts';

import { acquireRetailOwnerCredential } from './retail-owner-gateway-credential.ts';
import type { RetailEnrollmentOriginator } from './retail-owner-gateway-credential.ts';
import type { ReconcileEnrollmentResolution } from '../../../shared/enrollment-contracts.ts';
import { decodeOwnerOutcome, decodeOwnerResolution, ownerUnavailable } from '../orchestration/owner-effect-codec.ts';
import type { OwnerOutcomeDraft, OwnerResolutionDraft } from '../orchestration/owner-effect-codec.ts';
import type {
  CommerceEnrollmentOwnerEffect,
  CommerceEnrollmentOwnerEffectOutcome,
  CommerceEnrollmentOwnerReconciliationInput,
  CommerceEnrollmentOwnerTransition,
} from '../orchestration/owner-transition-driver.ts';
import type { CommerceEnrollmentOwnerEffectError } from '../orchestration/owner-transition-errors.ts';
import {
  OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
  PARTY_CANDIDATE_AMBIGUOUS_OUTCOME_CODE,
  PARTY_CANDIDATE_CREATED_OUTCOME_CODE,
  PARTY_CANDIDATE_MATCHED_OUTCOME_CODE,
  retailSelfEnrollmentEvidenceReference,
} from './retail-self-enrollment-contracts.ts';

/** Party owns every canonical decision. New enrollments and recovery use the same verified
 * evidence acceptance Action; linked candidates stay in their original governed review case. */
type PartyCandidate = Parameters<typeof createParty>[0]['candidate'];
type PartyCreateResponse = Effect.Success<ReturnType<typeof createParty>>;
type PartyCreateError = Effect.Error<ReturnType<typeof createParty>>;
type RetailEvidence = Parameters<typeof acceptRetailEnrollmentEvidence>[0]['evidence'];
type PartyRecoveryResponse = Effect.Success<ReturnType<typeof recoverPartyCreate>>;
type PartyRecoveryError = Effect.Error<ReturnType<typeof recoverPartyCreate>>;

export interface RetailPartyCandidateOwnerExecutors {
  readonly acceptEvidence: (
    payload: Parameters<typeof acceptRetailEnrollmentEvidence>[0],
    options: Parameters<typeof acceptRetailEnrollmentEvidence>[1],
  ) => Effect.Effect<
    PartyCreateResponse,
    Effect.Error<ReturnType<typeof acceptRetailEnrollmentEvidence>> | CommerceEnrollmentOwnerEffectError
  >;

  readonly createParty: (
    payload: Parameters<typeof createParty>[0],
    options: Parameters<typeof createParty>[1],
  ) => Effect.Effect<PartyCreateResponse, PartyCreateError | CommerceEnrollmentOwnerEffectError>;

  readonly recoverPartyCreate: (
    payload: Parameters<typeof recoverPartyCreate>[0],
    options: Parameters<typeof recoverPartyCreate>[1],
  ) => Effect.Effect<PartyRecoveryResponse, PartyRecoveryError | CommerceEnrollmentOwnerEffectError>;
  readonly resolveOriginalInvocation: (
    ownerInvocationId: string,
  ) => Effect.Effect<
    Parameters<typeof acceptRetailEnrollmentEvidence>[0]['originalInvocationId'],
    CommerceEnrollmentOwnerEffectError
  >;
}

export interface RetailPartyCandidateOwnerInput {
  /** The exact Party candidate submitted for this Attempt.  It never enters a Commerce digest. */
  readonly candidate: PartyCandidate;
  readonly compositionRevision: string;
  readonly crypto: SecureRandom.SecureRandom['Service'];
  readonly legalEntityId: string;
  readonly originator: RetailEnrollmentOriginator;
  readonly requestCorrelation: string;
  readonly subject: typeof RetailEnrollmentSubjectSchema.Type;
  readonly tenantId: string;
}

const PARTY_REGISTRY_AUDIENCE = 'party-registry';
const PARTY_REGISTRY_UNAVAILABLE_CODE = 'party_registry_unavailable';

const unavailable = (reason: string, cause?: unknown) =>
  ownerUnavailable(PARTY_REGISTRY_UNAVAILABLE_CODE, reason, cause);

const partyGatewayConfiguration = Config.all({ baseUrl: shellGatewayBaseUrlConfig });

/** Fresh, scoped owner credential for each Party command or authoritative recovery read. */
export const acquireRetailPartyGateway = Effect.fn('RetailSelfEnrollmentPartyOwner.acquireRetailPartyGateway')(
  function* acquireGateway(
    input: Pick<
      RetailPartyCandidateOwnerInput,
      'compositionRevision' | 'legalEntityId' | 'requestCorrelation' | 'tenantId'
    >,
  ) {
    const { compositionRevision, legalEntityId, requestCorrelation, tenantId } = input;
    const configured = yield* partyGatewayConfiguration.pipe(
      Effect.mapError((cause) => unavailable('The Party Registry server gateway configuration is unavailable', cause)),
    );
    const apiKey = yield* commerceTenantGatewayApiKey(tenantId).pipe(
      Effect.mapError((cause) => unavailable('The Party Registry server gateway credential is unavailable', cause)),
    );
    const response = yield* issueApiKeyGatewayContext(
      {
        audience: PARTY_REGISTRY_AUDIENCE,
        compositionRevision,
        legalEntityId,
      },
      { apiKey, baseUrl: configured.baseUrl, requestCorrelation },
    ).pipe(
      Effect.mapError((cause) => unavailable('The Party Registry server gateway credential is unavailable', cause)),
    );
    if (response.compositionRevision !== compositionRevision) {
      return yield* unavailable('The Party Registry gateway credential does not match the original Attempt release');
    }
    // This cross-checks the authenticated issuer response against the durable Attempt scope.
    // The receiving Party runtime independently verifies the signature and redeems the assertion.
    const tokenParts = response.token.split('.');
    const tokenPayload = tokenParts.length === 3 ? tokenParts[1] : undefined;
    if (tokenPayload === undefined) {
      return yield* unavailable('The Party Registry issuer returned an unusable credential');
    }
    const claims = yield* Effect.fromResult(Base64Url.decodeString(tokenPayload)).pipe(
      Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(SupportedGatewayContextClaimsSchema))),
      Effect.mapError((cause) => unavailable('The Party Registry issuer returned an unusable credential scope', cause)),
    );
    if (
      claims.aud !== PARTY_REGISTRY_AUDIENCE ||
      claims.compositionRevision !== compositionRevision ||
      claims.principal.tenantId !== tenantId ||
      claims.principal.legalEntityId !== legalEntityId ||
      claims.principal.authMethod !== 'api_key'
    ) {
      return yield* unavailable('The Party Registry issuer credential does not match the original Attempt scope');
    }
    return {
      credential: Redacted.make(`Bearer ${response.token}`),
      options: {
        baseUrl: new URL(response.apiBaseUrl, configured.baseUrl),
        compositionRevision,
      },
    };
  },
);

/** Fresh module delegation preserves the original enrollment subject for every Party call. */
export const acquireRetailEnrollmentPartyGateway = Effect.fn(
  'RetailSelfEnrollmentPartyOwner.acquireEnrollmentPartyGateway',
)(function* acquireGateway(input: Omit<RetailPartyCandidateOwnerInput, 'candidate' | 'subject'>) {
  const { compositionRevision, crypto, legalEntityId, originator, requestCorrelation, tenantId } = input;
  if (originator.tenantId !== tenantId || originator.compositionRevision !== compositionRevision) {
    return yield* unavailable('The enrollment originator does not match the immutable Attempt scope');
  }
  const issued = yield* acquireRetailOwnerCredential({
    audience: PARTY_REGISTRY_AUDIENCE,
    crypto,
    legalEntityId,
    originator,
    requestCorrelation,
  }).pipe(
    Effect.mapError((cause) => unavailable('The Party Registry delegated owner credential is unavailable', cause)),
  );
  return {
    credential: issued.credential,
    options: { baseUrl: issued.baseUrl, compositionRevision },
  };
});

const makeRetailPartyCandidateOwnerExecutors = (
  input: RetailPartyCandidateOwnerInput & {
    readonly verifiedEvidence: Effect.Effect<RetailEvidence, CommerceEnrollmentOwnerEffectError>;
  },
): RetailPartyCandidateOwnerExecutors => {
  const { compositionRevision, crypto, legalEntityId, originator, requestCorrelation, tenantId } = input;
  const subject = Object.freeze({ ...input.subject });
  const gatewayScope = Object.freeze({
    compositionRevision,
    crypto,
    legalEntityId,
    originator: Object.freeze({ ...originator }),
    requestCorrelation,
    tenantId,
  });
  const acquire = () => acquireRetailEnrollmentPartyGateway(gatewayScope);
  return Object.freeze<RetailPartyCandidateOwnerExecutors>({
    acceptEvidence: (payload, options) =>
      acquire().pipe(
        Effect.flatMap(({ credential, options: transport }) =>
          acceptRetailEnrollmentEvidenceWithAuthorization(payload, Redacted.value(credential), {
            ...options,
            ...transport,
            correlationId: requestCorrelation,
          }),
        ),
      ),
    createParty: (payload, options) =>
      acquire().pipe(
        Effect.flatMap(({ credential, options: transport }) =>
          createPartyWithAuthorization(payload, Redacted.value(credential), {
            ...options,
            ...transport,
            correlationId: requestCorrelation,
          }),
        ),
      ),
    recoverPartyCreate: Effect.fn('RetailPartyOwner.recoverOwnedCreate')(function* recoverOwnedRetailCreate(payload) {
      if (payload.idempotencyKey === undefined || payload.actionKey !== 'party.registry.create-party') {
        return yield* unavailable('Retail recovery requires the original Party Create key');
      }
      const evidence = subject;
      const { credential, options } = yield* acquire();
      const resolution = yield* executeOwnedRetailPartyResultWithAuthorization(
        { evidence, idempotencyKey: payload.idempotencyKey },
        Redacted.value(credential),
        requestCorrelation,
        options,
      ).pipe(Effect.mapError((cause) => unavailable('The original Party Create result is unavailable', cause)));
      if (resolution.state !== 'COMMITTED') {
        return { _tag: 'PartyCreateRecoveryPending' as const, resolution };
      }
      if (resolution.createResult === undefined) {
        return yield* unavailable('The owned Create has no retained result');
      }
      return { _tag: 'PartyCreateRecovered' as const, result: resolution.createResult };
    }),
    resolveOriginalInvocation: Effect.fn('RetailPartyOwner.resolveOriginalInvocation')(
      function* resolveOriginalInvocation(ownerInvocationId) {
        const evidence = subject;
        const { credential, options } = yield* acquire();
        const result = yield* executeOwnedRetailPartyResultWithAuthorization(
          { evidence, idempotencyKey: ownerInvocationId },
          Redacted.value(credential),
          requestCorrelation,
          options,
        ).pipe(Effect.mapError((cause) => unavailable('The original Party Create invocation is unavailable', cause)));
        return result.state === 'COMMITTED'
          ? result.invocationId
          : yield* unavailable('The original Party Create has not committed');
      },
    ),
  });
};

/** The journey's reading of one Party Registry result, before it becomes an Attempt outcome. */
type PartyVerdict =
  | { readonly kind: 'RESOLVED'; readonly outcomeCode: string; readonly partyResourceId: string }
  | { readonly caseResourceId: string; readonly kind: 'AMBIGUOUS'; readonly reason: string };

const decodeOutcome = (
  candidate: OwnerOutcomeDraft,
): Effect.Effect<CommerceEnrollmentOwnerEffectOutcome, CommerceEnrollmentOwnerEffectError> =>
  decodeOwnerOutcome(candidate, PARTY_REGISTRY_UNAVAILABLE_CODE, 'The Party Registry outcome is not representable');

const decodeResolution = (
  candidate: OwnerResolutionDraft,
): Effect.Effect<ReconcileEnrollmentResolution, CommerceEnrollmentOwnerEffectError> =>
  decodeOwnerResolution(
    candidate,
    PARTY_REGISTRY_UNAVAILABLE_CODE,
    'The Party reconciliation result is not representable',
  );

const outcomeOf = (
  verdict: PartyVerdict,
): Effect.Effect<CommerceEnrollmentOwnerEffectOutcome, CommerceEnrollmentOwnerEffectError> =>
  verdict.kind === 'RESOLVED'
    ? decodeOutcome({
        outcomeCode: verdict.outcomeCode,
        resultReference: verdict.partyResourceId,
        status: 'SUCCEEDED',
      })
    : decodeOutcome({
        failureCode: OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
        failureReason: verdict.reason.slice(0, 500),
        nextState: 'RECONCILIATION_REQUIRED',
        outcomeCode: PARTY_CANDIDATE_AMBIGUOUS_OUTCOME_CODE,
        resultReference: verdict.caseResourceId,
        status: 'FAILED',
      });

const requireSameTenantCreateResult = (
  result: PartyCreateResponse,
  tenantId: string,
): Effect.Effect<void, CommerceEnrollmentOwnerEffectError> => {
  const resultTenantId = result.outcome === 'AMBIGUOUS' ? result.caseRef.tenantId : result.partyRef.tenantId;
  if (result.decisionRef.tenantId === tenantId && resultTenantId === tenantId) {
    return Effect.void;
  }
  return Effect.fail(unavailable('The Party Registry returned a decision outside the original Attempt Tenant'));
};

const createVerdict = (created: PartyCreateResponse): PartyVerdict =>
  created.outcome === 'AMBIGUOUS'
    ? {
        caseResourceId: created.caseRef.resourceId,
        kind: 'AMBIGUOUS',
        reason: 'The Party create decision is ambiguous and must be reconciled',
      }
    : {
        kind: 'RESOLVED',
        outcomeCode:
          created.outcome === 'CREATED' ? PARTY_CANDIDATE_CREATED_OUTCOME_CODE : PARTY_CANDIDATE_MATCHED_OUTCOME_CODE,
        partyResourceId: created.partyRef.resourceId,
      };

/** Evidence naming the exact committed decision, so a repeated recovery names the same reference. */
const evidenceFor = (ownerInvocationId: string, decisionResourceId: string): string =>
  retailSelfEnrollmentEvidenceReference(['party.registry', ownerInvocationId, decisionResourceId]);

/** A canonical Create or its governed continuation, never a preview identity match. */
interface PartySubmission {
  readonly decisionResourceId: string;
  readonly verdict: PartyVerdict;
}

const resolutionFor = (
  reconciliation: CommerceEnrollmentOwnerReconciliationInput,
  submission: PartySubmission,
): Effect.Effect<ReconcileEnrollmentResolution, CommerceEnrollmentOwnerEffectError> => {
  const reconciliationRef = evidenceFor(reconciliation.ownerInvocationId, submission.decisionResourceId);
  return submission.verdict.kind === 'RESOLVED'
    ? decodeResolution({
        actorPrincipalId: reconciliation.actorPrincipalId,
        outcomeCode: submission.verdict.outcomeCode,
        reconciliationRef,
        resultReference: submission.verdict.partyResourceId,
        status: 'SUCCEEDED',
      })
    : decodeResolution({
        actorPrincipalId: reconciliation.actorPrincipalId,
        failureCode: OWNER_RECONCILIATION_REQUIRED_FAILURE_CODE,
        failureReason: submission.verdict.reason.slice(0, 500),
        nextState: 'RECONCILIATION_REQUIRED',
        outcomeCode: PARTY_CANDIDATE_AMBIGUOUS_OUTCOME_CODE,
        reconciliationRef,
        resultReference: submission.verdict.caseResourceId,
        status: 'FAILED',
      });
};

/**
 * Build the Party Registry owner effect for one Attempt.  `input` carries the business candidate;
 * `executors` defaults to the published client and is replaced by doubles in unit tests.
 */
export const retailPartyCandidateOwnerEffect = (
  input: RetailPartyCandidateOwnerInput & {
    readonly verifiedEvidence: Effect.Effect<RetailEvidence, CommerceEnrollmentOwnerEffectError>;
  },
  executors: RetailPartyCandidateOwnerExecutors = makeRetailPartyCandidateOwnerExecutors(input),
): CommerceEnrollmentOwnerEffect => {
  const { candidate, requestCorrelation, tenantId, verifiedEvidence } = input;
  const acceptIfEligible = Effect.fn('RetailPartyCandidateOwnerEffect.acceptIfEligible')(function* accept(
    original: PartyCreateResponse,
    ownerInvocationId: string,
  ): Effect.fn.Return<PartyCreateResponse, CommerceEnrollmentOwnerEffectError> {
    if (original.outcome !== 'AMBIGUOUS') {
      return original;
    }
    const evidence = yield* verifiedEvidence;
    return yield* executors
      .acceptEvidence(
        { evidence, originalInvocationId: yield* executors.resolveOriginalInvocation(ownerInvocationId) },
        { correlationId: requestCorrelation, idempotencyKey: `${ownerInvocationId}:retail-evidence` },
      )
      .pipe(
        // A prior acceptance may have kept this case open for genuine review. Recovery of the
        // original invocation already consumed any governed resolution; do not mint another key.
        Effect.catchIf(Schema.is(PartyCommandAlreadyCommittedProblemSchema), () => Effect.succeed(original)),
        Effect.mapError((cause) => unavailable('Party retail evidence acceptance is unavailable', cause)),
      );
  });
  const submit = Effect.fn('RetailPartyCandidateOwnerEffect.submit')(function* submitCandidate(
    ownerInvocationId: string,
  ): Effect.fn.Return<PartySubmission, CommerceEnrollmentOwnerEffectError> {
    // The continuation checks before claiming; dispatch checks again before any Party effect.
    yield* verifiedEvidence;
    // Canonical Create decides first and retains a durable case when review is needed.
    // The same Party-owned acceptance path handles new enrollments and restart recovery.
    const created = yield* executors
      .createParty({ candidate }, { correlationId: requestCorrelation, idempotencyKey: ownerInvocationId })
      .pipe(Effect.mapError((cause) => unavailable('The Party Registry create operation is unavailable', cause)));
    yield* requireSameTenantCreateResult(created, tenantId);
    const accepted = yield* acceptIfEligible(created, ownerInvocationId);
    yield* requireSameTenantCreateResult(accepted, tenantId);
    return { decisionResourceId: accepted.decisionRef.resourceId, verdict: createVerdict(accepted) };
  });

  const dispatch = Effect.fn('RetailPartyCandidateOwnerEffect.dispatch')(function* dispatchCandidate(
    transition: CommerceEnrollmentOwnerTransition,
  ): Effect.fn.Return<CommerceEnrollmentOwnerEffectOutcome, CommerceEnrollmentOwnerEffectError> {
    const submission = yield* submit(transition.ownerInvocationId);
    return yield* outcomeOf(submission.verdict);
  });

  const reconcile = Effect.fn('RetailPartyCandidateOwnerEffect.reconcile')(function* reconcileCandidate(
    reconciliation: CommerceEnrollmentOwnerReconciliationInput,
  ): Effect.fn.Return<ReconcileEnrollmentResolution, CommerceEnrollmentOwnerEffectError> {
    // Only native NOT_STARTED or RETRYABLE permits submission with the original immutable key.
    const recovery = yield* executors
      .recoverPartyCreate(
        { actionKey: 'party.registry.create-party', idempotencyKey: reconciliation.ownerInvocationId },
        { correlationId: requestCorrelation },
      )
      .pipe(Effect.mapError((cause) => unavailable('The Party Registry commit resolution is unavailable', cause)));
    const pending = Match.value(recovery).pipe(
      Match.tag('PartyCreateRecoveryPending', ({ resolution }) => resolution),
      Match.orElse(() => null),
    );
    if (pending !== null) {
      const resolution = pending;
      if (resolution.retryCommand) {
        return yield* resolutionFor(reconciliation, yield* submit(reconciliation.ownerInvocationId));
      }
      if (resolution.state === 'REJECTED') {
        return yield* decodeResolution({
          actorPrincipalId: reconciliation.actorPrincipalId,
          failureCode: 'owner_rejected',
          failureReason: 'The original Party Create command was terminally rejected',
          outcomeCode: 'party_registry_command_rejected',
          reconciliationRef: evidenceFor(reconciliation.ownerInvocationId, resolution.invocationId),
          status: 'FAILED',
        });
      }
    }
    const recovered = Match.value(recovery).pipe(
      Match.tag('PartyCreateRecovered', ({ result }) => result),
      Match.orElse(() => null),
    );
    if (recovered === null) {
      return yield* ownerUnavailable(
        'party_registry_commit_open',
        'The Party Registry invocation has not committed yet and must be retried',
      );
    }
    yield* requireSameTenantCreateResult(recovered, tenantId);
    const accepted = yield* acceptIfEligible(recovered, reconciliation.ownerInvocationId);
    yield* requireSameTenantCreateResult(accepted, tenantId);
    return yield* resolutionFor(reconciliation, {
      decisionResourceId: accepted.decisionRef.resourceId,
      verdict: createVerdict(accepted),
    });
  });

  return Object.freeze({ dispatch, reconcile });
};
