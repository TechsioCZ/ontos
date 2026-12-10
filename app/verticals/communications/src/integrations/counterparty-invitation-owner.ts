import type { CounterpartyInvitationRefusal } from '@app/counterparty-invitation-contracts/counterparty-invitation';
import { COUNTERPARTY_INVITATION_COMMUNICATION as INVITATION } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';
import {
  CounterpartyInvitationAssessmentRequestSchema,
  CounterpartyInvitationAssessmentResponseSchema,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import type {
  CounterpartyInvitationAssessmentRequest,
  CounterpartyInvitationAssessmentResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import { executeCounterpartyInvitationAssessmentWithAuthorization } from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment/client';
import { CounterpartyInvitationReleaseRequestSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import type {
  CounterpartyInvitationReleaseRequest,
  CounterpartyInvitationReleaseResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { executeCounterpartyInvitationReleaseWithAuthorization } from '@app/counterparty-invitation-contracts/counterparty-invitation-release/client';
import { Effect, Match, Option, Redacted, Schema } from 'effect';
import type { Duration } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import {
  counterpartyInvitationType,
  INVITATION_PLACEHOLDERS,
  invitationVerdictStateKey,
} from '../domain/catalog/approved-registry.ts';
import { ineligibleStateReasonOf } from '../domain/catalog/decision.ts';
import type { StaleSourceReason } from '../domain/catalog/decision.ts';
import { CommunicationResourceRefSchema, SourceStateKeySchema } from '../domain/catalog/vocabulary.ts';
import type { CommunicationResourceRef } from '../domain/catalog/vocabulary.ts';
import { containDefect } from '../domain/handoff/defect-containment.ts';
import { ProtectedReleaseAnswer } from '../domain/handoff/protected-release.ts';
import type {
  ProtectedReleaseCase,
  ProtectedReleaseRequest,
  ProtectedReleaseService,
} from '../domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../domain/handoff/protected-release-errors.ts';
import { safeCauseOf } from '../domain/intake/safe-cause.ts';
import type { SourceOccurrenceAuthorityService } from '../domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../domain/intake/source-authority-errors.ts';
import { RecipientAuthorityUnavailable } from '../domain/recipient/current-gate-errors.ts';
import { RecipientGateVerdict } from '../domain/recipient/current-gate.ts';
import type { RecipientCurrentGateService, RecipientGateQuery } from '../domain/recipient/current-gate.ts';
import type { BoundEndpoint, OriginalContactBinding, RecipientScope } from '../domain/recipient/original-binding.ts';
import { delegatedToCustomerContext } from './customer-context-delegation.ts';
import { CurrentOwnerCall } from './owner-call.ts';
import type { OwnerCall } from './owner-call.ts';
import { askOncePerReading, CurrentOwnerReading, OwnerAnswerUnavailable } from './owner-reading.ts';

/**
 * The live owner adapters of the Counterparty Access Invitation message (#1405, #1663): the invitation owner (#326) is
 * asked about the exact committed invitation operation through its two PUBLISHED Reads and nothing else of it is read.
 *
 * - The SAFE assessment answers whether the proof would be released now, a mask of the original address and the approved
 *   name of the inviting company or its absence. One answer feeds the source and the recipient gate of one reading.
 * - The PROTECTED release answers, to the handoff delivery only and for ONE attempt, the original address, the claim link
 *   and the company name. The answer stays in memory for that preparation.
 *
 * The owner alone judges commit, lifecycle, expiry and the inviter's authority: Communications maps its closed answers to
 * stop reasons and repeats none of its rules. An operation the owner cannot yet see as committed (`UNCONFIRMED`) and an
 * owner that cannot answer are both unavailable, asked again, never an invalid invitation; they keep different reasons
 * (`SOURCE_UNCONFIRMED`, `OWNER_UNAVAILABLE`): the release stop in the history names each (T3-34), and at intake, where nothing
 * is stored, the answer to the source does (#1663).
 */

const ASSESSMENT_DECLARATION_KEY = 'commerce.customer-context.counterparty-invitation-assessment.read';
const RELEASE_DECLARATION_KEY = 'commerce.customer-context.counterparty-invitation-release.read';

/** A failed owner call: a published problem with its status, or any other failure to answer. */
type OwnerCallFailure = Error | { readonly status: number };

export type CounterpartyInvitationAssessmentTransport = (
  request: CounterpartyInvitationAssessmentRequest,
  call: OwnerCall,
) => Effect.Effect<CounterpartyInvitationAssessmentResponse, OwnerCallFailure>;

export type CounterpartyInvitationReleaseTransport = (
  request: CounterpartyInvitationReleaseRequest,
  call: OwnerCall,
) => Effect.Effect<CounterpartyInvitationReleaseResponse, OwnerCallFailure>;

export interface CounterpartyInvitationOwnerSettings {
  readonly checkTimeout: Duration.Input;
}

const strict = { onExcessProperty: 'error' } as const;
const decodeAssessmentRequest = Schema.decodeUnknownOption(CounterpartyInvitationAssessmentRequestSchema, strict);
// the generated client has decoded the wire answer, so this checks the decoded shape and never decodes it a second time
const isAssessment = Schema.is(CounterpartyInvitationAssessmentResponseSchema);
const decodeReleaseRequest = Schema.decodeUnknownOption(CounterpartyInvitationReleaseRequestSchema, strict);
const decodeResourceRef = Schema.decodeUnknownEffect(CommunicationResourceRefSchema);

/** What a request states about the proof it is about, as the decision or the stored intent holds it. */
interface InvitationBinding {
  readonly originalContact: OriginalContactBinding | undefined;
  readonly proofReference: string;
  readonly recipientRef: CommunicationResourceRef;
  readonly scope: RecipientScope | undefined;
}

const issueRefOf = ({ evidence }: OriginalContactBinding) =>
  evidence.kind === 'HISTORICAL_SNAPSHOT' && evidence.snapshotRef.resourceType === INVITATION.issueResourceType
    ? evidence.snapshotRef
    : undefined;

/**
 * The owner's question about exactly this proof, or none when the binding is not the invitation owner's own. The proof is
 * the source occurrence and the contact the request bound is sent beside it as it stands, so the OWNER refuses a contact
 * that is not that proof's (`BINDING_MISMATCH`).
 */
const subjectOf = ({
  originalContact,
  proofReference,
  recipientRef,
  scope,
}: InvitationBinding): Option.Option<CounterpartyInvitationAssessmentRequest> => {
  if (
    originalContact === undefined ||
    originalContact.contactRef.moduleId !== INVITATION.sourceModule ||
    originalContact.contactRef.resourceType !== INVITATION.contactResourceType ||
    recipientRef.resourceType !== INVITATION.recipientResourceType ||
    scope?.counterpartyRef === undefined ||
    scope.legalEntityId === undefined
  ) {
    return Option.none();
  }
  const question = {
    contactProofReference: originalContact.contactRef.resourceId,
    counterpartyId: scope.counterpartyRef.resourceId,
    invitationId: recipientRef.resourceId,
    issueActionInvocationId: issueRefOf(originalContact)?.resourceId,
    proofReference,
  };
  return decodeAssessmentRequest(
    scope.storefrontRef === undefined ? question : { ...question, storefrontId: scope.storefrontRef.resourceId },
  );
};

const failedBecause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  Object.defineProperty(failure, 'cause', { enumerable: false, value: safeCauseOf(cause) });

const unanswered = (cause?: unknown) =>
  cause === undefined ? new OwnerAnswerUnavailable() : failedBecause(new OwnerAnswerUnavailable(), cause);

/** Whether an answer is about the invitation and proof that were asked about; any other answer is no answer. */
const echoes = (
  answer: { readonly invitationId: string; readonly proofReference: string },
  question: CounterpartyInvitationAssessmentRequest,
) => answer.invitationId === question.invitationId && answer.proofReference === question.proofReference;

/**
 * One assessment: the owner's own answer about this proof, or no answer. Asked once per owner reading for one question, so
 * the source and the recipient gate read ONE answer; the next reading, redelivery and restart ask again. A defect of the
 * transport or of its answer is contained here, inside every span of this adapter.
 */
const assess = Effect.fn('CommunicationsInvitationOwner.assess')(function* ask(
  transport: CounterpartyInvitationAssessmentTransport,
  settings: CounterpartyInvitationOwnerSettings,
  question: CounterpartyInvitationAssessmentRequest,
): Effect.fn.Return<CounterpartyInvitationAssessmentResponse, OwnerAnswerUnavailable> {
  const call = yield* CurrentOwnerCall;
  if (Option.isNone(call) || !call.value.mayAsk('INVITATION_ASSESSMENT')) {
    return yield* unanswered();
  }
  const answer = yield* askOncePerReading(
    [
      ASSESSMENT_DECLARATION_KEY,
      question.proofReference,
      question.contactProofReference,
      question.invitationId,
      question.issueActionInvocationId,
      question.counterpartyId,
      question.storefrontId ?? '',
    ].join('|'),
    Effect.suspend(() => transport(question, call.value)).pipe(
      Effect.mapError(unanswered),
      Effect.timeoutOrElse({ duration: settings.checkTimeout, orElse: () => Effect.fail(unanswered()) }),
      containDefect('SOURCE_OWNER_DEFECT', () => unanswered()),
    ),
  );
  const response = yield* Effect.sync(() => (isAssessment(answer) ? Option.some(answer) : Option.none())).pipe(
    containDefect('SOURCE_OWNER_DEFECT', () => unanswered()),
  );
  return Option.isNone(response) || (response.value.kind === 'CURRENT' && !echoes(response.value, question))
    ? yield* unanswered()
    : response.value;
});

const stateOf = (state: ReturnType<typeof invitationVerdictStateKey>) => SourceStateKeySchema.make(state);

/**
 * The source occurrence the invitation owner states: the occurrence is the proof, which is never revised, and its state is
 * the owner's assessment. A Current proof whose company has no approved name, or for which no claim link is configured,
 * is its own state, so it stops with that reason BEFORE any release is asked for, instead of being asked again like an
 * outage.
 */
export const invitationSourceOccurrenceAuthorityOver = (
  settings: CounterpartyInvitationOwnerSettings,
  transport: CounterpartyInvitationAssessmentTransport,
): SourceOccurrenceAuthorityService => ({
  read: Effect.fn('CommunicationsInvitationOwner.readOccurrence')(function* readProof(request) {
    const reading = yield* CurrentOwnerReading;
    if (Option.isNone(reading) || reading.value.original === undefined) {
      // no one binding of one recipient to ask about: nothing can be stated now
      return yield* new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' });
    }
    const { original, recipientRef } = reading.value;
    const { occurrenceId } = request.occurrence;
    const question = subjectOf({
      originalContact: original.originalContact,
      proofReference: occurrenceId,
      recipientRef,
      scope: original.scope,
    });
    if (Option.isNone(question)) {
      return yield* new SourceOccurrenceUnavailable({ reason: 'OCCURRENCE_UNKNOWN' });
    }
    const response = yield* assess(transport, settings, question.value).pipe(
      Effect.mapError((cause) =>
        failedBecause(new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' }), cause),
      ),
    );
    if (response.kind === 'UNCONFIRMED') {
      return yield* new SourceOccurrenceUnavailable({ reason: 'SOURCE_UNCONFIRMED' });
    }
    const verdict = Match.value(response).pipe(
      Match.when({ kind: 'REFUSED' }, ({ reason }) => reason),
      Match.when({ kind: 'CURRENT' }, ({ claimLinkTemplate, invitingCompanyName }) => {
        if (invitingCompanyName.kind !== 'APPROVED') {
          return 'COMPANY_NAME_MISSING' as const;
        }
        return claimLinkTemplate === 'CONFIGURED' ? ('CURRENT' as const) : ('CLAIM_LINK_MISSING' as const);
      }),
      Match.exhaustive,
    );
    return {
      latestRevision: 1,
      occurrenceId,
      state: stateOf(invitationVerdictStateKey(verdict)),
      tenantId: request.tenantId,
    };
  }),
});

/**
 * The Current gate of the ORIGINAL recipient and contact of one proof. Usable only while the owner would release it, with
 * the owner's mask of the original address; there is no way to be answered with another contact.
 */
export const invitationRecipientCurrentGateOver = (
  settings: CounterpartyInvitationOwnerSettings,
  transport: CounterpartyInvitationAssessmentTransport,
): RecipientCurrentGateService => ({
  check: Effect.fn('CommunicationsInvitationOwner.checkRecipient')(function* checkRecipient(query: RecipientGateQuery) {
    const unavailable = new RecipientAuthorityUnavailable({ authority: 'SOURCE_OWNER' });
    const { contact } = query;
    const question = subjectOf({
      originalContact: contact,
      proofReference: query.occurrence.occurrenceId,
      recipientRef: query.recipient.recipientRef,
      scope: query.scope,
    });
    const snapshotRef = issueRefOf(contact);
    if (query.sourceModule !== INVITATION.sourceModule || Option.isNone(question) || snapshotRef === undefined) {
      return yield* unavailable;
    }
    const response = yield* assess(transport, settings, question.value).pipe(
      Effect.mapError((cause) =>
        failedBecause(new RecipientAuthorityUnavailable({ authority: 'SOURCE_OWNER' }), cause),
      ),
    );
    if (response.kind === 'UNCONFIRMED') {
      return yield* unavailable;
    }
    if (response.kind === 'REFUSED') {
      return RecipientGateVerdict.Unusable({ reason: 'SOURCE_NO_LONGER_VALID' });
    }
    const endpoint: BoundEndpoint = {
      channel: 'email',
      contactRef: contact.contactRef,
      mask: response.endpointMask,
      snapshotRef,
    };
    return RecipientGateVerdict.Usable({ endpoint });
  }),
  checkTimeout: settings.checkTimeout,
});

/** The owner's closed refusal as the stop reason of a release: exactly what the type declares for its assessment. */
const releaseStopReasonOf = (reason: CounterpartyInvitationRefusal): StaleSourceReason =>
  ineligibleStateReasonOf(counterpartyInvitationType, invitationVerdictStateKey(reason));

const releaseUnavailable = (cause?: unknown) => {
  const failure = new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' });
  return cause === undefined ? failure : failedBecause(failure, cause);
};

const releaseQuestionOf = (request: ProtectedReleaseRequest) => {
  const { boundEndpoint, ownerSlots } = request;
  const { contactRef, snapshotRef } = boundEndpoint;
  if (
    request.sourceModule !== INVITATION.sourceModule ||
    snapshotRef === undefined ||
    ownerSlots.length !== 1 ||
    ownerSlots[0] !== INVITATION_PLACEHOLDERS.link
  ) {
    return Option.none<CounterpartyInvitationReleaseRequest>();
  }
  return subjectOf({
    originalContact: { contactRef, evidence: { kind: 'HISTORICAL_SNAPSHOT', snapshotRef } },
    proofReference: request.occurrence.occurrenceId,
    recipientRef: request.recipientRef,
    scope: request.recipientScope,
  }).pipe(Option.flatMap((subject) => decodeReleaseRequest({ ...subject, binding: request.binding })));
};

/** A reference of the owner's own vocabulary to an identity the owner echoed. */
const echoedRef = (resourceType: string, resourceId: string) =>
  decodeResourceRef({ moduleId: INVITATION.sourceModule, resourceId, resourceType }).pipe(
    Effect.mapError(releaseUnavailable),
  );

/**
 * What the owner released, as the port states it. The recipient and the contact come from what the OWNER ECHOES (its
 * invitation and proof), never from the request, and the binding is the echoed one, so an answer for another invitation,
 * proof or attempt reaches the D21 release checks as what it is. It has no span of its own: one would end with a defect of
 * reading the answer before the release contains it.
 */
const releasedOf = Effect.fnUntraced(function* released(
  request: ProtectedReleaseRequest,
  response: Extract<CounterpartyInvitationReleaseResponse, { readonly kind: 'RELEASED' }>,
) {
  const [contactRef, recipientRef] = yield* Effect.all(
    [
      echoedRef(INVITATION.contactResourceType, response.proofReference),
      echoedRef(INVITATION.recipientResourceType, response.invitationId),
    ],
    { concurrency: 1 },
  );
  const { snapshotRef } = request.boundEndpoint;
  const endpoint = { address: response.endpoint, channel: 'email', contactRef };
  const companyName = request.ownerValueNames.includes(INVITATION_PLACEHOLDERS.companyName)
    ? {
        [INVITATION_PLACEHOLDERS.companyName]: Redacted.make({
          kind: 'text' as const,
          value: response.invitingCompanyName,
        }),
      }
    : {};
  return ProtectedReleaseAnswer.Released({
    binding: response.binding,
    endpoint: snapshotRef === undefined ? endpoint : { ...endpoint, snapshotRef },
    ownerSlots: new Map([[INVITATION_PLACEHOLDERS.link, response.claimLink]]),
    ownerValues: companyName,
    recipientRef,
  });
});

const releaseCaseOf = (request: ProtectedReleaseRequest, answer: CounterpartyInvitationReleaseResponse) =>
  Match.value(answer).pipe(
    Match.when({ kind: 'REFUSED' }, ({ reason }) =>
      Effect.succeed(ProtectedReleaseAnswer.Refused({ reason: releaseStopReasonOf(reason) })),
    ),
    // not visible as committed: nothing released and nothing proven, so it is asked again
    Match.when({ kind: 'UNCONFIRMED' }, () =>
      Effect.fail(new ProtectedReleaseUnavailable({ reason: 'SOURCE_UNCONFIRMED' })),
    ),
    Match.when({ kind: 'RELEASED' }, (response) => releasedOf(request, response)),
    Match.exhaustive,
  );

/**
 * The protected release of ONE attempt (#1662, #1663), asked only under the authority of the handoff delivery and bounded
 * by its own deadline. A defect of the transport or of its answer is contained before the span of the release ends.
 */
export const invitationProtectedReleaseOver = (
  settings: CounterpartyInvitationOwnerSettings,
  transport: CounterpartyInvitationReleaseTransport,
): ProtectedReleaseService => ({
  release: Effect.fn('CommunicationsInvitationOwner.release')(function* releaseOnce(
    request: ProtectedReleaseRequest,
  ): Effect.fn.Return<ProtectedReleaseCase, ProtectedReleaseUnavailable> {
    const call = yield* CurrentOwnerCall;
    const question = releaseQuestionOf(request);
    if (Option.isNone(call) || !call.value.mayAsk('INVITATION_RELEASE') || Option.isNone(question)) {
      return yield* releaseUnavailable();
    }
    return yield* Effect.suspend(() => transport(question.value, call.value)).pipe(
      Effect.timeoutOption(settings.checkTimeout),
      Effect.mapError(releaseUnavailable),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(releaseUnavailable()),
          onSome: (answer) => releaseCaseOf(request, answer),
        }),
      ),
      containDefect('PROTECTED_RELEASE_DEFECT', () => releaseUnavailable()),
    );
  }),
});

/** The owner's PUBLIC assessment Read through its generated client, with a fresh delegated assertion on every ask. */
export const invitationAssessmentTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): CounterpartyInvitationAssessmentTransport =>
  (request, call) =>
    delegatedToCustomerContext(crypto, call, {
      ask: 'INVITATION_ASSESSMENT',
      declarationKey: ASSESSMENT_DECLARATION_KEY,
      decodedRequest: request,
    }).pipe(
      Effect.flatMap(({ authorization, options }) =>
        executeCounterpartyInvitationAssessmentWithAuthorization(request, authorization, call.correlation(), options),
      ),
    );

/** The owner's PUBLIC protected-release Read through its generated client, with a fresh delegated assertion each time. */
export const invitationReleaseTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): CounterpartyInvitationReleaseTransport =>
  (request, call) =>
    delegatedToCustomerContext(crypto, call, {
      ask: 'INVITATION_RELEASE',
      declarationKey: RELEASE_DECLARATION_KEY,
      decodedRequest: request,
    }).pipe(
      Effect.flatMap(({ authorization, options }) =>
        executeCounterpartyInvitationReleaseWithAuthorization(request, authorization, call.correlation(), options),
      ),
    );
