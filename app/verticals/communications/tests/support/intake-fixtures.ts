import { CommunicationRequestSchema } from '@app/communications-contracts/communication-request';
import type { CommunicationRequest } from '@app/communications-contracts/communication-request';
import { ProviderKeySchema, ProviderRefSchema } from '@app/communications-contracts/message-handoff';
import type { MessageHandoffOutcomeSchema, MessageHandoffResult } from '@app/communications-contracts/message-handoff';
import { ProviderBindingSchema } from '@app/communications-contracts/prepared-submission';
import type {
  CallAuthorization,
  MessageTransport,
  PreparedSubmission,
} from '@app/communications-contracts/prepared-submission';
import { DateTime, Effect, Layer, Redacted, Ref, Schema } from 'effect';

import type { TransactionalMessageType } from '../../src/domain/catalog/message-type.ts';
import { SourceStateKeySchema } from '../../src/domain/catalog/vocabulary.ts';
import { MessageHandoff } from '../../src/domain/handoff/message-handoff.ts';
import { ProtectedRelease, ProtectedReleaseAnswer } from '../../src/domain/handoff/protected-release.ts';
import type { ProtectedReleaseCase, ProtectedReleaseRequest } from '../../src/domain/handoff/protected-release.ts';
import type { ProtectedReleaseUnavailable } from '../../src/domain/handoff/protected-release-errors.ts';
import { approvedCatalogLayer } from '../../src/domain/intake/message-type-catalog.ts';
import { RecipientLanguageAuthority } from '../../src/domain/intake/recipient-language.ts';
import { ProcessingScopeDeclaration } from '../../src/domain/intake/scope-declaration.ts';
import { ProcessingScopeUndeclared } from '../../src/domain/intake/scope-declaration-errors.ts';
import { SourceOccurrenceAuthority } from '../../src/domain/intake/source-authority.ts';
import { SourceOccurrenceUnavailable } from '../../src/domain/intake/source-authority-errors.ts';
import type { RecipientLanguageContext } from '../../src/domain/language/vocabulary.ts';
import { ProcessingEligibilityUnavailable } from '../../src/domain/privacy/eligibility-errors.ts';
import { ProcessingEligibilityGate } from '../../src/domain/privacy/eligibility-gate.ts';
import type {
  ProcessingEligibilityGateService,
  ProcessingEligibilityQuery,
} from '../../src/domain/privacy/eligibility-gate.ts';
import { RecipientAuthorityUnavailable } from '../../src/domain/recipient/current-gate-errors.ts';
import { RecipientCurrentGate } from '../../src/domain/recipient/current-gate.ts';
import type { RecipientCurrentGateService, RecipientGateQuery } from '../../src/domain/recipient/current-gate.ts';
import { OriginalRecipientBindingSchema } from '../../src/domain/recipient/original-binding.ts';
import type { OriginalRecipientBinding } from '../../src/domain/recipient/original-binding.ts';
import { FIXTURE_OPEN_STATE, FIXTURE_TENANT_ID } from '../unit/support/catalog-fixtures.ts';
import { processingScope } from '../unit/support/privacy-fixtures.ts';
import type { PrivacyAnswer } from '../unit/support/privacy-fixtures.ts';
import {
  binding,
  fixtureScope,
  ORIGINAL_ADDRESS,
  TEST_GATE_CHECK_TIMEOUT,
} from '../unit/support/recipient-fixtures.ts';
import type { OwnerAnswer } from '../unit/support/recipient-fixtures.ts';

/**
 * TEST-ONLY wiring of the intake lane. Every source, recipient, owner answer and scope here is fictional, and every
 * double is a labelled stand-in at the edge of ANOTHER owner (source facts, recipient authority, Privacy, the Messaging
 * Adapter): it proves how Communications reacts to an answer, never that a real owner answers so. No test using these
 * doubles is delivery, Privacy or provider evidence.
 */

const decodeRequest = Schema.decodeUnknownSync(CommunicationRequestSchema, { onExcessProperty: 'error' });
const encodeBinding = Schema.encodeSync(OriginalRecipientBindingSchema);

interface ScopeInput {
  counterpartyId?: string;
  legalEntityId?: string;
  profileId?: string;
  tenantId: string;
}

export interface RequestInput {
  readonly bindings: readonly OriginalRecipientBinding[];
  readonly correlationId?: string;
  readonly counterpartyId?: string;
  /** Documents the source names (#1409): references only; the owner module is the document's own. */
  readonly documents?: readonly {
    readonly classification?: string;
    readonly documentId: string;
    readonly form?: 'ATTACHMENT' | 'LINK';
    readonly moduleId?: string;
    readonly recipientScope?: 'ANOTHER_RECIPIENT' | 'ORIGINAL_RECIPIENT';
    readonly resourceType?: string;
  }[];
  readonly idempotencyKey?: string;
  readonly legalEntityId?: string | undefined;
  readonly occurrenceId?: string;
  readonly profileId?: string | undefined;
  readonly purpose?: string;
  /** Makes the request an Explicit Resend of the named original intent (#1403). */
  readonly resendOf?: { readonly originalIntentId: string; readonly reason?: string };
  readonly revision?: number;
  readonly safeReferences?: readonly { readonly key: string; readonly resourceId: string }[];
  readonly sourceModule?: string;
  readonly tenantId?: string;
  /** The source's own stated expiry (`occurrence.validUntil`); omitted by a source without one. */
  readonly validUntil?: DateTime.Utc;
}

/** A fictional committed source request as the published contract carries it. */
export const communicationRequest = (input: RequestInput): CommunicationRequest => {
  const tenantId = input.tenantId ?? FIXTURE_TENANT_ID;
  const scopeInput: ScopeInput = { tenantId };
  if (input.legalEntityId !== undefined) {
    scopeInput.legalEntityId = input.legalEntityId;
  }
  if (input.profileId !== undefined) {
    scopeInput.profileId = input.profileId;
  }
  if (input.counterpartyId !== undefined) {
    scopeInput.counterpartyId = input.counterpartyId;
  }
  const scope = fixtureScope(scopeInput);
  const key = input.idempotencyKey ?? `fixture-key-${input.occurrenceId ?? 'occurrence-1'}`;
  const documents = (input.documents ?? []).map((entry) => {
    const named = {
      classification: entry.classification ?? 'fixture.classification.customer',
      document: {
        moduleId: entry.moduleId ?? 'fixture.documents',
        resourceId: entry.documentId,
        resourceType: entry.resourceType ?? 'fixture.documents.document',
      },
      recipientScope: entry.recipientScope ?? 'ORIGINAL_RECIPIENT',
    };
    return entry.form === undefined ? named : { ...named, form: entry.form };
  });
  const sourceOccurrence = {
    occurrenceId: input.occurrenceId ?? 'fixture-occurrence-1',
    revision: input.revision ?? 1,
  };
  // the source's own expiry is stated only by a source that has one
  const occurrence =
    input.validUntil === undefined
      ? sourceOccurrence
      : { ...sourceOccurrence, validUntil: DateTime.formatIso(input.validUntil) };
  const ordinary = {
    idempotency: input.correlationId === undefined ? { key } : { correlationId: input.correlationId, key },
    occurrence,
    originalRecipients: input.bindings.map((entry) => encodeBinding({ ...entry, scope })),
    purpose: input.purpose ?? 'fixture.single',
    safeReferences: (input.safeReferences ?? []).map(({ key: referenceKey, resourceId }) => ({
      key: referenceKey,
      ref: { moduleId: 'fixture.source', resourceId, resourceType: 'fixture.order' },
    })),
    schemaVersion: 1,
    scope,
    source: { moduleKey: input.sourceModule ?? 'fixture.source' },
  };
  // documents are named only when the source names some (#1409)
  const documented = documents.length === 0 ? ordinary : { ...ordinary, documents };
  // an Explicit Resend names its original intent and a closed business reason; any other request carries neither (#1403)
  return decodeRequest(
    input.resendOf === undefined
      ? documented
      : {
          ...documented,
          resendOf: {
            originalIntentId: input.resendOf.originalIntentId,
            reason: input.resendOf.reason ?? 'SOURCE_APPROVED_RESEND',
          },
        },
  );
};

export const originalRecipient = (recipientId: string, contactId: string | null = `contact-${recipientId}`) =>
  binding('original-recipient', recipientId, contactId);

export const catalogOf = (...types: readonly TransactionalMessageType[]) => approvedCatalogLayer(types);

/** The source owner's Current facts, switchable by a test: its state, its latest revision, or an outage. */
export const sourceAuthorityDouble = (initial: { latestRevision?: number; state?: string } = {}) => {
  const state = {
    available: true,
    /** False once the owner answers that it holds no such occurrence. */
    known: true,
    latestRevision: initial.latestRevision ?? 1,
    reads: 0,
    state: initial.state ?? FIXTURE_OPEN_STATE,
  };
  const layer = Layer.succeed(SourceOccurrenceAuthority, {
    read: (request) =>
      Effect.suspend(() => {
        state.reads += 1;
        if (!state.known) {
          return Effect.fail(new SourceOccurrenceUnavailable({ reason: 'OCCURRENCE_UNKNOWN' }));
        }
        return state.available
          ? Effect.succeed({
              latestRevision: state.latestRevision,
              occurrenceId: request.occurrence.occurrenceId,
              state: SourceStateKeySchema.make(state.state),
              tenantId: request.tenantId,
            })
          : Effect.fail(new SourceOccurrenceUnavailable({ reason: 'OWNER_UNAVAILABLE' }));
      }),
  });
  return { layer, state };
};

/** The Privacy scope of the fictional producer declaration, switchable to "no producer declared one". */
export const scopeDeclarationDouble = () => {
  const state = { declared: true };
  const layer = Layer.succeed(ProcessingScopeDeclaration, {
    declare: ({ binding: declared }) =>
      state.declared
        ? Effect.succeed(processingScope(declared.recipientRef.resourceId))
        : Effect.fail(new ProcessingScopeUndeclared({ reason: 'NO_DECLARATION' })),
  });
  return { layer, state };
};

/**
 * TEST DOUBLE of the Current recipient authority: answers by ORIGINAL contact id (changeable between calls, as an owner
 * would change), records every query and, like the real port, cannot read or return a Current contact.
 */
export const recipientOwnerDouble = (initial: Readonly<Record<string, OwnerAnswer>>) => {
  const answers = new Map(Object.entries(initial));
  const queries: RecipientGateQuery[] = [];
  const service: RecipientCurrentGateService = {
    check: (query) => {
      queries.push(query);
      const answer = answers.get(query.contact.contactRef.resourceId);
      return answer === undefined
        ? Effect.fail(new RecipientAuthorityUnavailable({ authority: 'SOURCE_OWNER' }))
        : answer(query);
    },
    checkTimeout: TEST_GATE_CHECK_TIMEOUT,
  };
  return { answers, layer: Layer.succeed(RecipientCurrentGate, service), queries };
};

/** TEST DOUBLE of the Privacy gate: answers by recipient id, changeable between calls, recording every query. */
export const privacyOwnerDouble = (initial: Readonly<Record<string, PrivacyAnswer>>) => {
  const answers = new Map(Object.entries(initial));
  const queries: ProcessingEligibilityQuery[] = [];
  const service: ProcessingEligibilityGateService = {
    check: (query) => {
      queries.push(query);
      const answer = answers.get(query.recipient.recipientRef.resourceId);
      return answer === undefined
        ? Effect.fail(new ProcessingEligibilityUnavailable({ reason: 'OWNER_UNAVAILABLE' }))
        : answer(query);
    },
    checkTimeout: TEST_GATE_CHECK_TIMEOUT,
  };
  return { answers, layer: Layer.succeed(ProcessingEligibilityGate, service), queries };
};

/** What a scripted provider answers for one submission; the published outcome in its encoded form. */
export type ProviderEvidenceCase = typeof MessageHandoffOutcomeSchema.Encoded;

const outcomeOf = (outcome: ProviderEvidenceCase): MessageHandoffResult['outcome'] =>
  outcome.kind === 'ACCEPTED'
    ? {
        ...outcome,
        providerKey: ProviderKeySchema.make(outcome.providerKey),
        providerRef: ProviderRefSchema.make(outcome.providerRef),
      }
    : outcome;

/** The published result of one outcome, bound to exactly the identities it is asked for. */
export const handoffResultOf = (
  { attemptId, intentId, tenantId }: CallAuthorization,
  outcome: ProviderEvidenceCase,
): MessageHandoffResult => ({ attemptId, intentId, outcome: outcomeOf(outcome), tenantId });

/** A FICTIONAL provider binding of one attempt: references and a placeholder digest, never a real account or key. */
export const providerBindingOf = ({ attemptId }: PreparedSubmission, providerKey = 'fixture-provider') =>
  ProviderBindingSchema.make({
    accountRef: 'fixture-account',
    configurationRef: 'fixture-configuration',
    contentDigest: 'fixture-content-digest',
    digestKeyRef: 'fixture-digest-key',
    environment: 'fixture',
    idempotencyKey: `ontos-fixture-attempt-${attemptId}`,
    providerKey: ProviderKeySchema.make(providerKey),
  });

const acceptedAnswer = (message: PreparedSubmission): Effect.Effect<ProviderEvidenceCase> =>
  Effect.succeed({
    kind: 'ACCEPTED',
    providerKey: 'fixture-provider',
    providerRef: `fixture-ref-${message.attemptId}`,
  });

type ProviderScript = (message: PreparedSubmission) => Effect.Effect<ProviderEvidenceCase>;

const sameCall = (left: CallAuthorization, right: CallAuthorization) =>
  left.tenantId === right.tenantId && left.intentId === right.intentId && left.attemptId === right.attemptId;

/** The submit handle of one bound message: only exactly its own identities reach the scripted provider. */
const submitting =
  (message: PreparedSubmission, calls: PreparedSubmission[], answer: ProviderScript) =>
  (authorization: CallAuthorization) =>
    Effect.suspend(() => {
      if (!sameCall(authorization, message)) {
        return Effect.succeed(handoffResultOf(authorization, { kind: 'NOT_ATTEMPTED', reason: 'CALL_NOT_AUTHORIZED' }));
      }
      calls.push(message);
      return answer(message).pipe(Effect.map((outcome) => handoffResultOf(message, outcome)));
    });

/**
 * TEST DOUBLE of the Messaging Adapter transport (step 22). `bound` records every prepared submission Communications bound
 * and `calls` only those that reached the scripted provider, so a test can prove that no second external attempt was made.
 * A call whose identities are not exactly the bound ones reaches no provider. It is NOT provider evidence.
 */
/** The time the double declares its one request may take: short enough for the short call windows of the tests. */
export const DOUBLE_CALL_TIMEOUT_MS = 500;

export const handoffDouble = (
  answer: ProviderScript = acceptedAnswer,
  providerKey?: string,
  callTimeoutMs = DOUBLE_CALL_TIMEOUT_MS,
) => {
  const bound: PreparedSubmission[] = [];
  const calls: PreparedSubmission[] = [];
  const service: MessageTransport = {
    bind: (message) =>
      Effect.sync(() => {
        bound.push(message);
        const bindingOfMessage = providerBindingOf(message, providerKey);
        return { binding: bindingOfMessage, callTimeoutMs, kind: 'BOUND', submit: submitting(message, calls, answer) };
      }),
  };
  const layer = Layer.succeed(MessageHandoff, service);
  return { bound, calls, layer };
};

/**
 * What a faithful owner releases for a request: the very binding and recipient it was asked for, the bound contact with the
 * fictional original address, and one fictional value for each owner slot asked. A test spreads it to make one thing wrong.
 */
export const faithfulReleaseOf = (request: ProtectedReleaseRequest) => {
  const { mask: _mask, ...contact } = request.boundEndpoint;
  const ownerValues: Extract<ProtectedReleaseCase, { readonly _tag: 'Released' }>['ownerValues'] = {};
  return {
    binding: request.binding,
    endpoint: { ...contact, address: Redacted.make(ORIGINAL_ADDRESS) },
    ownerSlots: new Map(request.ownerSlots.map((name) => [name, Redacted.make(`fictional-${name}`)] as const)),
    ownerValues,
    recipientRef: request.recipientRef,
  };
};

export type ReleaseScript = (
  request: ProtectedReleaseRequest,
) => Effect.Effect<ProtectedReleaseCase, ProtectedReleaseUnavailable>;

const releaseFaithfully: ReleaseScript = (request) =>
  Effect.succeed(ProtectedReleaseAnswer.Released(faithfulReleaseOf(request)));

/**
 * TEST DOUBLE of the source owner's protected release: no owner publishes one to this suite. It records every request and
 * answers faithfully until a test scripts another answer. It proves how Communications reads a release, never that an owner
 * releases so.
 */
export const releaseDouble = () => {
  const requests: ProtectedReleaseRequest[] = [];
  const state = { answer: releaseFaithfully };
  const layer = Layer.succeed(ProtectedRelease, {
    release: (request) =>
      Effect.suspend(() => {
        requests.push(request);
        return state.answer(request);
      }),
  });
  return { layer, requests, state };
};

/** The trusted recipient language, switchable by a test; by default none is established, as in production today. */
export const recipientLanguageDouble = () => {
  const ref = Ref.makeUnsafe<RecipientLanguageContext>({ kind: 'not-established' });
  const layer = Layer.succeed(RecipientLanguageAuthority, { languageOf: () => Ref.get(ref) });
  return { layer, ref };
};
