import { Context, Data, Effect, Layer, Redacted } from 'effect';

import type { StaleSourceReason } from '../catalog/decision.ts';
import type { CommunicationDecisionRequest } from '../catalog/decision-request.ts';
import type { CommunicationPurposeKey, CommunicationResourceRef, MessageTypeId } from '../catalog/vocabulary.ts';
import type { GenericValue } from '../language/values.ts';
import type { BoundEndpoint, RecipientScope, ReleasedEndpoint } from '../recipient/original-binding.ts';
import { ProtectedReleaseUnavailable } from './protected-release-errors.ts';

/**
 * The protected release of ONE Delivery Attempt (#1617): after every Current gate cleared, Communications asks the source
 * owner to release the original address and the values only that owner may fill, for exactly this attempt and content. The
 * answer lives in memory for the one preparation: it is never stored, logged, queued or put into an error, and it is not a
 * permission that could be presented again. It is asked again for every attempt, redelivery and restart.
 */

/** What one release is for; the owner echoes it, and Communications refuses an answer that echoes anything else. */
export interface ReleaseBinding {
  readonly attemptId: string;
  readonly intentId: string;
  /** The digest of the exact template content the released values will be filled into. */
  readonly templateContentDigest: string;
}

export interface ProtectedReleaseRequest {
  readonly binding: ReleaseBinding;
  /** The endpoint the gates bound, without an address. */
  readonly boundEndpoint: BoundEndpoint;
  readonly legalEntityId?: RecipientScope['legalEntityId'];
  readonly occurrence: CommunicationDecisionRequest['occurrence'];
  /** The owner-rendered slots the approved type declares. */
  readonly ownerSlots: readonly string[];
  /** The names of the generic placeholders whose values the source owner supplies. */
  readonly ownerValueNames: readonly string[];
  readonly purpose: CommunicationPurposeKey;
  readonly recipientRef: CommunicationResourceRef;
  /** The scope the original recipient was bound in, as references: some owners name their occurrence by it too (#1405). */
  readonly recipientScope: RecipientScope;
  readonly sourceModule: CommunicationDecisionRequest['source']['moduleKey'];
  readonly tenantId: string;
  readonly typeId: MessageTypeId;
}

export type ProtectedReleaseCase = Data.TaggedEnum<{
  /** The owner's own lifecycle refuses this release, with its closed reason. */
  Refused: { readonly reason: StaleSourceReason };
  Released: {
    readonly binding: ReleaseBinding;
    readonly endpoint: ReleasedEndpoint;
    readonly ownerSlots: ReadonlyMap<string, Redacted.Redacted>;
    /** Personalized content of the message, so it is as protected as the slots and the address. */
    readonly ownerValues: Readonly<Record<string, Redacted.Redacted<GenericValue>>>;
    readonly recipientRef: CommunicationResourceRef;
  };
}>;
export const ProtectedReleaseAnswer = Data.taggedEnum<ProtectedReleaseCase>();

const copiedRef = ({ moduleId, resourceId, resourceType }: CommunicationResourceRef): CommunicationResourceRef => ({
  moduleId,
  resourceId,
  resourceType,
});

const copiedEndpoint = ({
  address,
  channel,
  contactRef,
  contactRevision,
  snapshotRef,
}: ReleasedEndpoint): ReleasedEndpoint => {
  const endpoint = { address: address.pipe(Redacted.value, Redacted.make), channel, contactRef: copiedRef(contactRef) };
  // an absent optional field stays absent
  const revised = contactRevision === undefined ? endpoint : { ...endpoint, contactRevision };
  return snapshotRef === undefined ? revised : { ...revised, snapshotRef: copiedRef(snapshotRef) };
};

/**
 * An answer as plain values, every declared field of it read once. An adapter's object may throw what it holds when it is
 * read (a getter, a lazy view), so it is read where its defects are contained and nothing later touches it (#1636).
 */
export const releaseSnapshot = (answer: ProtectedReleaseCase): ProtectedReleaseCase =>
  ProtectedReleaseAnswer.$match(answer, {
    Refused: ({ reason }) => ProtectedReleaseAnswer.Refused({ reason }),
    Released: ({
      binding: { attemptId, intentId, templateContentDigest },
      endpoint,
      ownerSlots,
      ownerValues,
      recipientRef,
    }) =>
      ProtectedReleaseAnswer.Released({
        binding: { attemptId, intentId, templateContentDigest },
        endpoint: copiedEndpoint(endpoint),
        ownerSlots: new Map([...ownerSlots].map(([name, value]) => [name, value.pipe(Redacted.value, Redacted.make)])),
        ownerValues: Object.fromEntries(
          Object.entries(ownerValues).map(([name, value]) => [name, Redacted.make({ ...Redacted.value(value) })]),
        ),
        recipientRef: copiedRef(recipientRef),
      }),
  });

export interface ProtectedReleaseService {
  readonly release: (
    request: ProtectedReleaseRequest,
  ) => Effect.Effect<ProtectedReleaseCase, ProtectedReleaseUnavailable>;
}

export class ProtectedRelease extends Context.Service<ProtectedRelease, ProtectedReleaseService>()(
  '@app/communications/domain/handoff/protected-release/ProtectedRelease',
) {}

/**
 * The only production composition today: no source owner publishes a release, so every release is unavailable and nothing is
 * prepared for the transport.
 */
export const unavailableProtectedReleaseLayer = Layer.succeed(ProtectedRelease, {
  release: () => Effect.fail(new ProtectedReleaseUnavailable({ reason: 'OWNER_UNAVAILABLE' })),
});
