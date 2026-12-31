import { Effect, Option, Predicate } from 'effect';
import type { PreparedActionExecutionV2, PreparedActionProposalV2 } from '../access/approvals/action-lifecycle-v2.ts';
import { approvedImageState, proposalImageState } from '../access/approvals/prepared-action-step-v2.ts';
import { and, eq, isNull } from 'drizzle-orm';
import { actionInvocations as invocations, accessMandates as mandates } from '../db/schema.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { MediaImageUpload } from '../media/media-image-contract.ts';
import type { MediaLinkTarget } from '../media/media-image-store.ts';
import { mediaStoreUnavailable } from '../media/media-store-unavailable.ts';
import type { ProposalImageBinding, ProposalImageHold } from '../media/proposal-image.ts';
import type { OperationalScope } from '../operations/context.ts';
import { computeCanonicalValueHash } from './canonical-value-hash.ts';
import {
  readProposalImageReference,
  selectProposalImage,
  originalImageRequestHash,
} from './proposal-image-reference.ts';

export type ProposalImageIntent = Omit<ProposalImageBinding, 'provider' | 'full' | 'thumbnail'> & {
  readonly target: MediaLinkTarget;
  readonly upload: MediaImageUpload;
};
type ApprovedRead = ProposalImageHold & { readonly executionInvocationId: string };
const refused = () => mediaStoreUnavailable('No current authority for this proposal image');

// Private, phase-specific, short-lived capabilities. Neither an identity record, a spread nor a parked
// command is authority. The reservation or read fence consumes its grant only in this transaction.
const issuer = Symbol('ImageProposal.admit');
class Admission<Phase extends string, Value> {
  readonly #phase: Phase;
  #value: Value | null;
  constructor(key: typeof issuer, phase: Phase, value: Value) {
    if (key !== issuer) {
      throw refused();
    }
    this.#phase = phase;
    this.#value = value;
    Object.freeze(this);
  }
  static consume<P extends string, V>(grant: Admission<P, V>, phase: P) {
    return Effect.suspend(() => {
      if (!Predicate.isObject(grant) || !(#value in grant) || grant.#phase !== phase || grant.#value === null) {
        return Effect.fail(refused());
      }
      const value = grant.#value;
      grant.#value = null;
      return Effect.succeed(value);
    });
  }
  close() {
    this.#value = null;
  }
}
export type ProposalImageAdmission = Admission<'propose', ProposalImageIntent>;
export type ApprovedImageAdmission = Admission<'approved', ApprovedRead>;
export const requireProposalImage = (grant: ProposalImageAdmission) => Admission.consume(grant, 'propose');
export const requireApprovedImage = (grant: ApprovedImageAdmission) => Admission.consume(grant, 'approved');

interface Snapshot {
  readonly scope: OperationalScope;
  readonly transaction: CoreTransaction;
}
export const withProposalImageAdmission = Effect.fn('ImageProposal.admit')(function* withProposalImageAdmission<A, E>(
  input: Snapshot & { readonly preparation: PreparedActionProposalV2; readonly requestHash: string },
  reserve: (grant: ProposalImageAdmission) => Effect.Effect<A, E>,
) {
  const state = proposalImageState(input.preparation);
  if (
    state === undefined ||
    state.scopeHash !== computeCanonicalValueHash(input.scope) ||
    state.requester.principalId !== input.scope.principalId
  ) {
    return yield* refused();
  }
  const selected = yield* selectProposalImage({
    command: state.command,
    proposalInvocationId: state.actionInvocationId,
    registration: state.source.registration,
    scope: input.scope,
  });
  if (Option.isNone(selected) || selected.value.intent.originalRequestHash !== input.requestHash) {
    return yield* refused();
  }
  yield* state.recheckImage(input.transaction);
  yield* selected.value.preflight;
  const grant: ProposalImageAdmission = new Admission(issuer, 'propose', selected.value.intent);
  return yield* Effect.suspend(() => reserve(grant)).pipe(Effect.ensuring(Effect.sync(() => grant.close())));
});

export const withApprovedImageAdmission = Effect.fn('ImageProposal.approved')(function* withApprovedImageAdmission<
  A,
  E,
>(
  input: Snapshot & {
    readonly executionInvocationId: string;
    readonly mandateId: string;
    readonly preparation: PreparedActionExecutionV2;
  },
  verify: (grant: ApprovedImageAdmission) => Effect.Effect<A, E>,
) {
  const state = approvedImageState(input.preparation);
  if (
    state === undefined ||
    state.scopeHash !== computeCanonicalValueHash(input.scope) ||
    state.proposal.status !== 'approved' ||
    state.proposal.approval?.approverId !== input.scope.principalId
  ) {
    return yield* refused();
  }
  const reference = yield* readProposalImageReference({
    command: state.command,
    registration: state.source.registration,
    scope: input.scope,
  });
  if (
    reference.binding.requesterPrincipalId !== state.proposal.requester.principalId ||
    reference.proposalId !== state.proposal.id ||
    reference.commandDigest !== state.proposal.commandDigest ||
    input.executionInvocationId === reference.binding.proposalInvocationId
  ) {
    return yield* refused();
  }
  const { binding } = reference;
  const rows = yield* input.transaction
    .select({ id: invocations.actionInvocationId })
    .from(invocations)
    .innerJoin(
      mandates,
      and(
        eq(mandates.tenantId, binding.tenantId),
        eq(mandates.proposalId, reference.proposalId),
        eq(mandates.scopeId, state.proposal.scopeId),
        eq(mandates.mandateId, input.mandateId),
        eq(mandates.commandDigest, reference.commandDigest),
        eq(mandates.approverId, input.scope.principalId),
      ),
    )
    .where(
      and(
        eq(invocations.actionInvocationId, input.executionInvocationId),
        eq(invocations.tenantId, binding.tenantId),
        eq(invocations.legalEntityId, binding.legalEntityId),
        eq(invocations.actionKey, binding.actionKey),
        eq(invocations.principalId, input.scope.principalId),
        eq(invocations.idempotencyKey, `mandate:${input.mandateId}`),
        eq(invocations.requestHash, originalImageRequestHash(state.command, input.scope.principalId)),
        eq(invocations.status, 'received'),
        isNull(invocations.completedAt),
      ),
    )
    .for('update', { of: invocations })
    .pipe(Effect.mapError(mediaStoreUnavailable));
  if (rows.length !== 1) {
    return yield* refused();
  }
  yield* state.recheckImage(input.transaction, input.executionInvocationId);
  const grant: ApprovedImageAdmission = new Admission(issuer, 'approved', {
    binding: reference.binding,
    commandDigest: reference.commandDigest,
    executionInvocationId: input.executionInvocationId,
    expiresAt: state.proposal.expiresAt,
    proposalId: reference.proposalId,
  });
  return yield* Effect.suspend(() => verify(grant)).pipe(Effect.ensuring(Effect.sync(() => grant.close())));
});
