import { executePortalAuthIssuanceSourceWithAuthorization } from '@app/portal-auth-contracts/portal-auth-issuance-source/client';
import {
  PortalAuthIssuanceSourceRequestSchema,
  PortalAuthIssuanceSourceResponseSchema,
} from '@app/portal-auth-contracts/portal-auth-issuance-source';
import type {
  PortalAuthIssuanceSourceRequest,
  PortalAuthIssuanceSourceResponse,
} from '@app/portal-auth-contracts/portal-auth-issuance-source';
import { executePortalAuthProtectedReleaseWithAuthorization } from '@app/portal-auth-contracts/portal-auth-protected-release/client';
import { PortalAuthProtectedReleaseRequestSchema } from '@app/portal-auth-contracts/portal-auth-protected-release';
import type {
  PortalAuthProtectedReleaseRequest,
  PortalAuthProtectedReleaseResponse,
} from '@app/portal-auth-contracts/portal-auth-protected-release';
import {
  PORTAL_AUTH_RESOURCE_TYPE,
  portalAuthCommunicationPurposeOf,
  PortalAuthEmailFlowSchema,
} from '@app/portal-auth-contracts/portal-auth-issuance';
import { acquireDelegatedGatewayContext } from '@app/shared-contracts/gateway-context-server';
import { Data, Effect, Layer, Match, Option, Schema } from 'effect';
import type { Duration } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import { sourceVerdictStateKey } from '../domain/catalog/approved-registry.ts';
import { CommunicationResourceRefSchema, SourceStateKeySchema } from '../domain/catalog/vocabulary.ts';
import { containDefect } from '../domain/handoff/defect-containment.ts';
import { ProtectedRelease, ProtectedReleaseAnswer } from '../domain/handoff/protected-release.ts';
import type {
  ProtectedReleaseCase,
  ProtectedReleaseRequest,
  ProtectedReleaseService,
} from '../domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../domain/handoff/protected-release-errors.ts';
import { safeCauseOf } from '../domain/intake/safe-cause.ts';
import { SourceOccurrenceAuthority } from '../domain/intake/source-authority.ts';
import type { SourceOccurrenceAuthorityService } from '../domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../domain/intake/source-authority-errors.ts';
import { RecipientAuthorityUnavailable } from '../domain/recipient/current-gate-errors.ts';
import { RecipientCurrentGate, RecipientGateVerdict } from '../domain/recipient/current-gate.ts';
import type { RecipientCurrentGateService, RecipientGateQuery } from '../domain/recipient/current-gate.ts';
import type { BoundEndpoint } from '../domain/recipient/original-binding.ts';
import { CurrentOwnerCall } from './owner-call.ts';
import type { OwnerCall } from './owner-call.ts';
import type { OwnerAsk } from '../handoff/requirement-keys.ts';
import { askOncePerReading, CurrentOwnerReading, OwnerAnswerUnavailable } from './owner-reading.ts';

/**
 * The live owner adapters of the three Portal Auth message types (#1406): Auth is the SOLE source owner of the issuance, so
 * Communications asks it again, at the decision and before every handoff, through Auth's two PUBLISHED owner Reads and never
 * reads Auth's tables, store or private source. Each ask is made under the authority of the operation in progress with a FRESH
 * audience-scoped assertion, so no credential of Communications' own is used and no answer outlives one owner reading.
 *
 * - The SAFE assessment (`portal-auth-issuance-source`) answers Auth's verdict, the account binding and a mask. One answer
 *   feeds both the source and the recipient gate of one reading (#1632). An endpoint built from it is BOUND only (which
 *   contact, and its mask): it never has, stores or invents an address.
 * - The PROTECTED release (`portal-auth-protected-release`) answers the original address and the one slot value of ONE
 *   attempt, only to the handoff worker (#1632, #1633). The answer stays in memory for that preparation.
 *
 * Auth alone judges its lifecycle: Communications receives verdicts and reasons and keeps no copy of Auth's states.
 */

/** Auth's own names, as its published vocabulary states them: its module is the one source these adapters answer for. */
const PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE = 'commerce.customer-context';

/** The topology app of the owner and the declarations of its Reads (the published Reads' own keys). */
const PORTAL_AUTH_AUDIENCE = 'commerce-customer-context';
const PORTAL_AUTH_DECLARATION_KEY = 'commerce.customer-context.portal-auth-issuance-source.read';
const PORTAL_AUTH_RELEASE_DECLARATION_KEY = 'commerce.customer-context.portal-auth-protected-release.read';

/** A failed owner call: a published problem with its status, or any other failure to answer. */
type OwnerCallFailure = Error | { readonly status: number };

/**
 * How ONE question reaches Auth under the authority of the operation in progress. The production transport is Auth's public Read
 * through its generated client with a fresh delegated assertion; it is the only part a composition replaces, so the question,
 * the decoding of the answer and the verdict are always the code below.
 */
export type PortalAuthOwnerTransport = (
  request: PortalAuthIssuanceSourceRequest,
  call: OwnerCall,
) => Effect.Effect<unknown, OwnerCallFailure>;

/** How ONE protected release is asked of Auth; the production transport is its published Read through the generated client. */
export type PortalAuthReleaseTransport = (
  request: PortalAuthProtectedReleaseRequest,
  call: OwnerCall,
) => Effect.Effect<PortalAuthProtectedReleaseResponse, OwnerCallFailure>;

/** The settings a deployment decides: the deadline of one ask; the domain has no default on purpose. */
export interface PortalAuthOwnerSettings {
  readonly checkTimeout: Duration.Input;
}

const decodeRequest = Schema.decodeUnknownOption(PortalAuthIssuanceSourceRequestSchema, { onExcessProperty: 'error' });
const decodeResponse = Schema.decodeUnknownOption(PortalAuthIssuanceSourceResponseSchema, {
  onExcessProperty: 'error',
});

/** One ask that produced no usable answer: no authority to ask under, no issuance to ask about, or an owner that did not answer. */
class PortalAuthOwnerAskFailed extends Data.TaggedError('PortalAuthOwnerAskFailed')<{
  readonly reason: 'NO_AUTHORITY' | 'NOT_AN_ISSUANCE' | 'OWNER_UNAVAILABLE';
}> {}

/** A typed failure that keeps only the SAFE kind of the failure it replaces: a failed call can carry the exact request. */
const failedBecause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  Object.defineProperty(failure, 'cause', { enumerable: false, value: safeCauseOf(cause) });

const askFailed = (reason: PortalAuthOwnerAskFailed['reason'], cause?: unknown) =>
  cause === undefined
    ? new PortalAuthOwnerAskFailed({ reason })
    : failedBecause(new PortalAuthOwnerAskFailed({ reason }), cause);

interface PortalAuthQuestion {
  readonly issuanceRef: string;
  /** The Auth account the message is addressed to; absent when no one account can be named. */
  readonly recipientSubjectId?: string;
}

/** An owner that did not answer, keeping only the safe kind of why. */
const unanswered = (cause: unknown) => failedBecause(new OwnerAnswerUnavailable(), cause);

/**
 * One ask: the request the published contract accepts, the answer it publishes, or nothing. A refused request names no issuance
 * Auth could know; an answer that does not decode names no fact. Neither is ever read as a verdict.
 *
 * A defect of the transport or of its answer may hold the request or what Auth said, and a span keeps the cause it ends with,
 * so it is contained here, inside every span of this adapter and of the reading (#1636).
 */
const askAuth = Effect.fn('CommunicationsPortalAuthOwner.ask')(function* ask(
  transport: PortalAuthOwnerTransport,
  settings: PortalAuthOwnerSettings,
  question: PortalAuthQuestion,
) {
  const call = yield* CurrentOwnerCall;
  if (Option.isNone(call)) {
    return yield* askFailed('NO_AUTHORITY');
  }
  const request = decodeRequest(question);
  if (Option.isNone(request)) {
    return yield* askFailed('NOT_AN_ISSUANCE');
  }
  // asked once per owner reading for one issuance and account, so the source and the recipient projection come from ONE
  // answer (#1632); the next reading, redelivery and restart ask again
  const answer = yield* askOncePerReading(
    // an issuance reference holds no `|`, so the subject, which comes last, can never make two questions read alike
    `${PORTAL_AUTH_DECLARATION_KEY}|${request.value.issuanceRef}|${request.value.recipientSubjectId ?? ''}`,
    // suspended, so the owner is reached only by the one asker that really asks
    Effect.suspend(() => transport(request.value, call.value)).pipe(
      Effect.mapError(unanswered),
      Effect.timeoutOrElse({
        duration: settings.checkTimeout,
        orElse: () => Effect.fail(new OwnerAnswerUnavailable()),
      }),
      containDefect('SOURCE_OWNER_DEFECT', () => new OwnerAnswerUnavailable()),
    ),
  ).pipe(Effect.mapError((cause) => askFailed('OWNER_UNAVAILABLE', cause)));
  // reading the answer is where a hostile one would throw
  const response = yield* Effect.sync(() => decodeResponse(answer)).pipe(
    containDefect('SOURCE_OWNER_DEFECT', () => askFailed('OWNER_UNAVAILABLE')),
  );
  return Option.isNone(response) ? yield* askFailed('OWNER_UNAVAILABLE') : response.value;
});

/** The facts of the issuance and account the question named; an answer about anything else is no answer. */
const factsOf = (response: PortalAuthIssuanceSourceResponse, question: PortalAuthQuestion) =>
  response.kind === 'FACTS' &&
  response.binding.issuanceRef === question.issuanceRef &&
  response.binding.recipientSubjectId === question.recipientSubjectId
    ? Option.some(response)
    : Option.none();

/**
 * The source occurrence Auth states: the occurrence is the issuance, its state is Auth's verdict on it, and an issuance is
 * never revised. Only Auth's own module answers; another source has no adapter, so it is an unavailable owner.
 */
export const portalAuthSourceOccurrenceAuthorityOver = (
  settings: PortalAuthOwnerSettings,
  transport: PortalAuthOwnerTransport,
): SourceOccurrenceAuthorityService => ({
  read: Effect.fn('CommunicationsPortalAuthOwner.readOccurrence')(function* readIssuance(request) {
    if (request.source.moduleKey !== PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE) {
      return yield* new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' });
    }
    const issuanceRef = request.occurrence.occurrenceId;
    // the account of the reading, so that this one answer is also the recipient gate's
    const reading = yield* CurrentOwnerReading;
    const question: PortalAuthQuestion = Option.match(reading, {
      onNone: () => ({ issuanceRef }),
      onSome: ({ recipientRef }) => ({ issuanceRef, recipientSubjectId: recipientRef.resourceId }),
    });
    const response = yield* askAuth(transport, settings, question).pipe(
      Effect.mapError((failure) =>
        failedBecause(
          new SourceOccurrenceUnavailable({
            reason: failure.reason === 'NOT_AN_ISSUANCE' ? 'OCCURRENCE_UNKNOWN' : 'OWNER_UNAVAILABLE',
          }),
          failure,
        ),
      ),
    );
    const stated = { occurrenceId: issuanceRef, tenantId: request.tenantId };
    // another account's issuance is a known occurrence that cannot lead to this message, never an unknown one
    if (response.kind === 'FOREIGN_RECIPIENT') {
      return {
        ...stated,
        latestRevision: request.occurrence.revision,
        state: SourceStateKeySchema.make(sourceVerdictStateKey('FOREIGN_RECIPIENT')),
      };
    }
    const facts = factsOf(response, question);
    if (Option.isNone(facts)) {
      return yield* new SourceOccurrenceUnavailable({ reason: 'OCCURRENCE_UNKNOWN' });
    }
    const { latestRevision, verdict } = facts.value;
    return {
      ...stated,
      latestRevision,
      state: SourceStateKeySchema.make(sourceVerdictStateKey(verdict.kind === 'CURRENT' ? 'CURRENT' : verdict.reason)),
    };
  }),
});

/**
 * Whether the contact is the endpoint of the occurrence's own issuance. Auth keeps several issuances of one account live at
 * once, so another one answers Current too; only this keeps the released secret the one the intent is about (#1632, #1633).
 */
const isEndpointOfOccurrence = (
  contactRef: { readonly resourceId: string },
  occurrence: { readonly occurrenceId: string },
): boolean => contactRef.resourceId === occurrence.occurrenceId;

/**
 * The Current gate of the ORIGINAL recipient and endpoint: usable only while Auth's verdict is Current and its original
 * endpoint is still bound to the named account. The query names the original contact only, so there is no way to ask about, or
 * to be answered with, a replacement contact. Usable answers echo the contact and snapshot Auth resolved.
 */
export const portalAuthRecipientCurrentGateOver = (
  settings: PortalAuthOwnerSettings,
  transport: PortalAuthOwnerTransport,
): RecipientCurrentGateService => ({
  check: Effect.fn('CommunicationsPortalAuthOwner.checkRecipient')(function* checkRecipient(query: RecipientGateQuery) {
    const unavailable = new RecipientAuthorityUnavailable({ authority: 'SOURCE_OWNER' });
    const { contact } = query;
    // only Auth's own endpoint, evidenced by the issuance-time snapshot or the authoritative reference, is Auth's to answer
    if (
      query.sourceModule !== PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE ||
      contact.contactRef.moduleId !== PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE ||
      contact.contactRef.resourceType !== PORTAL_AUTH_RESOURCE_TYPE.endpoint ||
      contact.evidence.kind === 'VERSIONED_SNAPSHOT'
    ) {
      return yield* unavailable;
    }
    if (!isEndpointOfOccurrence(contact.contactRef, query.occurrence)) {
      return RecipientGateVerdict.Unusable({ reason: 'ORIGINAL_ENDPOINT_UNUSABLE' });
    }
    const question = {
      issuanceRef: contact.contactRef.resourceId,
      recipientSubjectId: query.recipient.recipientRef.resourceId,
    };
    const response = yield* askAuth(transport, settings, question).pipe(
      Effect.mapError((failure) =>
        failedBecause(new RecipientAuthorityUnavailable({ authority: 'SOURCE_OWNER' }), failure),
      ),
    );
    if (response.kind === 'FOREIGN_RECIPIENT') {
      // the issuance belongs to another account: nothing answers for this recipient
      return RecipientGateVerdict.Unusable({ reason: 'SOURCE_NO_LONGER_VALID' });
    }
    const facts = factsOf(response, question);
    if (Option.isNone(facts)) {
      return yield* unavailable;
    }
    if (facts.value.verdict.kind !== 'CURRENT') {
      return RecipientGateVerdict.Unusable({ reason: 'SOURCE_NO_LONGER_VALID' });
    }
    const original = facts.value.originalEndpoint;
    if (original?.kind !== 'CURRENT') {
      return RecipientGateVerdict.Unusable({ reason: 'ORIGINAL_ENDPOINT_UNUSABLE' });
    }
    // the owner echoes the snapshot it resolved, exactly as the contact binding names it
    const endpoint: BoundEndpoint = { channel: 'email', contactRef: contact.contactRef, mask: original.mask };
    return RecipientGateVerdict.Usable({
      endpoint:
        contact.evidence.kind === 'HISTORICAL_SNAPSHOT'
          ? { ...endpoint, snapshotRef: contact.evidence.snapshotRef }
          : endpoint,
    });
  }),
  checkTimeout: settings.checkTimeout,
});

const releaseUnavailable = (cause?: unknown) => {
  const failure = new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' });
  return cause === undefined ? failure : failedBecause(failure, cause);
};

const decodeReleaseRequest = Schema.decodeUnknownOption(PortalAuthProtectedReleaseRequestSchema, {
  onExcessProperty: 'error',
});
const decodeResourceRef = Schema.decodeUnknownEffect(CommunicationResourceRefSchema);

/**
 * The one question Auth can be asked for this release: its own module, one of its flows, exactly the type's one slot and the
 * issuance that is the occurrence itself.
 */
const releaseQuestionOf = (request: ProtectedReleaseRequest) => {
  const flow = PortalAuthEmailFlowSchema.literals.find(
    (candidate) => portalAuthCommunicationPurposeOf(candidate) === request.purpose,
  );
  const [slot, ...others] = request.ownerSlots;
  if (
    request.sourceModule !== PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE ||
    others.length > 0 ||
    !isEndpointOfOccurrence(request.boundEndpoint.contactRef, request.occurrence)
  ) {
    return Option.none<PortalAuthProtectedReleaseRequest>();
  }
  // the issuance is the original contact's; whether the slot is that flow's is Auth's to refuse
  return decodeReleaseRequest({
    binding: request.binding,
    flow,
    issuanceRef: request.boundEndpoint.contactRef.resourceId,
    recipientSubjectId: request.recipientRef.resourceId,
    slot,
  });
};

/** A reference of Auth's own vocabulary to an identity Auth echoed. */
const echoedRef = (resourceType: string, resourceId: string) =>
  decodeResourceRef({ moduleId: PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE, resourceId, resourceType }).pipe(
    Effect.mapError(releaseUnavailable),
  );

/**
 * What Auth released, as the port states it. Every identity comes from what AUTH ECHOES, never from the request, so a release
 * for another issuance, account, attempt or slot reaches the D21 release checks as what it is. This adapter refuses nothing.
 * It has no span of its own: one would end with a defect of reading the answer before the release contains it.
 */
const releasedOf = Effect.fnUntraced(function* released(
  request: ProtectedReleaseRequest,
  response: Extract<PortalAuthProtectedReleaseResponse, { readonly kind: 'RELEASED' }>,
) {
  const [contactRef, snapshotRef, recipientRef] = yield* Effect.all(
    [
      echoedRef(PORTAL_AUTH_RESOURCE_TYPE.endpoint, response.issuanceRef),
      echoedRef(PORTAL_AUTH_RESOURCE_TYPE.issuance, response.issuanceRef),
      echoedRef(PORTAL_AUTH_RESOURCE_TYPE.account, response.recipientSubjectId),
    ],
    { concurrency: 1 },
  );
  const endpoint = { address: response.endpoint, channel: 'email', contactRef };
  return ProtectedReleaseAnswer.Released({
    binding: response.binding,
    // the issuance-time snapshot is named only where the bound endpoint is evidenced by one
    endpoint: request.boundEndpoint.snapshotRef === undefined ? endpoint : { ...endpoint, snapshotRef },
    ownerSlots: new Map([[response.slot, response.value]]),
    ownerValues: {},
    recipientRef,
  });
});

/** Auth's answer as the port's own case. */
const releaseCaseOf = (request: ProtectedReleaseRequest, answer: PortalAuthProtectedReleaseResponse) =>
  Match.value(answer).pipe(
    Match.when({ kind: 'REFUSED' }, ({ reason }) => Effect.succeed(ProtectedReleaseAnswer.Refused({ reason }))),
    Match.when({ kind: 'RELEASED' }, (response) => releasedOf(request, response)),
    Match.exhaustive,
  );

/**
 * Auth's protected release of ONE attempt (#1632, #1633), asked only under the authority of the handoff delivery and bounded by
 * its own deadline. A refusal carries Auth's own closed reason; an Auth that cannot answer is unavailable, never a refusal.
 * A defect of the transport or of its answer is contained before the span of the release ends: it may hold either (#1636).
 */
export const portalAuthProtectedReleaseOver = (
  settings: PortalAuthOwnerSettings,
  transport: PortalAuthReleaseTransport,
): ProtectedReleaseService => ({
  release: Effect.fn('CommunicationsPortalAuthOwner.release')(function* releaseOnce(
    request: ProtectedReleaseRequest,
  ): Effect.fn.Return<ProtectedReleaseCase, ProtectedReleaseUnavailable> {
    const call = yield* CurrentOwnerCall;
    const question = releaseQuestionOf(request);
    if (Option.isNone(call) || !call.value.mayAsk('AUTH_PROTECTED_RELEASE') || Option.isNone(question)) {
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

/** The two Portal Auth owner ports over one transport: the explicit composition a test or a deployment supplies. */
export const portalAuthOwnerPortsOver = (settings: PortalAuthOwnerSettings, transport: PortalAuthOwnerTransport) =>
  Layer.mergeAll(
    Layer.succeed(SourceOccurrenceAuthority, portalAuthSourceOccurrenceAuthorityOver(settings, transport)),
    Layer.succeed(RecipientCurrentGate, portalAuthRecipientCurrentGateOver(settings, transport)),
  );

/** The protected release over one transport, composed beside the two gates by the handoff worker only. */
export const portalAuthProtectedReleaseLayer = (
  settings: PortalAuthOwnerSettings,
  transport: PortalAuthReleaseTransport,
) => Layer.succeed(ProtectedRelease, portalAuthProtectedReleaseOver(settings, transport));

/** A fresh delegated assertion for ONE question to Auth, under the authority of the operation in progress. */
const delegatedToAuth = (
  crypto: SecureRandom.SecureRandom['Service'],
  call: OwnerCall,
  question: {
    readonly ask: OwnerAsk;
    readonly declarationKey: string;
    readonly decodedRequest: PortalAuthIssuanceSourceRequest | PortalAuthProtectedReleaseRequest;
  },
) =>
  acquireDelegatedGatewayContext(
    {
      audience: PORTAL_AUTH_AUDIENCE,
      legalEntityScope: 'subject',
      requestCorrelation: call.correlation(),
      subject: call.subjectFor(question),
    },
    crypto,
  ).pipe(
    Effect.map(({ apiBaseUrl, authorization, compositionRevision }) => ({
      authorization,
      options: { baseUrl: new URL(apiBaseUrl), compositionRevision },
    })),
  );

/**
 * Auth's PUBLIC Read through its generated client, with a fresh delegated assertion on EVERY ask under the authority of the
 * operation in progress (`CurrentOwnerCall`), naming the exact declaration of the Read it asks.
 */
export const portalAuthOwnerTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): PortalAuthOwnerTransport =>
  (request, call) =>
    delegatedToAuth(crypto, call, {
      ask: 'AUTH_ISSUANCE_SOURCE',
      declarationKey: PORTAL_AUTH_DECLARATION_KEY,
      decodedRequest: request,
    }).pipe(
      Effect.flatMap(({ authorization, options }) =>
        executePortalAuthIssuanceSourceWithAuthorization(request, authorization, call.correlation(), options),
      ),
    );

/** Auth's PUBLIC protected-release Read through its generated client, with a fresh delegated assertion on every release. */
export const portalAuthReleaseTransportLive =
  (crypto: SecureRandom.SecureRandom['Service']): PortalAuthReleaseTransport =>
  (request, call) =>
    delegatedToAuth(crypto, call, {
      ask: 'AUTH_PROTECTED_RELEASE',
      declarationKey: PORTAL_AUTH_RELEASE_DECLARATION_KEY,
      decodedRequest: request,
    }).pipe(
      Effect.flatMap(({ authorization, options }) =>
        executePortalAuthProtectedReleaseWithAuthorization(request, authorization, call.correlation(), options),
      ),
    );
