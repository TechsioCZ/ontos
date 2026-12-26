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

const messageFacts = (services: CounterpartyInvitationReadServices) =>
  Option.match(services.facts, { onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed });

const originalAddress = Effect.fn('CounterpartyInvitationOwnerAnswers.originalAddress')(function* address(
  services: CounterpartyInvitationReadServices,
  input: CounterpartyInvitationAssessmentRequest,
  binding: {
    readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
    readonly deliveryReference: string;
  },
) {
  const facts = yield* messageFacts(services);
  // exactly the two delivery fields: a sealed binding carries more than the supplier may be told
  const { deliveryMethod, deliveryReference } = binding;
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
  services: CounterpartyInvitationReadServices,
  input: CounterpartyInvitationAssessmentRequest,
) {
  const facts = yield* messageFacts(services);
  const approved = yield* contained(() => facts.approvedCompanyName(ownerScopeOf(input, services.owner)));
  return Option.isNone(approved) ? approved : Option.some(yield* releasedText(approved.value));
});

const contactTied = Effect.fn('CounterpartyInvitationOwnerAnswers.contactTied')(function* tied(
  services: CounterpartyInvitationReadServices,
  input: CounterpartyInvitationAssessmentRequest,
  binding: {
    readonly deliveryMethod: 'VERIFIED_CONTACT_POINT' | 'APPROVED_RECIPIENT_DISCOVERY';
    readonly deliveryReference: string;
  },
) {
  const facts = yield* messageFacts(services);
  const { deliveryMethod, deliveryReference } = binding;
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
  services: CounterpartyInvitationReadServices,
  input: CounterpartyInvitationAssessmentRequest,
) {
  const facts = yield* messageFacts(services);
  return yield* contained(() => facts.claimLinkConfigured(ownerScopeOf(input, services.owner)));
});

/** The safe assessment: the same judgement as the release, which opens nothing. */
export const counterpartyInvitationAssessmentAnswer = Effect.fn('CounterpartyInvitationOwnerAnswers.assessment')(
  function* assessment(
    input: CounterpartyInvitationAssessmentRequest,
    services: CounterpartyInvitationReadServices,
  ): Effect.fn.Return<CounterpartyInvitationAssessmentResponse, ReadHandlerUnavailable> {
    if (input.contactProofReference !== input.proofReference) {
      return refused('BINDING_MISMATCH');
    }
    const decision = yield* contained(() => services.decide(subjectOf(input)));
    if (decision.kind === 'UNCONFIRMED') {
      return { kind: 'UNCONFIRMED' };
    }
    if (decision.kind === 'REFUSED') {
      return refused(decision.reason);
    }
    const address = yield* originalAddress(services, input, decision.sealBinding);
    if (Option.isNone(address)) {
      return refused('CONTACT_NOT_CURRENT');
    }
    // only a contact the company rule admitted is held to the tie again; a staff inviter's keeps the Party-read rule
    if (decision.contactRule === 'COMPANY_TIE' && !(yield* contactTied(services, input, decision.sealBinding))) {
      return refused('CONTACT_NOT_TIED');
    }
    const [company, linkConfigured] = yield* Effect.all(
      [approvedCompanyName(services, input), claimLinkConfigured(services, input)],
      { concurrency: 1 },
    );
    const expiresAt = yield* Option.match(DateTime.make(decision.sealBinding.expiresAt), {
      onNone: () => Effect.fail(unavailable()),
      onSome: (instant) => instant.pipe(DateTime.toUtc, Effect.succeed),
    });
    return {
      claimLinkTemplate: linkConfigured ? ('CONFIGURED' as const) : ('MISSING' as const),
      endpointMask: maskedAddressOf(address.value),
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

/** The protected release of one attempt. Anything missing for a complete message releases nothing. */
export const counterpartyInvitationReleaseAnswer = Effect.fn('CounterpartyInvitationOwnerAnswers.release')(
  function* release(
    input: CounterpartyInvitationReleaseRequest,
    services: CounterpartyInvitationReadServices,
  ): Effect.fn.Return<CounterpartyInvitationReleaseResponse, ReadHandlerUnavailable> {
    if (input.contactProofReference !== input.proofReference || asksForAnotherHandoff(input, services.operation)) {
      return refused('BINDING_MISMATCH');
    }
    const released = yield* contained(() => services.release(subjectOf(input)));
    if (released.kind === 'UNCONFIRMED') {
      return { kind: 'UNCONFIRMED' };
    }
    if (released.kind === 'REFUSED') {
      return refused(released.reason);
    }
    const endpoint = yield* originalAddress(services, input, released);
    if (Option.isNone(endpoint)) {
      return refused('CONTACT_NOT_CURRENT');
    }
    if (released.contactRule === 'COMPANY_TIE' && !(yield* contactTied(services, input, released))) {
      return refused('CONTACT_NOT_TIED');
    }
    const company = yield* approvedCompanyName(services, input);
    if (Option.isNone(company)) {
      return yield* unavailable();
    }
    const recorded = yield* contained(() => services.recordRecipient(subjectOf(input), released.proof, endpoint.value));
    if (recorded !== 'RECORDED' && recorded !== 'REPLAYED') {
      return yield* unavailable();
    }
    const facts = yield* messageFacts(services);
    const claimLink = yield* contained(() =>
      facts.claimLink({
        ...ownerScopeOf(input, services.owner),
        invitationId: input.invitationId,
        proof: released.proof,
        proofReference: input.proofReference,
      }),
    );
    yield* claimLink.pipe(Redacted.value, releasedText);
    return {
      binding: input.binding,
      claimLink,
      endpoint: endpoint.value,
      invitationId: input.invitationId,
      invitingCompanyName: company.value,
      kind: 'RELEASED',
      proofReference: input.proofReference,
    };
  },
);
