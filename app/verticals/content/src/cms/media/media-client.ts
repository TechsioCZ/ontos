import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { Effect } from 'effect';
import { HttpClient } from 'effect/http';

const core = '/shell-super-app-api/core';
const assetPath = (ref: MediaAssetRef) => `${core}/media/assets/${ref.resourceId}`;
export const downloadImage = Effect.fn('ArticleMedia.download')(function* downloadImage(ref: MediaAssetRef) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const response = yield* client.get(`${assetPath(ref)}/content`);
  return new Blob([yield* response.arrayBuffer]);
});
