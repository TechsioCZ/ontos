import { PreparedActionStepV2 } from '../access/approvals/prepared-action-step-v2.ts';
import { Effect, Option } from 'effect';
import type { Proposal } from '../access/model.ts';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import { refuseInsideDatabaseTransaction } from '../db/transaction-io-guard.ts';
import { isImageProvider } from '../media/asset-storage.ts';
import { ImageObjectStorage, ObjectStorage } from '../media/object-storage.ts';
import { mediaStoreUnavailable } from '../media/media-store-unavailable.ts';
import {
  prepareProposalImage,
  protectProposalImage,
  readHeldProposalImage,
  verifiedProposalImage,
} from '../media/proposal-image.ts';
import type { ReservedProposalImage, VerifiedProposalImageHold } from '../media/proposal-image.ts';
import { decodeActionCommandV2 } from '../access/approvals/action-command-v2.ts';
import { projectProposalImage, readProposalImageReference, selectProposalImage } from './proposal-image-reference.ts';
import type { ImageCommand } from './proposal-image-reference.ts';

const refused = () => mediaStoreUnavailable('Invalid verified proposal image');
/** Only an owner request host can supply this dedicated image service. Never consult the document service. */
export const inImageStore = Effect.fn('ImageProposal.inImageStore')(function* inImageStore<A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Image proposal');
  const store = yield* Effect.serviceOption(ImageObjectStorage);
  if (Option.isNone(store) || !isImageProvider(store.value.providerId) || store.value.conditionalCreate !== true) {
    return yield* refused();
  }
  const client = yield* Effect.serviceOption(ObjectStorage);
  if (Option.isNone(client) || client.value !== store.value) {
    return yield* refused();
  }
  return yield* effect;
});

const issuer = Symbol('ImageProposal.verified');
export const prepareProjection = Effect.fn('ImageProposal.prepareProjection')(function* prepareProjection(
  input: ImageCommand & { readonly proposalInvocationId: string },
  reserved: ReservedProposalImage,
  onSettled: (prepared: Effect.Success<ReturnType<typeof prepareProposalImage>>) => void,
) {
  const selected = yield* selectProposalImage(input);
  if (Option.isNone(selected)) {
    return yield* refused();
  }
  const prepared = yield* prepareProposalImage(reserved);
  onSettled(prepared);
  const binding = yield* verifiedProposalImage(prepared, selected.value.intent);
  const projection = yield* projectProposalImage(input, binding);
  const issued = Object.freeze({ ...projection, binding, prepared });
  return { command: issued.command, image: new PreparedActionStepV2(issued, issuer) };
});
export type IssuedProjection = Effect.Success<ReturnType<typeof prepareProjection>>['image'];
export const checkProjection = Effect.fn('ImageProposal.checkProjection')(function* checkProjection(
  input: ImageCommand,
  receipt: IssuedProjection,
  invocation: string,
) {
  const reference = yield* readProposalImageReference(input);
  const projection = PreparedActionStepV2.read(receipt, issuer);
  if (
    projection === undefined ||
    projection.commandDigest !== reference.commandDigest ||
    projection.proposalId !== reference.proposalId ||
    reference.binding.requesterPrincipalId !== input.scope.principalId ||
    reference.binding.proposalInvocationId !== invocation
  ) {
    return yield* refused();
  }
  return yield* Effect.void;
});
export const protectProjection = Effect.fn('ImageProposal.protectProjection')(function* protectProjection(
  tx: ScopedTransactionExecutor,
  receipt: IssuedProjection,
  proposal: Proposal,
) {
  const image = PreparedActionStepV2.read(receipt, issuer);
  if (
    image === undefined ||
    proposal.status !== 'pending' ||
    proposal.commandDigest !== image.commandDigest ||
    proposal.id !== image.proposalId
  ) {
    return yield* refused();
  }
  const { binding } = image;
  return yield* protectProposalImage(tx, {
    binding,
    commandDigest: proposal.commandDigest,
    expiresAt: proposal.expiresAt,
    prepared: image.prepared,
    proposalId: proposal.id,
  });
});

/** No caller-supplied payload. Decode only after Core read and verified the held objects outside SQL. */
export const restoreApprovedImage = Effect.fn('ImageProposal.restoreApprovedImage')(function* restoreApprovedImage(
  input: ImageCommand,
  verified: VerifiedProposalImageHold,
  onSettled: () => void,
) {
  const reference = yield* readProposalImageReference(input);
  const { mediaAssetId, prepared, upload } = yield* readHeldProposalImage(verified, reference);
  onSettled();
  const command = yield* decodeActionCommandV2({ ...input.command, payload: reference.replace(upload) });
  const original = { ...input, command };
  const { proposalInvocationId, requesterPrincipalId } = reference.binding;
  const selected = yield* selectProposalImage({ ...original, proposalInvocationId }, requesterPrincipalId);
  if (Option.isNone(selected) || selected.value.intent.mediaAssetId !== mediaAssetId) {
    return yield* refused();
  }
  const projection = yield* projectProposalImage(original, reference.binding, requesterPrincipalId);
  if (projection.commandDigest !== reference.commandDigest) {
    return yield* refused();
  }
  yield* selected.value.preflight;
  return { approvedImage: Object.freeze({ mediaAssetId, prepared }), payload: command.payload };
});
