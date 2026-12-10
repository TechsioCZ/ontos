import type { ContentMediaState } from '@app/content-contracts/content-media-current';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import type { CallOutcome, OperationInput, OperationOutput } from '@app/core-runtime/sdk';
import type { coreOperations } from '@app/core-runtime/sdk/core';
import { Array as Arr, Effect, Match, Option, Schema } from 'effect';

/*
 * Content's binding of its media placements to Core Media's current-asset read (#1456, ADR-0031): the one place that
 * turns Core's answer into a placement's state. Core answers through the SDK `call`, which relays the requester to the
 * Shell host that holds the object store; this adapter reaches no Core table, provider or credential.
 *
 * Whatever Core answers:
 * - another Tenant's reference is never sent and is an invalid reference;
 * - each asset is asked once and judged at the place of its own request, in request order; entries are never re-paired
 *   by identity, and an entry about another asset makes that reference invalid, never available;
 * - a requester who may not ask is forbidden every asset, and none is called absent or available;
 * - a missing or surplus entry, and a missing, rejected or unavailable answer, fail the whole call.
 */

/** Core gave no answer that can be held to: nothing is stated about any asset. */
export class CoreMediaCurrentUnavailable extends Schema.TaggedError<CoreMediaCurrentUnavailable>()(
  'CoreMediaCurrentUnavailable',
  { reason: Schema.String },
) {}

type AssetCurrentRequest = OperationInput<typeof coreOperations.assetCurrent>;
type AssetCurrentResponse = OperationOutput<typeof coreOperations.assetCurrent>;
type AssetCurrentEntry = AssetCurrentResponse['entries'][number];

export interface CoreMediaOwnerCall {
  readonly call: (payload: AssetCurrentRequest) => Effect.Effect<CallOutcome<AssetCurrentResponse>>;
}

const isSameAsset = (left: MediaAssetRef, right: MediaAssetRef): boolean =>
  left.moduleId === right.moduleId &&
  left.resourceId === right.resourceId &&
  left.resourceType === right.resourceType &&
  left.tenantId === right.tenantId;

/** What the entry at the place of `requested` says of it. */
const stateOf = (requested: MediaAssetRef, entry: AssetCurrentEntry): ContentMediaState => {
  if (!isSameAsset(requested, entry.resourceRef)) {
    return 'INVALID_REFERENCE';
  }
  return Match.value(entry.kind).pipe(
    Match.when('ABSENT', () => 'ABSENT' as const),
    Match.when('AVAILABLE', () => 'AVAILABLE' as const),
    Match.when('CURRENT_UNVERIFIED', () => 'UNVERIFIED' as const),
    Match.when('UNAVAILABLE', () => 'UNAVAILABLE' as const),
    Match.exhaustive,
  );
};

const unavailable = (reason: string) => Effect.fail(new CoreMediaCurrentUnavailable({ reason }));

/** The state of each asked asset by its id, from one call. */
const askedStates = Effect.fn('CoreMediaOwner.askedStates')(function* askedStates(
  owner: CoreMediaOwnerCall,
  asked: Arr.NonEmptyReadonlyArray<MediaAssetRef>,
) {
  const outcome = yield* owner.call({ mediaAssetRefs: asked });
  const states = yield* Match.value(outcome).pipe(
    Match.tag('Ok', ({ value }) =>
      value.entries.length === asked.length
        ? Effect.succeed(Arr.zipWith(asked, value.entries, stateOf))
        : unavailable('Core Media did not answer exactly the assets asked'),
    ),
    // The requester is refused the capability, which is decided for the whole call.
    Match.tag('Forbidden', () => Effect.succeed(asked.map((): ContentMediaState => 'FORBIDDEN'))),
    Match.tag('NotFound', 'Rejected', 'Unavailable', () => unavailable('Core Media Current is unavailable')),
    Match.exhaustive,
  );
  return new Map(Arr.zip(asked, states).map(([{ resourceId }, state]) => [resourceId, state]));
});

/** One state per given reference, in the given order. */
export const coreMediaStates = Effect.fn('CoreMediaOwner.states')(function* coreMediaStates(
  owner: CoreMediaOwnerCall,
  placed: readonly MediaAssetRef[],
  tenantId: string,
) {
  const asked = Arr.dedupeWith(
    placed.filter((ref) => ref.tenantId === tenantId),
    isSameAsset,
  );
  const answered = Arr.isReadonlyArrayNonEmpty(asked)
    ? yield* askedStates(owner, asked)
    : new Map<string, ContentMediaState>();
  return placed.map((ref): ContentMediaState => {
    const state = ref.tenantId === tenantId ? Option.fromUndefinedOr(answered.get(ref.resourceId)) : Option.none();
    return Option.getOrElse(state, () => 'INVALID_REFERENCE' as const);
  });
});
