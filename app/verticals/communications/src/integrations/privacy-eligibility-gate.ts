import { PreVerificationEligibilityRequestSchema } from '@app/privacy-contracts/pre-verification-eligibility';
import type { PreVerificationEligibilityRequest } from '@app/privacy-contracts/pre-verification-eligibility';
import { executePreVerificationEligibilityWithAuthorization } from '@app/privacy-contracts/pre-verification-eligibility/client';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Effect, Layer, Option, Schema } from 'effect';
import type { Duration } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { ProcessingEligibilityUnavailable } from '../domain/privacy/eligibility-errors.ts';
import { ProcessingEligibilityGate, ProcessingEligibilityVerdict } from '../domain/privacy/eligibility-gate.ts';
import type { ProcessingEligibilityQuery } from '../domain/privacy/eligibility-gate.ts';
import {
  eligibilityVerdictOf,
  PrivacySourceEligibilityResponseSchema,
  unavailableReasonOfOwnerProblem,
} from '../domain/privacy/source-eligibility-response.ts';
import { safeCauseOf } from '../domain/intake/safe-cause.ts';
import { CurrentOwnerCall } from './owner-call.ts';
import type { OwnerCall } from './owner-call.ts';

const PRE_VERIFICATION_DECLARATION_KEY = 'privacy.core.pre-verification-eligibility.read';
const HTTP_STATUS_SERVICE_UNAVAILABLE = 503;

/**
 * A typed failure that keeps only the SAFE kind of the failure it replaces as a non-enumerable cause: a failed owner call
 * can carry the exact Privacy request (recipient and subject references), which no log may print.
 */
const unavailableBecause = (reason: ProcessingEligibilityUnavailable['reason'], cause: unknown) =>
  Object.defineProperty(new ProcessingEligibilityUnavailable({ reason }), 'cause', {
    enumerable: false,
    value: safeCauseOf(cause),
  });

/** A request the published contract refuses names no exact Privacy context: it is never sent. */
const ambiguous = (cause: Schema.SchemaError) => unavailableBecause('CONTEXT_AMBIGUOUS', cause);
const decodePreVerificationRequest = Schema.decodeUnknownEffect(PreVerificationEligibilityRequestSchema, {
  onExcessProperty: 'error',
});

/** ONE question to the Privacy owner and the published Read that answers it. */
export interface PrivacyOwnerQuestion {
  readonly ask: 'PRIVACY_PRE_VERIFICATION';
  readonly declarationKey: typeof PRE_VERIFICATION_DECLARATION_KEY;
  readonly request: PreVerificationEligibilityRequest;
}

/**
 * The question of one declared scope for a subject Privacy bound before the address was verified: Privacy's own binding,
 * the versioned intended use and the dynamic facts of the message, and nothing of the stable setting (no controller,
 * activity or scope).
 */
export const privacyQuestionOf = (
  { scope }: ProcessingEligibilityQuery,
  bindingRef: string,
): Effect.Effect<PrivacyOwnerQuestion, ProcessingEligibilityUnavailable> => {
  const request = {
    bindingRef,
    channel: scope.channel,
    consumerModuleId: 'communications.core',
    intendedUse: scope.intendedUse,
    recipientRef: scope.recipient,
    sourcePurposeRef: scope.catalogPurposeRef,
  };
  return decodePreVerificationRequest(
    scope.dataCategoryRefs === undefined ? request : { ...request, dataCategoryRefs: scope.dataCategoryRefs },
  ).pipe(
    Effect.mapError(ambiguous),
    Effect.map((decoded) => ({
      ask: 'PRIVACY_PRE_VERIFICATION' as const,
      declarationKey: PRE_VERIFICATION_DECLARATION_KEY,
      request: decoded,
    })),
  );
};

/** A failed owner call: a published problem with its status, or any other failure to answer. */
type OwnerCallFailure = Error | { readonly status: number };

/**
 * How ONE question reaches the Privacy owner under the authority of the operation in progress. The production transport
 * is Privacy's public Read through its generated client with a fresh delegated assertion; it is the only part a
 * composition replaces, so the request, the decoding of the answer and the verdict are always the code below.
 */
export type PrivacyOwnerTransport = (
  question: PrivacyOwnerQuestion,
  call: OwnerCall,
) => Effect.Effect<unknown, OwnerCallFailure>;

const ProblemStatusSchema = Schema.Struct({ status: Schema.Number });
/** The reason a failed Privacy call stands for: its published problem status, else the owner being unavailable. */
const reasonOfFailure = (failure: OwnerCallFailure) =>
  unavailableReasonOfOwnerProblem(
    Schema.decodeUnknownOption(ProblemStatusSchema)(failure).pipe(
      Option.match({ onNone: () => HTTP_STATUS_SERVICE_UNAVAILABLE, onSome: ({ status }) => status }),
    ),
  );

/**
 * The check over one transport. A failure to reach a decision (no authority to ask under, denied access, owner outage,
 * an invalid response) is `ProcessingEligibilityUnavailable`, never a Privacy outcome: only Privacy's own response with
 * its evidence can be `ALLOWED`, `NOT_ALLOWED` or `INDETERMINATE`.
 *
 * Privacy publishes an answer for a subject it bound before verification only. A source record or a Party target has no
 * Privacy contract here, so nothing is asked and the context is not supported: never a guess and never ALLOWED.
 */
const checkOver = (transport: PrivacyOwnerTransport) =>
  Effect.fn('CommunicationsPrivacyEligibility.check')(function* checkEligibility(query: ProcessingEligibilityQuery) {
    const { subject } = query.scope;
    if (subject.kind !== 'PRIVACY_BINDING') {
      return ProcessingEligibilityVerdict.Indeterminate({ cause: 'CONTEXT_NOT_SUPPORTED' });
    }
    const call = yield* CurrentOwnerCall;
    if (Option.isNone(call)) {
      return yield* new ProcessingEligibilityUnavailable({ reason: 'AUTHORIZATION_DENIED' });
    }
    const question = yield* privacyQuestionOf(query, subject.bindingRef);
    const owner = yield* transport(question, call.value).pipe(
      Effect.mapError((failure) => unavailableBecause(reasonOfFailure(failure), failure)),
    );
    const response = yield* Schema.decodeUnknownEffect(PrivacySourceEligibilityResponseSchema)(owner).pipe(
      Effect.mapError((cause) => unavailableBecause('OWNER_UNAVAILABLE', cause)),
    );
    return eligibilityVerdictOf(response);
  });

/** The delegated assertion Shell issued for one call, as the gateway returns it. */
type IssuedDelegation = Effect.Success<ReturnType<typeof acquireDelegatedGatewayContext>>;

/** The published Read of the question, called with the issued delegated assertion. */
const askOwnerWith = (question: PrivacyOwnerQuestion, issued: IssuedDelegation, correlation: string) =>
  executePreVerificationEligibilityWithAuthorization(question.request, issued.authorization, correlation, {
    baseUrl: new URL(issued.apiBaseUrl),
    compositionRevision: issued.compositionRevision,
  });

/** The gate over a given transport: the production one below, or a composition's own (a native test seam, for example). */
export const privacyProcessingEligibilityGateOver = (
  settings: { readonly checkTimeout: Duration.Input },
  transport: PrivacyOwnerTransport,
) => Layer.succeed(ProcessingEligibilityGate, { ...settings, check: checkOver(transport) });

/**
 * Privacy's PUBLIC Read through its generated client, as the transport of one gate: a fresh delegated assertion on EVERY
 * check under the authority of the operation in progress (`CurrentOwnerCall`), naming the exact declaration of the Read it asks.
 */
export const privacyOwnerTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): PrivacyOwnerTransport =>
  (question, call) =>
    acquireDelegatedGatewayContext(
      {
        audience: 'privacy',
        legalEntityScope: 'subject',
        requestCorrelation: call.correlation(),
        subject: call.subjectFor({
          ask: question.ask,
          declarationKey: question.declarationKey,
          decodedRequest: question.request,
        }),
      },
      crypto,
    ).pipe(Effect.flatMap((issued) => askOwnerWith(question, issued, call.correlation())));
