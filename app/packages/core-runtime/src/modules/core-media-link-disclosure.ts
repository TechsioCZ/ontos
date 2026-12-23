import { Effect } from 'effect';

import { ModuleKeySchema, RecordKeySchema } from '../access/ids.ts';
import type { ActionOwnAccessQuestion } from '../actions/context.ts';
import { assetDownloadRead } from '../generated-reads/asset-download.ts';
import { MediaForbidden, mediaUnavailable } from '../media/errors.ts';
import { CORE_MEDIA_MODULE_ID } from '../media/identity.ts';
import type { MediaAssetId } from '../media/identity.ts';

/*
 * Linking an asset to a document discloses its bytes to the document owner, so the person who links must also be
 * allowed to download that asset. An Action declares one capability; this asks the same Core gate for the second one,
 * the download Read's own declaration, for the principal and scope the Action runs as. The question is asked from inside
 * the Action's own transaction, so it takes no second database connection and is answered from what that transaction
 * commits with. Core Media makes one other gate call, the disposal admission; the document link Action is this one's only
 * caller.
 */

export const linkDownloadQuestion = (mediaAssetId: string) => ({
  carrier: assetDownloadRead.descriptor,
  legalEntityScope: assetDownloadRead.descriptor.legalEntityScope,
  target: {
    moduleKey: ModuleKeySchema.make(CORE_MEDIA_MODULE_ID),
    recordKey: RecordKeySchema.make(mediaAssetId),
  },
});

export const requireLinkDownload = Effect.fn('CoreMediaLinkDisclosure.requireDownload')(function* requireDownload(
  decideOwnAccess: ActionOwnAccessQuestion | undefined,
  mediaAssetId: MediaAssetId,
) {
  if (decideOwnAccess === undefined) {
    return yield* mediaUnavailable('The download permission could not be decided');
  }
  const { outcome } = yield* decideOwnAccess(linkDownloadQuestion(mediaAssetId));
  if (outcome === 'UNAVAILABLE') {
    return yield* mediaUnavailable('The download permission could not be decided');
  }
  // A required approval for linking never stands in for the download capability itself.
  if (outcome !== 'ALLOWED') {
    return yield* new MediaForbidden({
      code: 'media_forbidden',
      reason: 'Linking requires the permission to download this asset',
    });
  }
  return yield* Effect.void;
});
