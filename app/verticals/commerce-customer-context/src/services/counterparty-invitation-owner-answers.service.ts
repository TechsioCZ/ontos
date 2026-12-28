import { CounterpartyInvitationReleasedTextSchema } from '@app/counterparty-invitation-contracts/counterparty-invitation';
import type { CounterpartyInvitationRefusal } from '@app/counterparty-invitation-contracts/counterparty-invitation';
import type {
  CounterpartyInvitationAssessmentRequest,
  CounterpartyInvitationAssessmentResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-assessment';
import type {
  CounterpartyInvitationReleaseRequest,
  CounterpartyInvitationReleaseResponse,
} from '@app/counterparty-invitation-contracts/counterparty-invitation-release';
import { OperationContextUnavailable, ReadHandlerUnavailable, ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Cause, DateTime, Effect, Exit, Option, Redacted, Schema } from 'effect';

import { CounterpartyInvitationProofSealer } from '../../shared/domain/invitation-proof-sealer.ts';
import { CounterpartyInvitationMessageFacts } from '../../shared/domain/invitation-release-owner-ports.ts';
import { invitationRecipientDigest } from '../invitation-acceptance/recipient-digest.ts';
import { recordInvitationProofRecipient } from '../persistence/invitation-acceptance-persistence.ts';
import type { CounterpartyInvitationReleaseSubject } from '../persistence/invitation-claim-authority-persistence.ts';
import { isReaderOf } from '../portal-auth/communications/communications-reader.ts';
import { CommerceAuthSha256 } from '../portal-auth/sha256.ts';
import type { CommunicationsReaderRule } from '../portal-auth/communications/communications-reader.ts';
import { maskedAddressOf } from '../portal-auth/communications/owner-facts.ts';
import {
  decideCounterpartyInvitationRelease,
  releaseCounterpartyInvitationProof,
} from './counterparty-invitation-release.service.ts';
import type { CounterpartyInvitationReleaseScope } from './counterparty-invitation-release.service.ts';

/**
 * The owner's answers to its two published invitation Reads (#1663). Only the Communications module, calling as the exact
 * registered workload of the Read, is answered: Core's gate also admits a principal that merely holds that workload key,
 * so the handler is the barrier. The Tenant and Legal Entity are the verified scope of the call, never request input.
 */

const unavailable = () =>
  new ReadHandlerUnavailable({
    code: 'read_handler_unavailable',
    reason: 'The Counterparty invitation answer is unavailable',
  });

export const admitCounterpartyInvitationReader = (
  scope: OperationalScope,
  rule: CommunicationsReaderRule,
): Effect.Effect<void, ReadPermissionDenied> =>
  isReaderOf(scope, rule)
    ? Effect.void
    : Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'Only the registered Communications workload may read this Counterparty invitation answer',
        }),
      );

/**
 * A failure or defect of an owner port or of the seal ends here, before any span of the Read closes: it may carry the
 * address, the link or the proof, so nothing of it is kept. An interrupted call stays interrupted.
 */
const contained = <Value, Failure, Requirements>(call: () => Effect.Effect<Value, Failure, Requirements>) =>
  // suspended, so a port that throws before it returns its program ends here too
  Effect.suspend(call).pipe(
    Effect.exit,
    Effect.flatMap((exit) => {
      if (Exit.isSuccess(exit)) {
        return Effect.succeed(exit.value);
      }
      return Cause.hasInterruptsOnly(exit.cause) ? Effect.interrupt : Effect.fail(unavailable());
    }),
  );

const releasedText = (value: string) =>
  Schema.is(CounterpartyInvitationReleasedTextSchema)(value) ? Effect.succeed(value) : Effect.fail(unavailable());

/** The owner of one Read transaction. A part the deployment does not compose leaves the Read unavailable. */
export const counterpartyInvitationReadServicesForTransaction = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
) => {
  const { legalEntityId, tenantId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(
      new OperationContextUnavailable({
        code: 'operation_context_unavailable',
        reason: 'A Counterparty invitation answer requires a trusted Legal Entity scope',
      }),
    );
  }
  const owner: CounterpartyInvitationReleaseScope = { legalEntityId, tenantId };
  return Effect.all(
    {
      digest: CommerceAuthSha256,
      facts: Effect.serviceOption(CounterpartyInvitationMessageFacts),
      sealer: CounterpartyInvitationProofSealer,
    },
    { concurrency: 1 },
  ).pipe(
    Effect.map(({ digest, facts, sealer }) => ({
      decide: (subject: CounterpartyInvitationReleaseSubject) =>
        decideCounterpartyInvitationRelease(transaction, owner, subject),
      facts,
      operation: scope,
      owner,
      /**
       * The address this release sends the proof to, kept as a digest keyed by the proof so that the signed-in customer
       * who accepts it can be compared with it (product owner, 8 December 2026). The first release records it; a release
       * to another address than the one recorded releases nothing.
       */
      recordRecipient: (
        subject: CounterpartyInvitationReleaseSubject,
        proof: Redacted.Redacted,
        address: Redacted.Redacted,
      ) =>
        invitationRecipientDigest(digest, proof, address).pipe(
          Effect.flatMap((recipientDigest) =>
            recordInvitationProofRecipient(transaction, {
              invitationId: subject.invitationId,
              proofReference: subject.proofReference,
              recipientDigest,
            }),
          ),
        ),
      release: (subject: CounterpartyInvitationReleaseSubject) =>
        releaseCounterpartyInvitationProof(transaction, owner, subject, sealer),
    })),
  );
};

export type CounterpartyInvitationReadServices = Effect.Success<
  ReturnType<typeof counterpartyInvitationReadServicesForTransaction>
>;

const refused = (reason: CounterpartyInvitationRefusal) => ({ kind: 'REFUSED' as const, reason });

const subjectOf = (input: CounterpartyInvitationAssessmentRequest): CounterpartyInvitationReleaseSubject => ({
  counterpartyResourceId: input.counterpartyId,
  invitationId: input.invitationId,
  issueActionInvocationId: input.issueActionInvocationId,
  proofReference: input.proofReference,
  storefrontResourceId: input.storefrontId ?? null,
});

const ownerScopeOf = (input: CounterpartyInvitationAssessmentRequest, owner: CounterpartyInvitationReleaseScope) => ({
  counterpartyResourceId: input.counterpartyId,
  legalEntityId: owner.legalEntityId,
  storefrontResourceId: input.storefrontId ?? null,
  tenantId: owner.tenantId,
});

type InvitationFacts = Pick<CounterpartyInvitationReadServices, 'facts' | 'operation' | 'owner'>;

const messageFacts = (services: InvitationFacts) =>
  Option.match(services.facts, { onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed });

const originalAddress = Effect.fn('CounterpartyInvitationOwnerAnswers.originalAddress')(function* address(
  input: CounterpartyInvitationAssessmentRequest,
  services: Deliverable,
) {
  const facts = yield* messageFacts(services);
  // exactly the two delivery fields: a sealed binding carries more than the supplier may be told
  const { deliveryMethod, deliveryReference } = services;
  const resolved = yield* contained(() =>
    facts.originalAddress({
      ...ownerScopeOf(input, services.owner),
      deliveryMethod,
      deliveryReference,
      operation: services.operation,
    }),
  );
  if (Option.isSome(resolved)) {
    yield* resolved.value.pipe(Redacted.value, releasedText);
  }
  return resolved;
});

const approvedCompanyName = Effect.fn('CounterpartyInvitationOwnerAnswers.approvedCompanyName')(function* name(
  services: InvitationFacts,
  input: CounterpartyInvitationAssessmentRequest,
) {
  const facts = yield* messageFacts(services);
  const approved = yield* contained(() => facts.approvedCompanyName(ownerScopeOf(input, services.owner)));
  return Option.isNone(approved) ? approved : Option.some(yield* releasedText(approved.value));
});

const contactTied = Effect.fn('CounterpartyInvitationOwnerAnswers.contactTied')(function* tied(
  input: CounterpartyInvitationAssessmentRequest,
  services: Deliverable,
) {
  const facts = yield* messageFacts(services);
  const { deliveryMethod, deliveryReference } = services;
  return yield* contained(() =>
    facts.contactTied({
      ...ownerScopeOf(input, services.owner),
      deliveryMethod,
      deliveryReference,
      operation: services.operation,
    }),
  );
});

const claimLinkConfigured = Effect.fn('CounterpartyInvitationOwnerAnswers.claimLinkConfigured')(function* configured(
  services: InvitationFacts,
  input: CounterpartyInvitationAssessmentRequest,
) {
  const facts = yield* messageFacts(services);
  return yield* contained(() => facts.claimLinkConfigured(ownerScopeOf(input, services.owner)));
});

/**
 * Whether the release asks for another intent, proof or issuing operation than the one the Shell traced the asking
 * handoff delivery to (#2380). A Shell that signs no trace states nothing: the release is then judged as before, so
 * neither deployment waits for the other. The attempt is Communications' own number of that intent; no owner record
 * holds it before the release, so it is only echoed.
 */
const asksForAnotherHandoff = (input: CounterpartyInvitationReleaseRequest, operation: OperationalScope) => {
  const handoff = readVerifiedGatewayWorkload(operation)?.invitationHandoff;
  return (
    handoff !== undefined &&
    (handoff.intentId !== input.binding.intentId ||
      handoff.issueActionInvocationId !== input.issueActionInvocationId ||
      handoff.proofReference !== input.proofReference)
  );
};

/** Only the delivery coordinates and deployment facts survive commit, never a proof or a transaction-bound service. */
export const loadCounterpartyInvitation = Effect.fn('CounterpartyInvitationOwnerAnswers.load')(function* load(
  input: CounterpartyInvitationAssessmentRequest,
  services: CounterpartyInvitationReadServices,
) {
  if (input.contactProofReference !== input.proofReference) {
    return refused('BINDING_MISMATCH');
  }
  const decision = yield* contained(() => services.decide(subjectOf(input)));
  if (decision.kind !== 'RELEASABLE') {
    return decision;
  }
  const { deliveryMethod, deliveryReference, expiresAt } = decision.sealBinding;
  return {
    contactRule: decision.contactRule,
    deliveryMethod,
    deliveryReference,
    expiresAt,
    facts: services.facts,
    kind: 'RELEASABLE' as const,
    operation: services.operation,
    owner: services.owner,
  };
});

export const loadCounterpartyInvitationRelease = (
  input: CounterpartyInvitationReleaseRequest,
  services: CounterpartyInvitationReadServices,
) =>
  asksForAnotherHandoff(input, services.operation)
    ? Effect.succeed(refused('BINDING_MISMATCH'))
    : loadCounterpartyInvitation(input, services);

export type LoadedCounterpartyInvitation = Effect.Success<ReturnType<typeof loadCounterpartyInvitation>>;
type Deliverable = Extract<LoadedCounterpartyInvitation, { kind: 'RELEASABLE' }>;

/** Party Registry answers after the owner transaction closes. Staff invitations retain the Party-read rule. */
const currentContact = Effect.fn('CounterpartyInvitationOwnerAnswers.currentContact')(function* currentContact(
  input: CounterpartyInvitationAssessmentRequest,
  loaded: Deliverable,
) {
  const address = yield* originalAddress(input, loaded);
  if (Option.isNone(address)) {
    return refused('CONTACT_NOT_CURRENT');
  }
  if (loaded.contactRule === 'COMPANY_TIE' && !(yield* contactTied(input, loaded))) {
    return refused('CONTACT_NOT_TIED');
  }
  return { endpoint: address.value, kind: 'CURRENT' as const };
});

/** The safe assessment: the same judgement as the release, which opens nothing. */
export const counterpartyInvitationAssessmentAnswer = Effect.fn('CounterpartyInvitationOwnerAnswers.assessment')(
  function* assessment(
    input: CounterpartyInvitationAssessmentRequest,
    loaded: LoadedCounterpartyInvitation,
  ): Effect.fn.Return<CounterpartyInvitationAssessmentResponse, ReadHandlerUnavailable> {
    if (loaded.kind !== 'RELEASABLE') {
      return loaded;
    }
    const contact = yield* currentContact(input, loaded);
    if (contact.kind === 'REFUSED') {
      return contact;
    }
    const [company, linkConfigured] = yield* Effect.all(
      [approvedCompanyName(loaded, input), claimLinkConfigured(loaded, input)],
      { concurrency: 1 },
    );
    const expiresAt = yield* Option.match(DateTime.make(loaded.expiresAt), {
      onNone: () => Effect.fail(unavailable()),
      onSome: (instant) => instant.pipe(DateTime.toUtc, Effect.succeed),
    });
    return {
      claimLinkTemplate: linkConfigured ? ('CONFIGURED' as const) : ('MISSING' as const),
      endpointMask: maskedAddressOf(contact.endpoint),
      expiresAt,
      invitationId: input.invitationId,
      invitingCompanyName: Option.match(company, {
        onNone: () => ({ kind: 'MISSING' as const }),
        onSome: (approved) => ({ kind: 'APPROVED' as const, name: approved }),
      }),
      kind: 'CURRENT',
      proofReference: input.proofReference,
    };
  },
);

type ReleaseStep = (
  services: Pick<CounterpartyInvitationReadServices, 'release' | 'recordRecipient'>,
) => Effect.Effect<CounterpartyInvitationReleaseResponse, ReadHandlerUnavailable>;

const releaseCurrent = Effect.fn('CounterpartyInvitationOwnerAnswers.releaseCurrent')(function* releaseCurrent(
  input: CounterpartyInvitationReleaseRequest,
  loaded: Deliverable,
  endpoint: Redacted.Redacted,
  invitingCompanyName: string,
  services: Parameters<ReleaseStep>[0],
): Effect.fn.Return<CounterpartyInvitationReleaseResponse, ReadHandlerUnavailable> {
  const released = yield* contained(() => services.release(subjectOf(input)));
  if (released.kind !== 'RELEASED') {
    return released;
  }
  if (
    released.contactRule !== loaded.contactRule ||
    released.deliveryMethod !== loaded.deliveryMethod ||
    released.deliveryReference !== loaded.deliveryReference
  ) {
    return refused('BINDING_MISMATCH');
  }
  const recorded = yield* contained(() => services.recordRecipient(subjectOf(input), released.proof, endpoint));
  if (recorded !== 'RECORDED' && recorded !== 'REPLAYED') {
    return yield* unavailable();
  }
  const facts = yield* messageFacts(loaded);
  const claimLink = yield* contained(() =>
    facts.claimLink({
      ...ownerScopeOf(input, loaded.owner),
      invitationId: input.invitationId,
      proof: released.proof,
      proofReference: input.proofReference,
    }),
  );
  yield* claimLink.pipe(Redacted.value, releasedText);
  return {
    binding: input.binding,
    claimLink,
    endpoint,
    invitationId: input.invitationId,
    invitingCompanyName,
    kind: 'RELEASED',
    proofReference: input.proofReference,
  };
});

/** Authorize again after Party Registry answers. Opening, binding the recipient and composing the link are atomic. */
export const counterpartyInvitationReleaseAnswer = Effect.fn('CounterpartyInvitationOwnerAnswers.release')(
  function* release<Failure, Requirements>(
    input: CounterpartyInvitationReleaseRequest,
    loaded: LoadedCounterpartyInvitation,
    transaction: (use: ReleaseStep) => Effect.Effect<CounterpartyInvitationReleaseResponse, Failure, Requirements>,
  ): Effect.fn.Return<CounterpartyInvitationReleaseResponse, ReadHandlerUnavailable, Requirements> {
    if (loaded.kind !== 'RELEASABLE') {
      return loaded;
    }
    const contact = yield* currentContact(input, loaded);
    if (contact.kind === 'REFUSED') {
      return contact;
    }
    const company = yield* approvedCompanyName(loaded, input);
    if (Option.isNone(company)) {
      return yield* unavailable();
    }
    return yield* contained(() =>
      transaction((services) => releaseCurrent(input, loaded, contact.endpoint, company.value, services)),
    );
  },
);
