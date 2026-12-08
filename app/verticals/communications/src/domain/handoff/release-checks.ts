import { Redacted } from 'effect';

import { resourceRefKey } from '../catalog/vocabulary.ts';
import type { CommunicationResourceRef } from '../catalog/vocabulary.ts';
import { answersOriginalContact } from '../recipient/assess-recipients.ts';
import { endpointMaskIsSafe } from '../recipient/original-binding.ts';
import type { BoundEndpoint, EndpointIdentity, OriginalContactBinding } from '../recipient/original-binding.ts';
import type { RecoveryStopReason } from '../recovery/vocabulary.ts';
import type { ProtectedReleaseCase, ProtectedReleaseRequest } from './protected-release.ts';
import type { ProtectedReleaseUnavailable } from './protected-release-errors.ts';

/**
 * What Communications checks of a release before one byte of it is used (#1617). Pure. The released values are read only to
 * compare and no reason ever carries one.
 */

/** The release owner could not release now, or answered for something else than asked: uncertainty, asked again later. */
export const RELEASE_UNAVAILABLE: RecoveryStopReason = {
  category: 'SOURCE_AUTHORITY_UNAVAILABLE',
  cause: 'PROTECTED_RELEASE_UNAVAILABLE',
  proven: false,
};

/**
 * The release owner answered that it cannot yet see the source operation as committed (T3-34). Like an outage it is retryable
 * and proves nothing against the message, but it is a different fact for whoever has to act, so the history keeps it apart.
 */
export const RELEASE_SOURCE_UNCONFIRMED: RecoveryStopReason = {
  category: 'SOURCE_AUTHORITY_UNAVAILABLE',
  cause: 'PROTECTED_RELEASE_SOURCE_UNCONFIRMED',
  proven: false,
};

/** The stop a release the owner could not give is recorded under: its own reason, never collapsed into an outage. */
export const releaseUnavailableStopOf = ({ reason }: ProtectedReleaseUnavailable): RecoveryStopReason =>
  reason === 'SOURCE_UNCONFIRMED' ? RELEASE_SOURCE_UNCONFIRMED : RELEASE_UNAVAILABLE;

/**
 * A value or slot the message needs was not released. Nothing is proven against the message, but the owner did answer: this is
 * not an outage, so Core is not asked to deliver the same message again. It is evaluated again when the step runs again.
 */
export const RELEASE_INCOMPLETE: RecoveryStopReason = {
  category: 'CONTENT_INCOMPLETE',
  cause: 'PROTECTED_RELEASE_INCOMPLETE',
  proven: false,
};

/** A release that names another endpoint, recipient or slot than the bound ones is a proven fact against using it. */
const channelStop = (cause: string): RecoveryStopReason => ({ category: 'CHANNEL_UNUSABLE', cause, proven: true });

/** One bare address: no blank, whitespace or control character that could name a second recipient or header. */
const oneAddress = /^[^\s\p{Cc}@]+@[^\s\p{Cc}@]+$/u;

const sameRef = (left: CommunicationResourceRef | undefined, right: CommunicationResourceRef | undefined) =>
  left === undefined || right === undefined ? left === right : resourceRefKey(left) === resourceRefKey(right);

const sameEndpoint = (released: EndpointIdentity, bound: EndpointIdentity) =>
  released.channel === bound.channel &&
  released.contactRevision === bound.contactRevision &&
  sameRef(released.contactRef, bound.contactRef) &&
  sameRef(released.snapshotRef, bound.snapshotRef);

/** Whether everything released was asked for. */
const onlyAsked = (released: Iterable<string>, asked: readonly string[]) => {
  const known = new Set(asked);
  return [...released].every((name) => known.has(name));
};

interface ReleaseExpectation {
  /** What Communications asked the owner to release. */
  readonly asked: ProtectedReleaseRequest;
  /** The endpoint of the latest Current reading, which may be newer than the one the owner was asked with. */
  readonly boundEndpoint: BoundEndpoint;
  /** The contact the source evidenced; a release for a message without one answers no original contact at all. */
  readonly originalContact: OriginalContactBinding | undefined;
  /** The mask the decision stored with the intent; none for an intent that stored no endpoint. */
  readonly storedMask: string | undefined;
}

type Released = Extract<ProtectedReleaseCase, { readonly _tag: 'Released' }>;

/** The one reason a release may not be used, or none. */
export const releaseStopOf = (
  release: Released,
  { asked, boundEndpoint, originalContact, storedMask }: ReleaseExpectation,
): RecoveryStopReason | undefined => {
  const { binding, endpoint, ownerSlots, ownerValues, recipientRef } = release;
  if (
    binding.attemptId !== asked.binding.attemptId ||
    binding.intentId !== asked.binding.intentId ||
    binding.templateContentDigest !== asked.binding.templateContentDigest
  ) {
    return RELEASE_UNAVAILABLE;
  }
  if (!sameRef(recipientRef, asked.recipientRef)) {
    return channelStop('RECIPIENT_IDENTITY_CHANGED');
  }
  if (
    originalContact === undefined ||
    !answersOriginalContact(endpoint, originalContact) ||
    !sameEndpoint(endpoint, boundEndpoint)
  ) {
    return channelStop('ENDPOINT_IDENTITY_CHANGED');
  }
  if (!oneAddress.test(Redacted.value(endpoint.address).trim())) {
    return channelStop('ORIGINAL_ENDPOINT_UNUSABLE');
  }
  // the stored mask is the one the history shows; only now is there an address to hold it against
  const masks = storedMask === undefined ? [boundEndpoint.mask] : [boundEndpoint.mask, storedMask];
  if (!masks.every((mask) => endpointMaskIsSafe(mask, endpoint.address))) {
    return channelStop('ENDPOINT_MASK_UNSAFE');
  }
  return onlyAsked(ownerSlots.keys(), asked.ownerSlots) && onlyAsked(Object.keys(ownerValues), asked.ownerValueNames)
    ? undefined
    : channelStop('RELEASE_SLOT_UNDECLARED');
};
