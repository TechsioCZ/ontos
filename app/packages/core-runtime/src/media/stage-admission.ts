import { Context, Effect } from 'effect';
import type { ScopedTransactionExecutor } from '../db/scoped-transaction.ts';
import type { MediaLinkTarget } from './media-image-store.ts';
import { mediaStoreUnavailable } from './media-store-unavailable.ts';
import type { MediaStoreUnavailable } from './media-store-unavailable.ts';

interface ImageStage {
  readonly legalEntityId: string | undefined;
  readonly mediaAssetId: string;
  readonly target: MediaLinkTarget;
  readonly tenantId: string;
}

export type MediaStageWrite = (
  transaction: Pick<ScopedTransactionExecutor, 'insert' | 'scope'>,
  actionInvocationId: string,
) => Effect.Effect<void, MediaStoreUnavailable>;

const refused = () => mediaStoreUnavailable('No authorized image preparation for this owner and scope');

/** Core-private. Only the admitted Action's open preparation can stage objects for its owner. */
export const MediaStageAdmission = Context.Reference<{
  readonly allows: (image: ImageStage) => Effect.Effect<boolean>;
  readonly record: (write: MediaStageWrite) => Effect.Effect<void, MediaStoreUnavailable>;
}>('@app/core-runtime/media/stage-admission/MediaStageAdmission', {
  defaultValue: () => Object.freeze({ allows: () => Effect.succeed(false), record: () => Effect.fail(refused()) }),
});

export const requireMediaStage = Effect.fn('CoreMedia.requireMediaStage')(function* requireMediaStage(
  image: ImageStage,
) {
  const admission = yield* MediaStageAdmission;
  if (!(yield* admission.allows(image))) {
    return yield* refused();
  }
  return yield* Effect.void;
});

/** Commit the private object's identity before storage, never while holding a lock across HTTP. */
export const recordMediaStage = Effect.fn('CoreMedia.recordMediaStage')(function* recordMediaStage(
  image: ImageStage,
  write: MediaStageWrite,
) {
  yield* requireMediaStage(image);
  const admission = yield* MediaStageAdmission;
  return yield* admission.record(write);
});
