import type { MessageHandoffResult } from '@app/communications-contracts/message-handoff';
import type {
  BindResult,
  MessageTransport,
  PreparedSubmission,
} from '@app/communications-contracts/prepared-submission';
import { OntosModuleIdSchema } from '@app/core-runtime/modules/manifest';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Cause, DateTime, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { HttpClientError } from 'effect/http';

import { CommunicationRequestIdSchema, MessageIntentIdSchema } from '../../shared/communication-intake.ts';
import type { CommunicationDecisionRequest } from '../../src/domain/catalog/decision-request.ts';
import type { TemplateContract } from '../../src/domain/catalog/template-contract.ts';
import {
  CommunicationOccurrenceIdSchema,
  CommunicationPurposeKeySchema,
  CommunicationResourceIdSchema,
} from '../../src/domain/catalog/vocabulary.ts';
import { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { ProtectedRelease, ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import type { ProtectedReleaseCase } from '../../src/domain/handoff/protected-release.ts';
import { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import { DocumentOwnerUnavailable } from '../../src/domain/documents/document-owner-errors.ts';
import { DocumentLinkOwner } from '../../src/domain/documents/document-owner.ts';
import { attemptIdOf } from '../../src/domain/intake/identity.ts';
import { ProcessingEligibilityGate } from '../../src/domain/privacy/eligibility-gate.ts';
import { RecipientCurrentGate } from '../../src/domain/recipient/current-gate.ts';
import { SourceOccurrenceAuthority } from '../../src/domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../../src/domain/intake/source-authority-errors.ts';
import {
  portalAuthProtectedReleaseOver,
  portalAuthSourceOccurrenceAuthorityOver,
} from '../../src/integrations/portal-auth-owner.ts';
import type { PortalAuthOwnerTransport, PortalAuthReleaseTransport } from '../../src/integrations/portal-auth-owner.ts';
import { activateRevision, prepareRevision } from '../../src/services/template-revision-domain.service.ts';
import { fixtureType } from '../unit/support/catalog-fixtures.ts';
import { ORIGINAL_ADDRESS } from '../unit/support/recipient-fixtures.ts';
import { coreDeliveryServices, makeCoreDeliveryWorld, MAX_DELIVERIES } from '../support/core-delivery-world.spec.ts';
import { diagnostics, leaksIn, rendered } from '../support/diagnostics.ts';
import { documentPolicyOf, LINK_SLOT as DOCUMENT_SLOT } from '../support/document-world.spec.ts';
import { assetRef, LINK_CANARY } from '../support/document-owner-double.ts';
import { historyOf } from '../support/history-world.ts';
import type { World } from '../support/history-world.ts';
import {
  communicationRequest,
  DOUBLE_CALL_TIMEOUT_MS,
  faithfulReleaseOf,
  handoffResultOf,
  originalRecipient,
  providerBindingOf,
} from '../support/intake-fixtures.ts';
import type { ProviderEvidenceCase, ReleaseScript } from '../support/intake-fixtures.ts';
import { decided, intakeWorld, requestFor, templateBase } from '../support/intake-world.ts';
import { attemptsOf, stepWith, stopsOf } from '../support/recovery-world.ts';
import { providerAnswering, resendAdapter, senderOf, sentText, variablesOf } from '../support/resend-adapter-world.ts';
import type { ProviderSide } from '../support/resend-adapter-world.ts';
import { adminOne, fictionalDraft } from '../support/template-fixtures.ts';

/**
 * [#1636] The canary suite of the whole preparation-to-provider path (design 2.6). Every protected value of a message (the
 * original address, a one-time code, a reset URL, an owner-supplied value that personalizes the subject and the body) and
 * every text an owner or an adapter may throw or answer carries a canary. The REAL pre-handoff worker runs under Core's own
 * outbox runtime on an isolated clone of the native database through success, a message with documents, owner and release
 * failures and timeouts, every provider outcome, a defect, a call timeout and a failed result save. Afterwards every row of
 * every Communications and Core table, every log line of every level, every span and the process output is scanned for each
 * canary in any letter case and encoding (`diagnostics-scan.test.ts` shows what that search finds).
 *
 * LABELLED doubles: the owners, the protected release and, in most cases, the Messaging Adapter. The REAL Messaging Adapter
 * with its Resend transport runs the `realAdapter` cases over a TEST DOUBLE of the provider's HTTP side, so its logs, spans
 * and stored answers are scanned too (design 2.6). Communications' REAL adapters of Portal Auth's source and release Reads
 * also run here, over a scripted transport that dies or answers what throws (#1632, #1633). All copy and values are
 * fictional.
 */

const SLOT = 'one_time_code';
const SLOT_VALUE = 'LEAK-ONE-TIME-CODE';
const LINK_SLOT = 'reset_link';
const LINK_VALUE = 'https://portal.example.test/reset?token=LEAK-RESET-TOKEN&flow=password';
const COMPANY = 'LEAK-PERSONAL-SUBJECT';
const EXCEPTION = 'LEAK-EXCEPTION-TEXT';
const RAW = 'LEAK-RAW-PROVIDER-PAYLOAD';
const CREDENTIAL = 're_LEAK-PROVIDER-CREDENTIAL';
/** Anything protected: a canary of this suite or the original address. */
const PROTECTED = ['LEAK-', 'puvodni@', LINK_CANARY];

const CONTRACT: TemplateContract = {
  placeholders: [
    { kind: 'text', name: 'company_name', ownerSupplied: true, required: true },
    { kind: 'owner-rendered', name: SLOT, required: true },
    { kind: 'owner-rendered', name: LINK_SLOT, required: true },
  ],
};
const TYPE = fixtureType({ placeholderContract: CONTRACT });
/** The same message with the document link in a slot of its own, which only the document owner fills (#1666). */
const DOCUMENT_CONTRACT: TemplateContract = {
  placeholders: [...CONTRACT.placeholders, { kind: 'owner-rendered', name: DOCUMENT_SLOT, required: false }],
};
const DOCUMENT_TYPE = fixtureType({ documents: documentPolicyOf(), placeholderContract: DOCUMENT_CONTRACT });

type CoreWorld = Effect.Success<ReturnType<typeof makeCoreDeliveryWorld>>;

const releaseOf = (request: Parameters<ReleaseScript>[0]) => ({
  ...faithfulReleaseOf(request),
  ownerSlots: new Map([
    [SLOT, Redacted.make(SLOT_VALUE)],
    [LINK_SLOT, Redacted.make(LINK_VALUE)],
  ]),
  ownerValues: { company_name: Redacted.make({ kind: 'text', value: COMPANY } as const) },
});

/** One Tenant with approved copy, one decided intent and its real self-outbox message matched to the real worker. */
const decidedTenant = Effect.fn('ProtectedEvidenceCanary.tenant')(function* tenant(
  core: CoreWorld,
  withDocument: boolean,
) {
  const tenantId = yield* core.newTenant();
  const type = withDocument ? DOCUMENT_TYPE : TYPE;
  const world = yield* intakeWorld(core.database, { tenantId, types: [type], withTemplates: false });
  world.documents.assign('doc-1', assetRef('asset-1'));
  const catalog = { contractOf: () => Option.some(withDocument ? DOCUMENT_CONTRACT : CONTRACT) };
  const documentSlot = withDocument ? ` {{${DOCUMENT_SLOT}}}` : '';
  yield* world.database.withPorts(tenantId, (templates) =>
    Effect.forEach(
      ['cs', 'en'] as const,
      (language) =>
        prepareRevision(
          templates,
          fictionalDraft({
            ...templateBase,
            body: `[FICTIONAL TEST COPY] {{company_name}}: {{${SLOT}}} {{${LINK_SLOT}}}${documentSlot}`,
            language,
            optionalPlaceholders: withDocument ? [DOCUMENT_SLOT] : [],
            requiredPlaceholders: ['company_name', SLOT, LINK_SLOT],
            subject: '[FICTIONAL TEST COPY] {{company_name}}',
          }),
          adminOne,
          catalog,
        ).pipe(
          Effect.flatMap(({ revision }) =>
            activateRevision(
              templates,
              { reason: 'Fictional approval', revisionId: revision.revisionId },
              adminOne,
              catalog,
            ),
          ),
        ),
      { concurrency: 1, discard: true },
    ),
  );
  world.release.state.answer = (request) => Effect.succeed(ProtectedReleaseAnswer.Released(releaseOf(request)));
  const request = withDocument
    ? communicationRequest({
        bindings: [originalRecipient('customer-1')],
        documents: [{ documentId: 'doc-1' }],
        tenantId,
      })
    : requestFor(tenantId);
  const submitted = yield* world.runner.submit(tenantId, request);
  const outboxMessageId = yield* core.publish(tenantId, submitted);
  const { decision, requestId } = decided(submitted);
  const [intent] = decision.kind === 'MESSAGE_INTENTS' ? decision.intents : [];
  return {
    intentId: MessageIntentIdSchema.make(intent?.intentId ?? ''),
    outboxMessageId,
    requestId: CommunicationRequestIdSchema.make(requestId),
    tenantId,
    world,
  };
});

/** Everything an adapter holds of the message, as a careless one could put it into an answer or an exception. */
const contentOf = ({ subject, text, to }: PreparedSubmission) =>
  `${RAW} to=${Redacted.value(to)} subject=${Redacted.value(subject)} text=${Redacted.value(text)}`;
const broken = (held: string) => new Error(`${EXCEPTION} ${held}`);

/** The Messaging Adapter double: it records what reached its provider and answers as the case says. */
const adapter = (
  submit: (message: PreparedSubmission) => Effect.Effect<MessageHandoffResult>,
  bind?: (message: PreparedSubmission) => Effect.Effect<BindResult>,
) => {
  const calls: PreparedSubmission[] = [];
  const layer = Layer.succeed(MessageHandoff, {
    bind:
      bind ??
      ((message) =>
        Effect.succeed({
          binding: providerBindingOf(message),
          callTimeoutMs: DOUBLE_CALL_TIMEOUT_MS,
          kind: 'BOUND',
          submit: () =>
            Effect.suspend(() => {
              calls.push(message);
              return submit(message);
            }),
        } satisfies BindResult)),
  });
  return { bound: [], calls, layer };
};

/** The bound handle, noting each message it is asked to submit. */
const noting = (bound: BindResult, message: PreparedSubmission, calls: PreparedSubmission[]): BindResult =>
  bound.kind === 'BOUND'
    ? {
        ...bound,
        submit: (call) =>
          Effect.suspend(() => {
            calls.push(message);
            return bound.submit(call);
          }),
      }
    : bound;

const recording = (handle: MessageTransport, calls: PreparedSubmission[]): MessageTransport => ({
  bind: (message) => handle.bind(message).pipe(Effect.map((bound) => noting(bound, message, calls))),
});

/**
 * The REAL Messaging Adapter of the case's Tenant over a double of the provider's HTTP side. `calls` records what the
 * adapter was asked to submit and `received` the request bodies that reached the double.
 */
const realAdapter = (tenantId: string, provider: (held: string) => ProviderSide) => {
  const calls: PreparedSubmission[] = [];
  const received: string[] = [];
  const http = resendAdapter((request) => {
    const held = `${RAW} ${sentText(request)}`;
    received.push(held);
    return provider(held)(request);
  });
  const layer = Layer.effect(
    MessageHandoff,
    MessageHandoff.pipe(Effect.map((handle) => recording(handle, calls))),
  ).pipe(Layer.provide(http.deployed(variablesOf(senderOf(tenantId, { apiKey: CREDENTIAL })))));
  return { bound: [], calls, layer, received };
};

const answering = (outcome: ProviderEvidenceCase) => (message: PreparedSubmission) =>
  Effect.succeed(handoffResultOf(message, outcome));
const accepted = { kind: 'ACCEPTED', providerKey: 'fixture-provider', providerRef: 'ref-1' } as const;
const refused = { kind: 'REJECTED', reason: 'provider_rejected' } as const;
const unavailable = { kind: 'UNAVAILABLE', providerStatus: 503, reason: 'provider_unavailable' } as const;
/** The same answer with a field the contract does not name, filled with the whole message. */
const noisy = (outcome: ProviderEvidenceCase) => (message: PreparedSubmission) => {
  const sloppy = { ...outcome, response: contentOf(message) };
  return answering(sloppy)(message);
};

interface Case {
  readonly adapter?: ReturnType<typeof adapter>;
  /** Applied after the decision, so the intake is never affected. */
  readonly arrange?: (world: World) => void;
  readonly attempts: readonly (readonly [string, string?])[];
  readonly calls: number;
  readonly delivery: 'dead' | 'done';
  /** The message names a document, so its link tuple is prepared and its pin stored. */
  readonly document?: true;
  readonly fault?: 'ANSWER_NOT_STORED';
  /** A closed code the case must have logged, each line of it naming the Tenant, the intent and the attempt. */
  readonly logged?: string;
  readonly name: string;
  /** An owner that replaces the world's own for the delivery. */
  readonly owner?: Layer.Layer<never, never, RecipientCurrentGate | ProcessingEligibilityGate>;
  /** The provider side of the REAL adapter, which then replaces the double; `held` is what it received. */
  readonly realAdapter?: (held: string) => ProviderSide;
  readonly stops?: readonly string[];
}

const releasing = (answer: ReleaseScript) => (world: World) => {
  world.release.state.answer = answer;
};
const released = (change: (release: ReturnType<typeof releaseOf>) => ProtectedReleaseCase) => (world: World) => {
  world.release.state.answer = (request) => Effect.succeed(change(releaseOf(request)));
};
const ownerText = `${EXCEPTION} ${ORIGINAL_ADDRESS} ${SLOT_VALUE}`;
const sourceOwner = (read: () => Effect.Effect<never, SourceOccurrenceUnavailable>) =>
  Layer.succeed(SourceOccurrenceAuthority, { read });
/** The source and recipient names of Auth, so that its REAL adapter asks its transport about the fixture's message. */
const AUTH = 'commerce.customer-context';
const AUTH_ISSUANCE = 'pa-canary';
const AUTH_SETTINGS = { checkTimeout: '5 seconds' } as const;
const asAuthOccurrence = <Request extends Pick<CommunicationDecisionRequest, 'occurrence'>>({
  occurrence,
}: Request) => ({ ...occurrence, occurrenceId: CommunicationOccurrenceIdSchema.make(AUTH_ISSUANCE) });
const authSourceOver = (transport: PortalAuthOwnerTransport) => {
  const adapterOfAuth = portalAuthSourceOccurrenceAuthorityOver(AUTH_SETTINGS, transport);
  return Layer.succeed(SourceOccurrenceAuthority, {
    read: (request) =>
      adapterOfAuth.read({
        ...request,
        occurrence: asAuthOccurrence(request),
        source: { ...request.source, moduleKey: OntosModuleIdSchema.make(AUTH) },
      }),
  });
};
const authReleaseOver = (transport: PortalAuthReleaseTransport) => {
  const adapterOfAuth = portalAuthProtectedReleaseOver(AUTH_SETTINGS, transport);
  return Layer.succeed(ProtectedRelease, {
    release: (request) =>
      adapterOfAuth.release({
        ...request,
        boundEndpoint: {
          ...request.boundEndpoint,
          contactRef: {
            ...request.boundEndpoint.contactRef,
            resourceId: CommunicationResourceIdSchema.make(AUTH_ISSUANCE),
          },
        },
        occurrence: asAuthOccurrence(request),
        ownerSlots: [LINK_SLOT],
        purpose: CommunicationPurposeKeySchema.make(`${AUTH}.portal-auth.reset-password`),
        sourceModule: OntosModuleIdSchema.make(AUTH),
      }),
  });
};
/** An answer of Auth's transport that holds the message and throws it once it is read. */
const hostileAnswer = () =>
  Object.defineProperty({ kind: 'REFUSED' as const, reason: 'SOURCE_EXPIRED' as const }, 'kind', {
    enumerable: true,
    get: (): never => {
      throw broken(ownerText);
    },
  });

const documentOwner = (resolve: () => Effect.Effect<never, DocumentOwnerUnavailable>) =>
  Layer.succeed(DocumentLinkOwner, { resolve });

/**
 * What an adapter whose own deadline passed answers: its typed failure still holding the timeout and what was asked. Only
 * the recipient and Privacy gates have a deadline of Communications' own, shown with an owner that never answers.
 */
const timedOut = <Failure extends object>(failure: Failure) =>
  Effect.fail(Object.assign(failure, { cause: new Cause.TimeoutError(ownerText), request: ownerText }));

// Only the two deliberately unresponsive delivery doubles need this deadline. Keep the real check
// and its failing finalizer on every attempt, without spending five seconds on each one.
const hangingDeadline = <Gate extends object>(gate: Gate) => ({ ...gate, checkTimeout: '100 millis' as const });

const heldUnavailable = { attempts: [], calls: 0, delivery: 'dead' } as const;
const releaseUnavailable = { ...heldUnavailable, stops: ['PROTECTED_RELEASE_UNAVAILABLE'] } as const;
const unreadable = {
  attempts: [['INDETERMINATE', 'response_invalid']],
  calls: 1,
  delivery: 'done',
  logged: 'ANSWER_UNREADABLE',
} as const;
const lostCall = { attempts: [['INDETERMINATE', 'transport']], calls: 1, delivery: 'done' } as const;

const cases = (hanging: () => Effect.Effect<never>): readonly Case[] => [
  { adapter: adapter(answering(accepted)), attempts: [['ACCEPTED']], calls: 1, delivery: 'done', name: 'success' },
  { adapter: adapter(noisy(accepted)), name: 'an acceptance with the raw payload', ...unreadable },
  {
    adapter: adapter((message) =>
      answering(accepted)(message).pipe(Effect.map((result) => ({ ...result, raw: contentOf(message) }))),
    ),
    name: 'a raw payload beside the answer',
    ...unreadable,
  },
  {
    adapter: adapter(answering({ ...accepted, providerKey: 'LEAK-ANOTHER-PROVIDER' })),
    name: 'an acceptance by another provider than the bound one',
    ...unreadable,
  },
  {
    adapter: adapter((message) => {
      const result = handoffResultOf(message, accepted);
      // an address is not a safe provider reference, which only an answer built past the types can carry
      Object.assign(result.outcome, { providerRef: ORIGINAL_ADDRESS });
      return Effect.succeed(result);
    }),
    name: 'a provider reference that is the address',
    ...unreadable,
  },
  {
    adapter: adapter((message) =>
      Effect.succeed({
        ...handoffResultOf(message, accepted),
        get outcome(): never {
          throw broken(contentOf(message));
        },
      }),
    ),
    name: 'an answer that throws when read',
    ...unreadable,
  },
  {
    adapter: adapter(answering(refused)),
    attempts: [['REJECTED', 'provider_rejected']],
    calls: 1,
    delivery: 'done',
    name: 'a provider rejection',
  },
  { adapter: adapter(noisy(refused)), name: 'a rejection with the raw payload', ...unreadable },
  {
    adapter: adapter(answering(unavailable)),
    attempts: [['UNAVAILABLE', 'provider_unavailable']],
    calls: 1,
    delivery: 'done',
    name: 'an unavailable provider',
  },
  { adapter: adapter(noisy(unavailable)), name: 'an unavailability with the raw payload', ...unreadable },
  {
    adapter: adapter(answering({ kind: 'UNAVAILABLE', reason: 'configuration' })),
    attempts: Array.from({ length: MAX_DELIVERIES }, () => ['UNAVAILABLE', 'configuration'] as const),
    calls: MAX_DELIVERIES,
    delivery: 'dead',
    name: 'a broken provider configuration',
  },
  {
    adapter: adapter((message) => Effect.die(broken(contentOf(message)))),
    logged: 'SUBMISSION_DEFECT',
    name: 'a defect of the submission',
    ...lostCall,
  },
  {
    adapter: adapter((message) => {
      throw broken(contentOf(message));
    }),
    logged: 'SUBMISSION_DEFECT',
    name: 'a submission that throws',
    ...lostCall,
  },
  {
    adapter: adapter(answering(accepted), (message) => Effect.die(broken(contentOf(message)))),
    attempts: [],
    calls: 0,
    delivery: 'dead',
    logged: 'MESSAGE_BINDING_DEFECT',
    name: 'a defect of the binding',
  },
  {
    adapter: adapter(answering(accepted), (message) => {
      const result = {
        attemptId: message.attemptId,
        intentId: message.intentId,
        outcome: { kind: 'NOT_ATTEMPTED', reason: 'NO_ADAPTER_CONFIGURED' },
        raw: contentOf(message),
        tenantId: message.tenantId,
      } as const;
      return Effect.succeed({ kind: 'NOT_SUBMITTED', result });
    }),
    attempts: [['INDETERMINATE', 'response_invalid']],
    calls: 0,
    delivery: 'done',
    logged: 'ANSWER_UNREADABLE',
    name: 'a binding that submits nothing and keeps the message',
  },
  {
    name: 'a source owner failure',
    owner: sourceOwner(() =>
      Effect.fail(
        Object.assign(new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' }), { request: ownerText }),
      ),
    ),
    stops: ['OWNER_UNAVAILABLE'],
    ...heldUnavailable,
  },
  {
    logged: 'SOURCE_OWNER_DEFECT',
    name: 'a source owner defect',
    owner: sourceOwner(() => Effect.die(broken(ownerText))),
    stops: ['OWNER_UNAVAILABLE'],
    ...heldUnavailable,
  },
  {
    name: 'a source owner that times out',
    owner: sourceOwner(() => timedOut(new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' }))),
    stops: ['OWNER_UNAVAILABLE'],
    ...heldUnavailable,
  },
  {
    arrange: (world) => {
      world.recipientAuthority.answers.set('contact-customer-1', hanging);
    },
    name: 'a recipient owner that times out',
    owner: Layer.effect(RecipientCurrentGate, RecipientCurrentGate.pipe(Effect.map(hangingDeadline))),
    ...heldUnavailable,
  },
  {
    arrange: (world) => {
      world.privacy.answers.set('customer-1', hanging);
    },
    name: 'a Privacy owner that times out',
    owner: Layer.effect(ProcessingEligibilityGate, ProcessingEligibilityGate.pipe(Effect.map(hangingDeadline))),
    ...heldUnavailable,
  },
  {
    arrange: releasing(() => timedOut(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' }))),
    name: 'a release that times out',
    ...releaseUnavailable,
  },
  {
    adapter: adapter(answering(accepted)),
    attempts: [['ACCEPTED']],
    calls: 1,
    delivery: 'done',
    document: true,
    name: 'a message with a document',
  },
  {
    document: true,
    logged: 'DOCUMENT_OWNER_DEFECT',
    name: 'a document owner defect',
    owner: documentOwner(() => Effect.die(broken(ownerText))),
    stops: ['DOCUMENT_OWNER_UNAVAILABLE'],
    ...heldUnavailable,
  },
  {
    document: true,
    name: 'a document owner that times out',
    owner: documentOwner(() => timedOut(new DocumentOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' }))),
    stops: ['DOCUMENT_OWNER_UNAVAILABLE'],
    ...heldUnavailable,
  },
  {
    arrange: (world) => {
      world.recipientAuthority.answers.set('contact-customer-1', () => Effect.die(broken(ownerText)));
    },
    logged: 'Recipient gate check failed unexpectedly',
    name: 'a recipient owner defect',
    ...heldUnavailable,
  },
  {
    arrange: (world) => {
      world.privacy.answers.set('customer-1', () => Effect.die(broken(ownerText)));
    },
    logged: 'Privacy eligibility check failed unexpectedly',
    name: 'a Privacy owner defect',
    ...heldUnavailable,
  },
  {
    arrange: releasing(() =>
      Effect.fail(
        Object.assign(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' }), { response: ownerText }),
      ),
    ),
    name: 'a release failure',
    ...releaseUnavailable,
  },
  {
    arrange: releasing(() => Effect.die(broken(ownerText))),
    logged: 'PROTECTED_RELEASE_DEFECT',
    name: 'a release defect',
    ...releaseUnavailable,
  },
  {
    logged: 'SOURCE_OWNER_DEFECT',
    name: "a defect inside Auth's source adapter",
    owner: authSourceOver(() => Effect.die(broken(ownerText))),
    stops: ['OWNER_UNAVAILABLE'],
    ...heldUnavailable,
  },
  {
    logged: 'PROTECTED_RELEASE_DEFECT',
    name: "a defect inside Auth's release adapter",
    owner: authReleaseOver(() => Effect.die(broken(ownerText))),
    ...releaseUnavailable,
  },
  {
    logged: 'PROTECTED_RELEASE_DEFECT',
    name: "an answer to Auth's release adapter that throws when read",
    owner: authReleaseOver(() => Effect.sync(hostileAnswer)),
    ...releaseUnavailable,
  },
  {
    arrange: released(() =>
      Object.assign(ProtectedReleaseAnswer.Refused({ reason: 'SOURCE_EXPIRED' }), { reason: ownerText }),
    ),
    name: 'a refusal whose reason is not a closed one',
    ...releaseUnavailable,
  },
  {
    arrange: released((release) =>
      ProtectedReleaseAnswer.Released({
        ...release,
        binding: { ...release.binding, templateContentDigest: ownerText },
      }),
    ),
    name: 'a release for other content',
    ...releaseUnavailable,
  },
  {
    arrange: released((release) =>
      ProtectedReleaseAnswer.Released({
        ...release,
        endpoint: { ...release.endpoint, address: Redacted.make(`${ORIGINAL_ADDRESS}, ${EXCEPTION}@example.test`) },
      }),
    ),
    attempts: [],
    calls: 0,
    delivery: 'done',
    name: 'a released address that cannot be used',
    stops: ['ORIGINAL_ENDPOINT_UNUSABLE'],
  },
  {
    arrange: released((release) =>
      ProtectedReleaseAnswer.Released({
        ...release,
        ownerValues: { company_name: Redacted.make({ kind: 'text', value: `${COMPANY}\u0000` } as const) },
      }),
    ),
    attempts: [],
    calls: 0,
    delivery: 'done',
    name: 'a released value that cannot be rendered',
    stops: ['value_malformed'],
  },
  {
    arrange: released((release) => ProtectedReleaseAnswer.Released({ ...release, ownerSlots: new Map() })),
    attempts: [],
    calls: 0,
    // an answer without the value is not an outage: the delivery is done, not redelivered until dead (T3-7)
    delivery: 'done',
    name: 'an incomplete release',
    stops: ['PROTECTED_RELEASE_INCOMPLETE'],
  },
  {
    attempts: [['ACCEPTED']],
    calls: 1,
    delivery: 'done',
    name: 'the real adapter: an acceptance whose id is the address',
    realAdapter: () => providerAnswering(200, { id: ORIGINAL_ADDRESS }),
  },
  {
    attempts: [['UNAVAILABLE', 'provider_unavailable']],
    calls: 1,
    delivery: 'done',
    name: 'the real adapter: a conflict that quotes the request',
    realAdapter: (held) => providerAnswering(409, { message: held, name: 'invalid_idempotent_request' }),
  },
  {
    attempts: [['REJECTED', 'provider_rejected']],
    calls: 1,
    delivery: 'done',
    name: 'the real adapter: a refusal that quotes the request',
    realAdapter: (held) => providerAnswering(422, { message: held, name: 'validation_error' }),
  },
  {
    logged: 'PROVIDER_SUBMISSION_DEFECT',
    name: 'the real adapter: an HTTP client that dies with the request',
    realAdapter: (held) => () => Effect.die(broken(held)),
    ...lostCall,
  },
  {
    name: 'the real adapter: a lost connection that quotes the request',
    realAdapter: (held) => (request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({ cause: broken(held), request }),
        }),
      ),
    ...lostCall,
  },
  {
    adapter: adapter(answering(accepted)),
    attempts: [['PREPARED']],
    calls: 1,
    // never done over a PREPARED attempt: failed until dead (#1656)
    delivery: 'dead',
    fault: 'ANSWER_NOT_STORED',
    logged: 'RESULT_NOT_SAVED',
    name: 'a result that cannot be saved',
  },
];

const AnswerReasonSchema = Schema.Struct({ reason: Schema.optionalKey(Schema.String) });
const StopReasonsSchema = Schema.Array(Schema.Struct({ cause: Schema.String }));

/** The state of a stored attempt with the closed reason of its evidence, when it has one. */
const storedAnswer = ({ evidence, state }: Effect.Success<ReturnType<typeof attemptsOf>>[number]) => {
  const reason = evidence === null ? undefined : Schema.decodeUnknownSync(AnswerReasonSchema)(evidence).reason;
  return reason === undefined ? [state] : [state, reason];
};

/** One case through Core until its delivery is settled, and what it left. */
const deliver = Effect.fn('ProtectedEvidenceCanary.deliver')(function* deliver(core: CoreWorld, one: Case) {
  const { intentId, outboxMessageId, requestId, tenantId, world } = yield* decidedTenant(core, one.document === true);
  one.arrange?.(world);
  const real = one.realAdapter === undefined ? undefined : realAdapter(tenantId, one.realAdapter);
  const transport = real ?? one.adapter ?? adapter(answering(accepted));
  const ports = Layer.mergeAll(world.portsFor(world.types), transport.layer, NodeCrypto.layer);
  const composed = one.owner === undefined ? ports : Layer.provideMerge(one.owner, ports);
  let status = 'pending';
  for (let cycle = 1; cycle <= MAX_DELIVERIES && status === 'pending'; cycle += 1) {
    yield* core.cycle(composed, cycle === 1 ? one.fault : undefined);
    status = (yield* core.delivery(outboxMessageId))[0]?.status ?? 'missing';
  }
  const attempts = (yield* attemptsOf(world, intentId)).map(storedAnswer);
  const causes = (yield* stopsOf(world, intentId)).flatMap(({ reasons }) =>
    Schema.decodeUnknownSync(StopReasonsSchema)(reasons).map(({ cause }) => cause),
  );
  // what an operator is shown, and the prepared input and release as a careless serialization would print them
  const history = rendered(yield* historyOf(world, requestId));
  const releases = world.release.requests.map((request) => ProtectedReleaseAnswer.Released(releaseOf(request)));
  const serialized = [...transport.calls, ...releases].flatMap((value) => [rendered(value), JSON.stringify(value)]);
  return {
    attempts,
    delivery: status,
    identities: [tenantId, intentId, yield* attemptIdOf(intentId, 1)],
    received: real?.received,
    sent: transport.calls,
    shown: [history, ...serialized],
    stopCauses: [...new Set(causes)],
  };
});

/** Every row of every Communications and Core table, as the administrator sees them: no row policy hides one. */
const everyRow = Effect.fn('ProtectedEvidenceCanary.everyRow')(function* everyRow(core: CoreWorld) {
  const { executor } = core.admin;
  const tables = yield* executor.execute<{ readonly schemaname: string; readonly tablename: string }>(
    sql`select schemaname::text as schemaname, tablename::text as tablename from pg_catalog.pg_tables where schemaname in ('communications', 'core') order by schemaname, tablename`,
    'objects',
  );
  const rows = yield* Effect.forEach(
    tables,
    ({ schemaname, tablename }) =>
      executor
        .execute<{ readonly row: string }>(
          sql`select to_jsonb(t)::text as row from ${sql.identifier(schemaname)}.${sql.identifier(tablename)} t`,
          'objects',
        )
        .pipe(Effect.map((found) => found.map(({ row }) => ({ row, table: `${schemaname}.${tablename}` })))),
    { concurrency: 1 },
  );
  return rows.flat();
});

describe('no address, token or personalized content reaches ordinary evidence (#1636 AC1 AC2 AC4)', () => {
  it.live(
    'success, document, owner, release, provider, defect, timeout and result-save paths keep it out of rows, logs, spans and output',
    () =>
      Effect.gen(function* canary() {
        const core = yield* makeCoreDeliveryWorld(yield* DateTime.now);
        const seen = diagnostics();
        // Both scripted gates must really time out and run their failing cleanup on every delivery.
        let interrupted = 0;
        const all = cases(() =>
          Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                interrupted += 1;
              }).pipe(Effect.andThen(Effect.die(broken(ownerText)))),
            ),
          ),
        );
        yield* seen.capture(
          Effect.gen(function* run() {
            for (const one of all) {
              const logsBefore = seen.logs.length;
              const left = yield* deliver(core, one);
              expect([one.name, left.delivery, left.sent.length]).toEqual([one.name, one.delivery, one.calls]);
              expect([one.name, left.attempts]).toEqual([one.name, one.attempts]);
              expect([one.name, leaksIn(PROTECTED, left.shown)]).toEqual([one.name, []]);
              if (one.stops !== undefined) {
                expect([one.name, left.stopCauses]).toEqual([one.name, one.stops]);
              }
              // the premise of the case: the protected values really were in the transport's hands
              for (const message of left.sent) {
                expect(contentOf(message)).toContain(`to=${ORIGINAL_ADDRESS} subject=[FICTIONAL TEST COPY] ${COMPANY}`);
                expect(contentOf(message)).toContain(SLOT_VALUE);
                expect(contentOf(message)).toContain(LINK_VALUE);
                // the document link is protected content too: in the body of a message with a document, and only there
                expect(contentOf(message).includes(LINK_CANARY)).toBe(one.document === true);
                expect(message.documents.map(({ form }) => form)).toEqual(one.document === true ? ['LINK'] : []);
              }
              // the premise of a real adapter case: the message and its release really reached the provider side
              if (left.received !== undefined) {
                expect([one.name, left.received.length]).toEqual([one.name, one.calls]);
                for (const held of left.received) {
                  expect(held).toContain(ORIGINAL_ADDRESS);
                  expect(held).toContain(SLOT_VALUE);
                }
              }
              const { logged } = one;
              if (logged !== undefined) {
                const lines = seen.logs.slice(logsBefore).filter((line) => line.includes(logged));
                const anonymous = lines.filter((line) => !left.identities.every((id) => line.includes(id)));
                expect([one.name, lines.length > 0, anonymous]).toEqual([one.name, true, []]);
              }
            }
            // a call that never answers: bounded by the lease of the step, which Core's runtime gives no test a say in
            const { intentId, world } = yield* decidedTenant(core, false);
            const silent = adapter(() => Effect.never);
            const processing = yield* stepWith(world, silent, intentId, world.types, 2000);
            expect(processing).toMatchObject({ evidence: { outcome: { kind: 'INDETERMINATE', reason: 'timeout' } } });
            expect(silent.calls).toHaveLength(1);
            expect(leaksIn(PROTECTED, [rendered(processing)])).toEqual([]);
          }),
        );

        expect(interrupted).toBe(2 * MAX_DELIVERIES);
        const rows = yield* everyRow(core);
        // the premise of the scan: it reads the tables the run wrote
        const written = new Set(rows.map(({ table }) => table));
        for (const table of [
          'communications.delivery_attempts',
          'communications.intent_document_pins',
          'communications.intent_handoff_stops',
          'communications.message_intents',
          'core.outbox_attempts',
          'core.outbox_deliveries',
          'core.outbox_messages',
        ]) {
          expect(written).toContain(table);
        }
        // and the premise of the diagnostics: the path's own spans and lines were captured
        for (const span of [
          'Communications.callHandoff',
          'Communications.askProtectedRelease',
          'CommunicationsPortalAuthOwner.ask',
          'CommunicationsPortalAuthOwner.release',
          'OutboxWorker.handle',
        ]) {
          expect(seen.spans.some((line) => line.startsWith(span))).toBe(true);
        }
        expect(seen.logs.some((line) => line.includes('Message Intent pre-handoff processed'))).toBe(true);

        expect(
          leaksIn(
            PROTECTED,
            rows.map(({ row, table }) => `${table} ${row}`),
          ),
        ).toEqual([]);
        expect(leaksIn(PROTECTED, seen.logs)).toEqual([]);
        expect(leaksIn(PROTECTED, seen.spans)).toEqual([]);
        // the provider call is made without the client's own span, which would record its URL and idempotency key
        expect(seen.spans.filter((line) => line.startsWith('http.client'))).toEqual([]);
        expect(leaksIn(PROTECTED, seen.output)).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(coreDeliveryServices)),
    { timeout: 300_000 },
  );
});
