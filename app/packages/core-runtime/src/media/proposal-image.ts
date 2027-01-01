import { Effect, Predicate, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Base64 } from 'effect/encoding';
import { requireApprovedImage, requireProposalImage } from '../actions/proposal-image-admission.ts';
import type { ApprovedImageAdmission, ProposalImageAdmission } from '../actions/proposal-image-admission.ts';
import { refuseInsideDatabaseTransaction } from '../db/transaction-io-guard.ts';
import { isCanonicalBase64, sameAdmission, snapshot, validateImage } from './image-admission.ts';
import type { ValidatedRendition } from './image-admission.ts';
import { imageStageOwner } from './image-stage.ts';
import { MediaImageUploadSchema } from './media-image-contract.ts';
import type { MediaImageMimeType, MediaImageUpload } from './media-image-contract.ts';
import type { AdmittedImage, MediaLinkTarget, PreparedLinkedMediaImage } from './media-image-store.ts';
import { mediaStoreUnavailable as unavailable } from './media-store-unavailable.ts';
import type { MediaStoreUnavailable } from './media-store-unavailable.ts';
import {
  bindingHash,
  finishClaim,
  invalid,
  locations,
  openReader,
  protectClaim,
  reserveClaim,
  settleWriterClaim,
} from './proposal-image-holds.ts';
import type { MediaTx, Reader } from './proposal-image-holds.ts';
import {
  assertImageReleased,
  imageObjectStorage,
  readMediaRenditionObject,
  storeMediaRenditionObject,
} from './rendition-object.ts';

export interface ProposalImagePart {
  readonly byteSize: number;
  readonly height?: number;
  readonly mimeType: MediaImageMimeType;
  readonly sha256: string;
  readonly width?: number;
}
export interface ProposalImageBinding {
  readonly actionKey: string;
  readonly full: ProposalImagePart;
  readonly legalEntityId: string | undefined;
  readonly mediaAssetId: string;
  readonly originalRequestHash: string;
  readonly ownerTargetHash: string;
  readonly proposalInvocationId: string;
  readonly provider: string;
  readonly requesterPrincipalId: string;
  readonly tenantId: string;
  readonly thumbnail?: ProposalImagePart;
}
export interface ProposalImageHold {
  readonly binding: ProposalImageBinding;
  readonly commandDigest: string;
  readonly expiresAt: Date;
  readonly proposalId: string;
}
interface Reservation {
  readonly admission: AdmittedImage;
  readonly binding: ProposalImageBinding;
  readonly readOnly: boolean;
  readonly sealedAt: Date | null;
  readonly writerId: string;
}
interface Read {
  phase: 'ready' | 'reading' | 'settled' | 'closed';
  readonly reader: Reader;
  readonly sealedAt: Date | null;
}
type Facts =
  | { readonly kind: 'reserve'; readonly reservation: Reservation; used: boolean }
  | { readonly created: boolean; readonly kind: 'prepared'; readonly reservation: Reservation }
  | { readonly kind: 'verified'; readonly read: Read }
  | { readonly admission: AdmittedImage; readonly kind: 'approved'; readonly read: Read };
// Only Core mints these one-operation receipts. Neither serialization nor a copied constructor is authority.
const issuer = Symbol('core.media.proposal');
class Ticket<T extends Facts> {
  readonly #facts: T;
  constructor(key: typeof issuer, facts: T) {
    if (key !== issuer) {
      throw invalid();
    }
    this.#facts = facts;
  }
  static open(
    key: typeof issuer,
    ticket: ReservedProposalImage | VerifiedProposalImageHold | PreparedLinkedMediaImage,
  ): Facts | undefined {
    return key === issuer && Predicate.isObject(ticket) && #facts in ticket ? ticket.#facts : undefined;
  }
}
export type ReservedProposalImage = Ticket<Extract<Facts, { kind: 'reserve' }>>;
export type VerifiedProposalImageHold = Ticket<Extract<Facts, { kind: 'verified' }>>;
export type ProposalPreparation = Ticket<Extract<Facts, { kind: 'approved' | 'prepared' }>>;
const nonce = () => Effect.try({ catch: unavailable, try: () => SecureRandom.uuidV4Unsafe() });
const dimensions = ({
  height,
  width,
}: {
  readonly height?: number | undefined;
  readonly width?: number | undefined;
}) => {
  if (height === undefined) {
    return width === undefined ? {} : { width };
  }
  return width === undefined ? { height } : { height, width };
};
const part = (input: ValidatedRendition): ProposalImagePart => ({
  byteSize: input.bytes.byteLength,
  mimeType: input.mimeType,
  sha256: input.contentSha256,
  ...dimensions(input),
});
const copyHold = (hold: ProposalImageHold): ProposalImageHold => ({
  binding: structuredClone(hold.binding),
  commandDigest: hold.commandDigest,
  expiresAt: structuredClone(hold.expiresAt),
  proposalId: hold.proposalId,
});

/** Only an active requester PROPOSE attestation can reserve. This transaction must commit before prepare. */
export const reserveProposalImage = Effect.fn('CoreMedia.reserveProposalImage')(function* reserveProposalImage(
  tx: MediaTx,
  admission: ProposalImageAdmission,
): Effect.fn.Return<ReservedProposalImage, MediaStoreUnavailable> {
  const intent = yield* requireProposalImage(admission);
  const image = snapshot(intent);
  const { legalEntityId, mediaAssetId, tenantId } = image;
  const { actionKey, originalRequestHash, ownerTargetHash, proposalInvocationId, requesterPrincipalId } = intent;
  if (
    tx.scope.tenantId !== tenantId ||
    tx.scope.legalEntityId !== legalEntityId ||
    imageStageOwner(image.target) !== ownerTargetHash ||
    !Schema.is(MediaImageUploadSchema)(image.upload)
  ) {
    return yield* invalid();
  }
  const storage = yield* imageObjectStorage(tenantId);
  const { full, renditions } = yield* validateImage(image).pipe(Effect.mapError(unavailable));
  // Approved readback re-encodes canonical base64. Never park a command whose exact request hash
  // cannot round-trip, including alternate spellings of the same bytes.
  if (
    !isCanonicalBase64(image.upload.full.contentBase64, full.bytes) ||
    (renditions[1] !== undefined &&
      !isCanonicalBase64(image.upload.thumbnail?.contentBase64 ?? '', renditions[1].bytes))
  ) {
    return yield* invalid();
  }
  const identity = {
    actionKey,
    full: part(full),
    legalEntityId,
    mediaAssetId,
    originalRequestHash,
    ownerTargetHash,
    proposalInvocationId,
    provider: storage.providerId,
    requesterPrincipalId,
    tenantId,
  };
  const binding: ProposalImageBinding =
    renditions[1] === undefined ? identity : { ...identity, thumbnail: part(renditions[1]) };
  const writerId = yield* nonce();
  const { readOnly, sealedAt } = yield* reserveClaim(tx, binding, writerId);
  yield* assertImageReleased(tenantId);
  return new Ticket<Extract<Facts, { kind: 'reserve' }>>(issuer, {
    kind: 'reserve',
    reservation: { admission: image, binding, readOnly, sealedAt, writerId },
    used: false,
  });
});

export const prepareProposalImage = Effect.fn('CoreMedia.prepareProposalImage')(function* prepareProposalImage(
  reserved: ReservedProposalImage,
) {
  yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Core Media proposal preparation');
  const proof = Ticket.open(issuer, reserved);
  if (proof?.kind !== 'reserve' || proof.used) {
    return yield* invalid();
  }
  proof.used = true;
  const { admission, binding, readOnly, sealedAt } = proof.reservation;
  const { mediaAssetId, tenantId } = binding;
  const storage = yield* imageObjectStorage(tenantId);
  if (storage.providerId !== binding.provider) {
    return yield* invalid();
  }
  // An unsealed read-only retry inherits the settled all-created identity after full readback.
  let created = readOnly && sealedAt === null;
  if (readOnly) {
    yield* Effect.forEach(
      locations(binding),
      (entry) =>
        assertImageReleased(tenantId).pipe(
          Effect.andThen(() => readMediaRenditionObject(storage, { ...entry, sealedAt })),
        ),
      { concurrency: 1, discard: true },
    );
  } else {
    const { renditions } = yield* validateImage(admission).pipe(Effect.mapError(unavailable));
    const results = yield* Effect.forEach(
      renditions,
      (entry) =>
        assertImageReleased(tenantId).pipe(
          Effect.andThen(() => storeMediaRenditionObject(storage, { ...entry, mediaAssetId, tenantId })),
        ),
      { concurrency: 1 },
    );
    created = results.every((result) => result.created);
  }
  yield* assertImageReleased(tenantId);
  const prepared: PreparedLinkedMediaImage = new Ticket<Extract<Facts, { kind: 'prepared' }>>(issuer, {
    created,
    kind: 'prepared',
    reservation: proof.reservation,
  });
  return prepared;
});

export const verifiedProposalImage = Effect.fn('CoreMedia.verifiedProposalImage')(function* verifiedProposalImage(
  prepared: PreparedLinkedMediaImage,
  expected: AdmittedImage,
) {
  const proof = Ticket.open(issuer, prepared);
  if (proof?.kind !== 'prepared' || !sameAdmission(proof.reservation.admission, expected)) {
    return yield* invalid();
  }
  return structuredClone(proof.reservation.binding);
});

/** Only after a known park rollback. A missing ticket, uncertain PUT or mixed creation stays held. */
export const endProposalImageWrite = Effect.fn('CoreMedia.endProposalImageWrite')(function* endProposalImageWrite(
  tx: MediaTx,
  prepared: PreparedLinkedMediaImage,
): Effect.fn.Return<void, MediaStoreUnavailable> {
  const proof = Ticket.open(issuer, prepared);
  if (proof?.kind !== 'prepared' || (!proof.created && proof.reservation.sealedAt === null)) {
    return yield* invalid();
  }
  const { binding, sealedAt, writerId } = proof.reservation;
  yield* assertImageReleased(binding.tenantId);
  yield* settleWriterClaim(tx, binding, writerId, sealedAt);
  return yield* assertImageReleased(binding.tenantId);
});

/** The caller already froze and parked the command in this transaction. Never accept bare metadata as proof. */
export const protectProposalImage = Effect.fn('CoreMedia.protectProposalImage')(function* protectProposalImage(
  tx: MediaTx,
  input: ProposalImageHold & { readonly prepared: PreparedLinkedMediaImage },
) {
  const proof = Ticket.open(issuer, input.prepared);
  const hold = copyHold(input);
  if (proof?.kind !== 'prepared' || bindingHash(proof.reservation.binding) !== bindingHash(hold.binding)) {
    return yield* invalid();
  }
  yield* assertImageReleased(hold.binding.tenantId);
  yield* protectClaim(tx, hold, proof.reservation.writerId, proof.created, proof.reservation.sealedAt !== null);
  return yield* assertImageReleased(hold.binding.tenantId);
});

export const verifyProposalImageHold = Effect.fn('CoreMedia.verifyProposalImageHold')(function* verifyProposalImageHold(
  tx: MediaTx,
  admission: ApprovedImageAdmission,
): Effect.fn.Return<VerifiedProposalImageHold, MediaStoreUnavailable> {
  const approved = yield* requireApprovedImage(admission);
  const reader: Reader = {
    ...copyHold(approved),
    executionInvocationId: approved.executionInvocationId,
    readerId: yield* nonce(),
  };
  yield* assertImageReleased(reader.binding.tenantId);
  const sealedAt = yield* openReader(tx, reader);
  yield* assertImageReleased(reader.binding.tenantId);
  return new Ticket<Extract<Facts, { kind: 'verified' }>>(issuer, {
    kind: 'verified',
    read: { phase: 'ready', reader, sealedAt },
  });
});

export const readHeldProposalImage = Effect.fn('CoreMedia.readHeldProposalImage')(function* readHeldProposalImage(
  verified: VerifiedProposalImageHold,
  input: { readonly filename: string; readonly target: MediaLinkTarget },
) {
  yield* refuseInsideDatabaseTransaction('outbound-fetch', 'Core Media approved proposal read');
  const proof = Ticket.open(issuer, verified);
  if (proof?.kind !== 'verified' || proof.read.phase !== 'ready') {
    return yield* invalid();
  }
  const { read } = proof;
  const { binding } = read.reader;
  const { legalEntityId, mediaAssetId, tenantId } = binding;
  const target = { ...input.target };
  const { filename } = input;
  if (
    imageStageOwner(target) !== binding.ownerTargetHash ||
    (target.tenantOnly === true) !== (legalEntityId === undefined)
  ) {
    return yield* invalid();
  }
  read.phase = 'reading';
  const fetch = Effect.gen(function* fetchHeld() {
    const storage = yield* imageObjectStorage(tenantId);
    if (storage.providerId !== binding.provider) {
      return yield* invalid();
    }
    const [full, thumbnail] = yield* Effect.forEach(
      locations(binding),
      (entry) =>
        assertImageReleased(tenantId).pipe(
          Effect.andThen(() => readMediaRenditionObject(storage, { ...entry, sealedAt: read.sealedAt })),
          Effect.map((bytes) => ({ contentBase64: Base64.encode(bytes), ...dimensions(entry) })),
        ),
      { concurrency: 1 },
    );
    yield* assertImageReleased(tenantId);
    if (full === undefined) {
      return yield* invalid();
    }
    const upload: MediaImageUpload = thumbnail === undefined ? { filename, full } : { filename, full, thumbnail };
    if (!Schema.is(MediaImageUploadSchema)(upload)) {
      return yield* invalid();
    }
    const admission = snapshot({ legalEntityId, mediaAssetId, target, tenantId, upload });
    const prepared: PreparedLinkedMediaImage = new Ticket<Extract<Facts, { kind: 'approved' }>>(issuer, {
      admission,
      kind: 'approved',
      read,
    });
    return { mediaAssetId, prepared, upload };
  });
  // A timeout or interruption is not evidence that a provider finished the read. Keep its fence.
  const result = yield* fetch;
  read.phase = 'settled';
  return result;
});

/** SQL only. The owner transaction must roll back on failure, including any subsequent link failure. */
export const adoptApprovedImage = Effect.fn('CoreMedia.adoptApprovedImage')(function* adoptApprovedImage(
  tx: MediaTx,
  prepared: PreparedLinkedMediaImage,
  input: AdmittedImage & { readonly actionInvocationId: string | undefined },
) {
  const proof = Ticket.open(issuer, prepared);
  if (
    proof?.kind !== 'approved' ||
    proof.read.phase !== 'settled' ||
    !sameAdmission(proof.admission, input) ||
    proof.read.reader.executionInvocationId !== input.actionInvocationId
  ) {
    return yield* invalid();
  }
  const { reader } = proof.read;
  yield* assertImageReleased(reader.binding.tenantId);
  yield* finishClaim(tx, { hold: reader, kind: 'adopt' });
  return { admission: proof.admission, owner: bindingHash(reader.binding), stored: locations(reader.binding) };
});

/** An exact reader abort restores the hold unless a locked terminal transition already ended this proposal. */
export const endProposalImageRead = Effect.fn('CoreMedia.endProposalImageRead')(function* endProposalImageRead(
  tx: MediaTx,
  verified: VerifiedProposalImageHold,
) {
  const proof = Ticket.open(issuer, verified);
  if (proof?.kind !== 'verified' || proof.read.phase === 'reading' || proof.read.phase === 'closed') {
    return yield* invalid();
  }
  proof.read.phase = 'closed';
  return yield* finishClaim(tx, { hold: proof.read.reader, kind: 'abort' });
});
