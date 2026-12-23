import { Effect } from 'effect';

import { ModuleKeySchema, RecordKeySchema } from '../access/ids.ts';
import type { ActionOwnAccessQuestion } from '../actions/context.ts';
import { MediaForbidden, mediaUnavailable } from '../media/errors.ts';
import { CORE_MEDIA_MODULE_ID } from '../media/identity.ts';
import type { MediaAssetId } from '../media/identity.ts';
import { recordAssetDisposalOutcomeAction } from './actions/record-asset-disposal-outcome.action.ts';

/*
 * A disposal clears names, revokes public grants and withholds content for good before anything is erased, and the
 * erasure is recorded by a second Action with its own capability. An Action declares one capability; this asks the same
 * Core gate for the second one, the outcome Action's own declaration, for the principal and scope the request Action
 * runs as and from inside its own transaction, before anything is written. The request Action is its only caller.
 */

export const disposalRecordingQuestion = (mediaAssetId: string) => ({
  carrier: recordAssetDisposalOutcomeAction.descriptor,
  legalEntityScope: recordAssetDisposalOutcomeAction.descriptor.legalEntityScope,
  target: {
    moduleKey: ModuleKeySchema.make(CORE_MEDIA_MODULE_ID),
    recordKey: RecordKeySchema.make(mediaAssetId),
  },
});

export const requireDisposalRecording = Effect.fn('CoreMediaDisposalAdmission.requireRecording')(
  function* requireRecording(decideOwnAccess: ActionOwnAccessQuestion | undefined, mediaAssetId: MediaAssetId) {
    if (decideOwnAccess === undefined) {
      return yield* mediaUnavailable('The permission to record the disposal could not be decided');
    }
    const { outcome } = yield* decideOwnAccess(disposalRecordingQuestion(mediaAssetId));
    if (outcome === 'UNAVAILABLE') {
      return yield* mediaUnavailable('The permission to record the disposal could not be decided');
    }
    if (outcome !== 'ALLOWED') {
      return yield* new MediaForbidden({
        code: 'media_forbidden',
        reason: 'Disposing of content requires the permission to record its outcome',
      });
    }
    return yield* Effect.void;
  },
);
