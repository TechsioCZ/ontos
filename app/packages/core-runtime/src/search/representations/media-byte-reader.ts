import { Effect, Stream } from 'effect';

import type { MediaDownloadSource, AssetDownloadAuthorization } from '../../media/download-contract.ts';
import { deriveMediaStorageKey } from '../../media/storage-key.ts';
import { openVerifiedMediaStream } from '../../media/verified-read.ts';
import type { MediaVerifiableAsset, MediaVerifiedReadInterrupted } from '../../media/verified-read.ts';
import type { OperationalScope } from '../../operations/context.ts';
import type { MediaAssetRef } from '../../resources/media-asset.ts';
import { representationResourceKey, representationScopeKey, sameRepresentationSource } from './contracts.ts';
import { snapshotSourceData } from './source.ts';
import type { RepresentationUseObservation } from './source.ts';
import { RepresentationByteReadFailure } from './text-extraction.ts';
import type { GovernedRepresentationByteReader } from './text-extraction.ts';

const denied = () => new RepresentationByteReadFailure({ reason: 'denied' });
const unavailable = () => new RepresentationByteReadFailure({ reason: 'unavailable' });
const mapInterruption = ({ read }: MediaVerifiedReadInterrupted) =>
  read.outcome === 'integrity_failed'
    ? new RepresentationByteReadFailure({ reason: 'integrity_failed' })
    : unavailable();

type MediaReadRequirements = Effect.Services<ReturnType<typeof openVerifiedMediaStream>>;

/** Bind a trusted operational scope and an exact owner approval, not a bucket or asset listing. */
export const makeMediaRepresentationByteReader = <Requirements>(binding: {
  readonly approval: Extract<RepresentationUseObservation, { kind: 'eligible' }>;
  /** Run Core Media's governed asset-download Read, including its access decision and evidence. */
  readonly runDownloadRead: (
    input: { readonly mediaAssetRef: MediaAssetRef },
    source: Effect.Success<typeof MediaDownloadSource>,
  ) => Effect.Effect<AssetDownloadAuthorization, RepresentationByteReadFailure, Requirements>;
  readonly scope: OperationalScope;
}): GovernedRepresentationByteReader<MediaReadRequirements | Requirements> => {
  const { approval, runDownloadRead, scope } = binding;
  const { legalEntityId, tenantId } = scope;
  const approvedScope = representationScopeKey(approval.scope);
  const approvedSource = snapshotSourceData(approval.source);
  return {
    read: Effect.fn('Representations.readMediaBytes')(function* readMediaBytes(input) {
      if (
        input.scope.tenantId !== tenantId ||
        input.scope.legalEntityId !== legalEntityId ||
        representationScopeKey(input.scope) !== approvedScope ||
        !sameRepresentationSource(input.source, approvedSource)
      ) {
        return yield* denied();
      }
      const { media } = approvedSource;
      if (media.byteSize > input.maxBytes) {
        return { kind: 'unavailable' } as const;
      }
      let asset: MediaVerifiableAsset | undefined;
      const authorized = yield* runDownloadRead(
        { mediaAssetRef: media.resourceRef },
        {
          offer: (offered) =>
            Effect.sync(() => {
              asset = offered;
            }),
        },
      );
      if (
        asset === undefined ||
        representationResourceKey(authorized.mediaAssetRef) !== representationResourceKey(media.resourceRef) ||
        authorized.byteSize !== media.byteSize ||
        authorized.contentSha256 !== media.contentSha256 ||
        asset.byteSize !== BigInt(media.byteSize) ||
        asset.contentSha256 !== media.contentSha256 ||
        asset.storageKey !== deriveMediaStorageKey({ mediaAssetId: media.resourceRef.resourceId, tenantId })
      ) {
        return yield* unavailable();
      }
      const opened = yield* openVerifiedMediaStream(asset).pipe(Effect.mapError(mapInterruption));
      return {
        kind: 'offered',
        offer: {
          body: opened.body.pipe(Stream.mapError(mapInterruption)),
          mediaAssetRef: media.resourceRef,
          revision: media.revision,
        },
      } as const;
    }),
  };
};
