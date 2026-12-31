/**
 * D3 (resolved): these end-to-end suites compose two verticals ONLY through their published testing seams.
 * Communications publishes `@app/communications/testing/source-owner-world` (its real intake, step and history Reads over
 * native PostgreSQL, with labelled doubles at every other owner's edge, plus the published Communication Request contract) and
 * Commerce Customer Context publishes `@app/commerce-customer-context/testing/portal-auth-communications` (its real Portal Auth
 * realms, protected handoff, outbox and relay). Neither seam imports the other vertical; the cross-owner glue in this folder is
 * the only place the two worlds meet, and it reaches no private file of either. A refactor of either vertical's private files
 * is absorbed by its seam; a change to a seam's shape is a change to a published testing contract.
 */
import {
  approvedMessageTypes,
  CommunicationRequestSchema,
  makeRuntimeDatabase,
  makeSourceOwnerWorld,
  messagingAdapterDouble,
  nativePlatform,
  standInDatabaseClock,
} from '@app/communications/testing/source-owner-world';
import type {
  CommunicationRequestEncoded,
  MessagingAdapterDouble,
  PortalAuthOwnerTransport,
  PortalAuthReleaseTransport,
  PreparedSubmission,
  PrivacyOwnerTransport,
  ProviderEvidenceCase,
} from '@app/communications/testing/source-owner-world';
import {
  communicationRequestWithPreVerificationPrivacy,
  makePortalAuthSource,
  PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE,
  PORTAL_AUTH_EMAIL_FLOWS,
  PortalAuthCommunicationUnavailable,
  portalAuthCommunicationPurposeOf,
  portalAuthIssuanceSourceAnswer,
  portalAuthProtectedReleaseAnswer,
  PortalAuthProtectedReleaseResponseSchema,
  PortalAuthIssuanceRefSchema,
  PORTAL_AUTH_RESOURCE_TYPE,
  portalAuthOwnerRenderedSlotOf,
  PreVerificationPrivacyBindingUnavailable,
} from '@app/commerce-customer-context/testing/portal-auth-communications';
import type {
  IssuanceLedgerProbe,
  PortalAuthEmailFlow,
  PortalAuthIntentSummary,
  PortalAuthSubmission,
  PreVerificationPrivacyTransportService,
} from '@app/commerce-customer-context/testing/portal-auth-communications';
import {
  makePreVerificationPrivacyNative,
  preVerificationPrivacyDatabaseLive,
} from '@app/privacy/testing/pre-verification-binding-native';
import type { PreVerificationPrivacyNative } from '@app/privacy/testing/pre-verification-binding-native';
import { TestClock } from 'effect/testing';
import { DateTime, Struct, Deferred, Effect, Layer, Option, Predicate, Redacted, Schema } from 'effect';
import type { Duration } from 'effect';
import { randomUUID } from 'node:crypto';

/**
 * TEST-ONLY world of the three Portal Auth e-mail flows (#1406). Everything on the Auth side is the REAL Auth source (see the
 * Portal Auth seam): a callback only commits its issuance and request; the suites' flow helpers then run ONE relay tick
 * (`world.relay`), as the production relay loop does within its interval, so a request reaches Communications only from the
 * committed outbox row. Everything on the Communications side is the REAL owner code (see the source-owner seam), and its
 * OWNER PORTS ARE THE PRODUCTION COMPOSITION (`communicationsOwnerPortsOver`): the source-occurrence authority and the recipient
 * gate are Communications' live Portal Auth adapters asking Auth's published Read, and the Privacy gate is Communications' live
 * adapter asking the REAL Privacy owner. This world accepts no source-authority, recipient-gate or Privacy-gate port (T1-04).
 *
 * REAL Privacy (always): Auth's REAL pre-verification binding asks Privacy's bind Action body, and the gate asks Privacy's
 * eligibility Read body, over Privacy's own table in native PostgreSQL as the runtime role (row-level security on). What is NOT
 * run there: the HTTP gateway, the access gate with SpiceDB and D1 (the production principal Auth would call Privacy under).
 * The Privacy POLICY values are FICTIONAL: no Privacy purpose, controller, scope or legal basis is approved for any Auth flow.
 *
 * LABELLED DOUBLES (each stands at the edge of ANOTHER owner and proves how that edge is READ, never that it answers so):

 * - the source worker's two steps run in process: Auth's REAL binding over REAL Privacy, and the REAL function that adds
 *   Privacy's references to the request (#1752). The scope declaration of Communications is the production one. A world with
 *   `evidencing: false` is Auth's composition without a transport to Privacy: the request carries no references and nothing
 *   is declared;
 * - the transports of Communications' Auth adapters to Auth's two published Reads run the Reads' REAL answer bodies in process
 *   (the safe assessment, and the protected release carried through the published wire form): the generated HTTP client, the
 *   Shell delegated assertion and the Read's admission of its caller are NOT run here;
 * - the trusted recipient language is production's (none established, so `cs`); a suite that needs a trusted language asks for
 *   `recipientLanguage: 'LABELLED_DOUBLE'`, because no owner publishes one (R-D12);
 * - the relay's transport to the public Action is in process: the request is decided by the REAL handler under the sealed
 *   registered-source-worker principal of `commerce.customer-context` (the carrier the production Outbox Worker obtains), with
 *   no HTTP gateway between them (the HTTP leg is proven in `production-http-authorization.test.ts`);
 * - the Messaging Adapter (step 22) "sends" the prepared submission into an in-memory mailbox with a scripted provider answer.
 *   It is NOT delivery evidence;
 * - every Tenant revision below is clearly FICTIONAL and labelled so; a Portal Auth language the suite seeds no revision
 *   for has no text at all: only a revision an administrator activated is used (#1398, R-D1), so its message is not sent.
 */

export const FICTIONAL_COPY = '[FICTIONAL TEST COPY]';

const decodeRequest = Schema.decodeUnknownSync(CommunicationRequestSchema);
const decodeIssuanceRef = Schema.decodeUnknownSync(PortalAuthIssuanceRefSchema);

export const flowOfPurpose = (purpose: string): PortalAuthEmailFlow | undefined =>
  PORTAL_AUTH_EMAIL_FLOWS.find((flow) => portalAuthCommunicationPurposeOf(flow) === purpose);

/** One message the labelled provider double was handed: the only place a secret and an address legitimately exist together. */
export interface Mail {
  readonly flow: PortalAuthEmailFlow;
  readonly html: Redacted.Redacted;
  readonly intentId: string;
  readonly language: string;
  readonly subject: string;
  readonly text: Redacted.Redacted;
  readonly to: Redacted.Redacted;
}

export interface AuthWorldOptions {
  /**
   * Whether Auth composes its REAL binding over the REAL Privacy owner (default) or the composition WITHOUT a transport to
   * Privacy (`false`, D1): no scope is declared, exactly as in production today.
   */
  readonly evidencing?: boolean;
  /** The languages with an own FICTIONAL revision; any other Portal Auth language has no text and its message is not sent. */
  readonly languages?: readonly ('cs' | 'en')[];
  readonly ledgerProbe?: IssuanceLedgerProbe;
  /**
   * The legal basis of the FICTIONAL Privacy policies. `CONSENT` is a basis that needs a Consent nobody can have given for an
   * unverified address, so the REAL Privacy owner answers INDETERMINATE. Default `CONTRACT`: ALLOWED while nothing blocks.
   */
  readonly legalBasis?: 'CONSENT' | 'CONTRACT';
  readonly mode?: 'A' | 'B';
  /** `LABELLED_DOUBLE` only for a suite that needs a trusted language: no owner publishes one (R-D12). */
  readonly recipientLanguage?: 'LABELLED_DOUBLE' | 'PRODUCTION';
  /** The languages the Tenant took over and then deactivated: no text is in force, nothing is sent. */
  readonly retiredLanguages?: readonly ('cs' | 'en')[];
  /** Approved types overriding the production catalog (a fictional recovery limit, for example). Default: production. */
  readonly types?: typeof approvedMessageTypes;
  /** `false`: the Privacy owner holds NO policy, so it refuses to bind. Default: one FICTIONAL policy per Auth flow. */
  readonly withPrivacyPolicies?: boolean;
}

/**
 * Each world opens its own Communications database. Only the platform and Privacy's runtime pool are shared. No Core
 * runtime runs the owner code here, so the test's clock stands in for the database clock Core gives it.
 */
export const worldServices = Layer.mergeAll(nativePlatform, preVerificationPrivacyDatabaseLive, standInDatabaseClock);

/** A FICTIONAL Privacy owner policy for one Auth flow in one Tenant, with no Legal Entity: test data, never a product value. */
const fictionalPolicy = (tenantId: string, flow: PortalAuthEmailFlow, legalBasis: 'CONSENT' | 'CONTRACT') =>
  ({
    channelRefs: ['email'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    legalBasisRef: `fictional-legal-basis:${legalBasis.toLowerCase()}`,
    policyRef: `fictional-policy:${flow}`,
    revision: 'fictional-r1',
    scope: {
      controllerRef: 'fictional-controller',
      dataCategoryRefs: ['fictional:contact'],
      operation: 'FICTIONAL_SEND_AUTH_MESSAGE',
      processingScopeRef: { scopeId: `fictional-scope:${flow}`, scopeType: 'privacy.processing-scope' },
      purposeRef: `fictional-purpose:${flow}`,
      purposeVersionId: 'fictional-purpose-v1',
      recipientRefs: ['fictional.communications'],
    },
    sourceModuleId: PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE,
    sourcePurposeRef: portalAuthCommunicationPurposeOf(flow),
    sourceResourceType: PORTAL_AUTH_RESOURCE_TYPE.account,
    tenantId,
    validUntil: '2099-01-01T00:00:00.000Z',
  }) as const;

const slotOf = portalAuthOwnerRenderedSlotOf;

/** Approved FICTIONAL revisions: one per Auth type and language, each declaring its secret slot as a required placeholder. */
const fictionalRevisionOf = (type: (typeof approvedMessageTypes)[number], language: 'cs' | 'en') =>
  Option.map(Option.fromNullishOr(flowOfPurpose(type.purpose)), (flow) => ({
    body: `${FICTIONAL_COPY} ${language} ${flow}\n\nOpen this: {{${slotOf(flow)}}}\n\nIgnore this message if you did not ask for it.`,
    requiredPlaceholders: [slotOf(flow)],
    subject: `${FICTIONAL_COPY} ${language} ${flow}`,
  }));

const SUBMIT_OPERATION = 'submit-communication-request';

/**
 * One Tenant with approved FICTIONAL Czech and English revisions of the three Portal Auth types, the Auth protected handoff
 * and the owner doubles, over the real Communications persistence.
 */
export const authWorld = Effect.fn('AuthCommunicationsWorld.make')(function* makeWorld(options: AuthWorldOptions = {}) {
  const types = options.types ?? approvedMessageTypes;
  const evidencing = options.evidencing !== false;
  const privacySeam = yield* Deferred.make<PreVerificationPrivacyNative>();
  /** Set when Privacy's configuration moved on: the eligibility Read answers from the newer policies from then on. */
  const reconfigured = { current: Option.none<PreVerificationPrivacyNative>() };
  const principalId = randomUUID();
  const tenantRef = { current: '' };
  const callAs = (callerAppId: string) => ({ callerAppId, principalId, tenantId: tenantRef.current });
  /** Every request either side put to Privacy (the bind and the eligibility Reads), so a suite can scan what crossed. */
  const privacyAsked: unknown[] = [];
  const privacyBindings: string[] = [];
  /** Set to make Privacy's own withdrawal land before the next eligibility answer: a prohibition Privacy itself records. */
  const prohibition = { pending: false };
  const withdrawAll = (privacy: PreVerificationPrivacyNative) =>
    Effect.forEach(
      [...new Set(privacyBindings)],
      (bindingRef) => privacy.withdraw(callAs('privacy'), { bindingRef, evidenceRef: 'fictional-dsr-case' }),
      { discard: true },
    );
  /** The status the eligibility Read fails with while set: Privacy unavailable (503) or refusing its caller (403). */
  const privacyOutage = { current: Option.none<number>() };
  // Communications' PRODUCTION Privacy gate asks Privacy's eligibility Read body as the verified calling module `communications`
  const privacyOwner: PrivacyOwnerTransport = (question) => {
    // this world asks Privacy only the pre-verification question; a source-processing one has no owner here
    if (question.kind !== 'PRE_VERIFICATION') {
      return Effect.fail(new Error('This world has no source-processing Privacy owner.'));
    }
    privacyAsked.push(question.request);
    if (Option.isSome(privacyOutage.current)) {
      return Effect.fail({ status: privacyOutage.current.value });
    }
    return Option.match(reconfigured.current, {
      onNone: () => Deferred.await(privacySeam),
      onSome: Effect.succeed,
    }).pipe(
      Effect.tap((privacy) =>
        prohibition.pending
          ? withdrawAll(privacy).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  prohibition.pending = false;
                }),
              ),
            )
          : Effect.void,
      ),
      Effect.flatMap((privacy) => privacy.eligibility(callAs('communications'), question.request)),
      Effect.mapError((cause) => ({ cause, status: 503 })),
    );
  };
  // Auth's REAL binding asks Privacy's bind Action body as the verified calling module `commerce-customer-context`
  const bindingTransport: PreVerificationPrivacyTransportService = {
    bind: (payload) =>
      Deferred.await(privacySeam).pipe(
        Effect.tap(() => Effect.sync(() => privacyAsked.push(payload))),
        Effect.flatMap((privacy) => privacy.bind(callAs('commerce-customer-context'), payload)),
        Effect.tap((bound) => Effect.sync(() => privacyBindings.push(bound.bindingRef))),
        Effect.mapError(
          (failure) =>
            new PreVerificationPrivacyBindingUnavailable({
              reason: Predicate.isTagged(failure, 'PreVerificationBindingRejected')
                ? 'PRIVACY_REFUSED'
                : 'PRIVACY_UNAVAILABLE',
            }),
        ),
      ),
  };

  const owner = yield* makeSourceOwnerWorld(yield* makeRuntimeDatabase(), {
    languages: options.languages ?? ['cs', 'en'],
    ...Struct.pick(options, ['mode', 'recipientLanguage', 'retiredLanguages']),
    privacyOwner,
    revisionOf: fictionalRevisionOf,
    types,
  });
  const { tenantId } = owner;
  tenantRef.current = tenantId;
  const policiesAt = (revision: string) =>
    options.withPrivacyPolicies === false
      ? []
      : PORTAL_AUTH_EMAIL_FLOWS.map((flow) => ({
          ...fictionalPolicy(tenantId, flow, options.legalBasis ?? 'CONTRACT'),
          revision,
        }));
  const privacy = yield* makePreVerificationPrivacyNative(policiesAt('fictional-r1'));
  yield* Deferred.succeed(privacySeam, privacy);
  const auth = yield* makePortalAuthSource({
    evidencing,
    ledgerProbe: options.ledgerProbe,
    privacyTransport: evidencing ? bindingTransport : undefined,
    tenantId,
  });

  /** Every question Communications' PRODUCTION Auth adapters put to Auth's published Read, in order. */
  const authAsked: Parameters<PortalAuthOwnerTransport>[0][] = [];
  const mailbox: Mail[] = [];
  const submissions: { readonly request: CommunicationRequestEncoded; readonly submission: PortalAuthSubmission }[] =
    [];
  const outboxes: (readonly { readonly payloadJson: unknown; readonly topic: string }[])[] = [];
  const providerAnswer = {
    current: (_message: PreparedSubmission): ProviderEvidenceCase => ({
      kind: 'ACCEPTED',
      providerKey: 'fixture-provider',
      providerRef: 'fictional-ref',
    }),
  };
  const unavailableSubject = { current: false };
  /** The intake ADMITS the request and stores its decision, but the caller sees only "unavailable": a timeout after admission. */
  const lostAnswerSubject = { current: false };

  /**
   * How the PRODUCTION Communications adapters reach Auth's published owner Read: the Read's REAL answer body over the
   * protected handoff of the CURRENT Auth process. The generated HTTP client and the Shell delegated assertion are not run.
   */
  const portalAuth: PortalAuthOwnerTransport = (question) => {
    authAsked.push(question);
    return portalAuthIssuanceSourceAnswer(question, { handoff: Option.some(auth.handoff) }).pipe(
      Effect.mapError(() => ({ status: 503 })),
    );
  };

  /**
   * What the source worker submits (#1752): it binds the issuance's account first and adds Privacy's references to the
   * request; when Privacy binds nothing the request goes on without them, as in production.
   */
  const withPrivacyReferences = Effect.fnUntraced(function* withReferences(request: CommunicationRequestEncoded) {
    const issuance = yield* auth.handoff
      .issuanceOf(decodeIssuanceRef(request.occurrence.occurrenceId))
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(issuance)) {
      return request;
    }
    const bound = yield* auth.binding.bind(issuance.value).pipe(Effect.option);
    return Option.match(bound, {
      onNone: () => request,
      onSome: (binding) => communicationRequestWithPreVerificationPrivacy(request, binding),
    });
  });

  /** Every release Communications' PRODUCTION release adapter asked Auth for, in order. */
  const releaseAsked: Parameters<PortalAuthReleaseTransport>[0][] = [];
  /** Set to make the release Read of Auth unreachable, as an outage between the assessment and the release would. */
  const releaseOutage = { current: false };
  /** What happens in Auth between the safe assessment and the release: nothing, or what a suite makes Auth itself do. */
  const beforeRelease = { current: Effect.void } satisfies { current: Effect.Effect<void> };
  /** How the PRODUCTION release adapter reaches Auth's published release Read: its REAL answer body over the wire form. */
  const portalAuthRelease: PortalAuthReleaseTransport = (question) => {
    releaseAsked.push(question);
    if (releaseOutage.current) {
      return Effect.fail({ status: 503 });
    }
    return beforeRelease.current.pipe(
      Effect.andThen(
        Effect.suspend(() => portalAuthProtectedReleaseAnswer(question, { handoff: Option.some(auth.handoff) })),
      ),
      Effect.flatMap(Schema.encodeEffect(PortalAuthProtectedReleaseResponseSchema)),
      Effect.flatMap(Schema.decodeUnknownEffect(PortalAuthProtectedReleaseResponseSchema)),
      Effect.mapError(() => ({ status: 503 })),
    );
  };

  const intake = owner.intakeOnProduction({ portalAuth, portalAuthRelease });

  /** The Messaging Adapter double: it takes the prepared submission as it is and answers the scripted provider outcome. */
  const messageHandoff = messagingAdapterDouble((message) =>
    Effect.suspend(() => {
      const flow = flowOfPurpose(message.purpose);
      if (flow === undefined) {
        return Effect.succeed<ProviderEvidenceCase>({ kind: 'REJECTED', reason: 'provider_rejected' });
      }
      mailbox.push({
        flow,
        html: message.html ?? Redacted.make(''),
        intentId: message.intentId,
        language: message.template.language,
        subject: Redacted.value(message.subject),
        text: message.text,
        to: message.to,
      });
      return Effect.succeed(providerAnswer.current(message));
    }),
  );

  /** The relay's transport, in process: the REAL handler under the sealed registered-source-worker principal of the source module. */
  const submitter = {
    submit: (request: CommunicationRequestEncoded) =>
      Effect.gen(function* submit() {
        if (unavailableSubject.current) {
          return yield* new PortalAuthCommunicationUnavailable({ operation: SUBMIT_OPERATION });
        }
        const published = yield* withPrivacyReferences(request);
        const run = yield* intake
          .submit(decodeRequest(published), PORTAL_AUTH_COMMUNICATION_SOURCE_MODULE)
          .pipe(Effect.mapError(() => new PortalAuthCommunicationUnavailable({ operation: SUBMIT_OPERATION })));
        const { result } = run;
        const submission: PortalAuthSubmission =
          result.outcome === 'CONFLICT'
            ? { originalDecisionId: result.originalDecisionId, outcome: 'CONFLICT', requestId: result.requestId }
            : {
                decision:
                  result.decision.kind === 'NO_MESSAGE'
                    ? { kind: 'NO_MESSAGE', reason: result.decision.reason }
                    : {
                        intents: result.decision.intents.map(({ intentId, reason, status }): PortalAuthIntentSummary =>
                          reason === undefined ? { intentId, status } : { intentId, reason, status },
                        ),
                        kind: 'MESSAGE_INTENTS',
                      },
                decisionId: result.decisionId,
                outcome: 'DECIDED',
                replayed: result.replayed,
                requestId: result.requestId,
              };
        submissions.push({ request, submission });
        outboxes.push(run.outbox);
        if (lostAnswerSubject.current) {
          return yield* new PortalAuthCommunicationUnavailable({ operation: SUBMIT_OPERATION });
        }
        return submission;
      }),
  };

  return {
    attemptRows: owner.attemptRows,
    authAsked,
    beforeRelease,
    everyStoredRow: owner.everyStoredRow,
    /** The protected handoff of the CURRENT Auth process. */
    get handoff() {
      return auth.handoff;
    },
    historyOfRequest: owner.historyOfRequest,
    historyReads: owner.historyReads,
    intentRows: owner.intentRows,
    ledgerProbe: auth.ledgerProbe,
    lostAnswerSubject,
    mailbox,
    messageHandoff,
    outboxes,
    outboxRows: auth.outboxRows,
    /** The Privacy owner of the world, for a suite that withdraws or inspects a binding as Privacy itself would. */
    privacy,
    privacyAsked,
    privacyBindings,
    privacyOutage,
    /** The eligibility questions Privacy was asked (decision and last stoppable handoff), as Communications built them. */
    get privacyQueries() {
      return privacyAsked.filter((request) => Predicate.hasProperty(request, 'bindingRef'));
    },
    /** Privacy ITSELF moves every policy to a newer revision now: a stored intended-use version is no longer current. */
    movePrivacyPoliciesTo: (revision: string) =>
      makePreVerificationPrivacyNative(policiesAt(revision)).pipe(
        Effect.tap((next) =>
          Effect.sync(() => {
            reconfigured.current = Option.some(next);
          }),
        ),
        Effect.asVoid,
      ),
    /** Privacy ITSELF withdraws every binding now (a data-subject withdrawal it records): the next eligibility answer is NOT_ALLOWED. */
    withdrawBindings: Effect.suspend(() => withdrawAll(privacy)),
    /** Privacy ITSELF withdraws the bindings before its next eligibility answer: a prohibition the owner records. */
    prohibitProcessing: () => {
      prohibition.pending = true;
    },
    providerAnswer,
    rawDelivery: auth.rawDelivery,
    releaseAsked,
    releaseOutage,
    /** The Tenant's authorised user replacing one text with an own revision (prepare + activate). */
    recoveryStore: auth.recoveryStore,
    replaceTemplate: owner.replaceTemplate,
    /** ONE relay tick over the Auth-local outbox of the current Auth process, through the world's transport. */
    relay: auth.relayThrough(submitter),
    restartAuth: auth.restart,
    setTrustedLanguage: owner.setTrustedLanguage,
    step: intake.step,
    submissions,
    submitter,
    tenantId,
    unavailableSubject,
  };
});
export type AuthWorld = Effect.Success<ReturnType<typeof authWorld>>;

/** The intents the world's Communications decided that still wait for their pre-handoff step, in decision order. */
export const pendingIntentsOf = (world: AuthWorld) =>
  world.submissions.flatMap(({ submission }) =>
    submission.outcome === 'DECIDED' && submission.decision.kind === 'MESSAGE_INTENTS'
      ? submission.decision.intents.filter(({ status }) => status === 'PENDING_HANDOFF').map(({ intentId }) => intentId)
      : [],
  );

/** One delivery of the pre-handoff step of an intent, with the given Messaging Adapter double (the REAL worker step). */
export const step = (world: AuthWorld, handoff: MessagingAdapterDouble, intentId: string) =>
  world.step(handoff, intentId);

/** Only this delivery sees the later instant. Owner reads before and after it use the live clock. */
export const stepAfter = Effect.fn('AuthWorld.stepAfter')(function* stepAfter(
  world: AuthWorld,
  intentId: string,
  elapsed: Duration.Input,
) {
  const instant = DateTime.addDuration(yield* DateTime.now, elapsed);
  const clock = yield* Layer.build(TestClock.layer());
  return yield* TestClock.setTime(instant.epochMilliseconds).pipe(
    Effect.andThen(() => step(world, world.messageHandoff, intentId)),
    Effect.provideContext(clock),
  );
}, Effect.scoped);

/** The safe history record of a request of the world's Tenant, as an owner-internal read; never a public Read. */
export const historyOfRequest = (world: AuthWorld, requestId: string) => world.historyOfRequest(requestId);

/** The issuance reference of the request at `index`, as Auth's own branded identity. */
export const issuanceRefOf = (world: AuthWorld, index = 0) =>
  PortalAuthIssuanceRefSchema.make(world.submissions[index]?.request.occurrence.occurrenceId ?? '');

/** The decision identity of a submission, or none for a conflict. */
export const decisionIdOf = (submission: PortalAuthSubmission) =>
  submission.outcome === 'DECIDED' ? submission.decisionId : submission.originalDecisionId;
