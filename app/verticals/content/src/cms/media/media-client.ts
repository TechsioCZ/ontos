import { Hex } from 'effect/encoding';
import {
  ConfirmAssetResultSchema,
  UploadAssetPayloadSchema,
  UploadAssetResultSchema,
} from '@app/core-runtime/media/upload-contract';
import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import { sha256 } from '@noble/hashes/sha2.js';
import { Effect, Random, Schema } from 'effect';
import { HttpBody, HttpClient, HttpClientResponse } from 'effect/http';

const core = '/shell-super-app-api/core';
const assetPath = (ref: MediaAssetRef) => `${core}/media/assets/${ref.resourceId}`;
export const ImageType = Schema.Literals(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const UploadStageSchema = Schema.Literals(['reading', 'reserving', 'uploading', 'ready']);
export type UploadStage = typeof UploadStageSchema.Type;

/** PUT streams and confirms in the shell. A reservation alone is never insertable. */
export const uploadImage = Effect.fn('ArticleMedia.upload')(function* uploadImage(
  file: File,
  progress: (stage: UploadStage) => void,
) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  yield* Effect.sync(() => progress('reading'));
  const mimeType = yield* Schema.decodeUnknownEffect(ImageType)(file.type);
  const bytes = new Uint8Array(
    yield* Effect.tryPromise(file.arrayBuffer.bind(file)).pipe(Effect.timeout('30 seconds')),
  );
  const digest = Hex.encode(sha256(bytes));
  const payload = yield* Schema.decodeUnknownEffect(UploadAssetPayloadSchema)({
    declaredByteSize: bytes.byteLength,
    declaredContentSha256: digest,
    displayFilename: file.name,
    ingestionSource: 'user',
    mimeType,
    originalFilename: file.name,
  });
  const body = yield* HttpBody.json(yield* Schema.encodeEffect(UploadAssetPayloadSchema)(payload));
  yield* Effect.sync(() => progress('reserving'));
  const key = `article-image:${yield* Random.nextInt}:${yield* Random.nextInt}`;
  const { mediaAssetRef } = yield* client
    .post(`${core}/actions/upload-asset`, {
      body,
      headers: { 'idempotency-key': key },
    })
    .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(UploadAssetResultSchema)));
  yield* Effect.sync(() => progress('uploading'));
  const confirmed = yield* client
    .put(`${assetPath(mediaAssetRef)}/bytes`, {
      body: HttpBody.uint8Array(bytes, 'application/octet-stream'),
    })
    .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(ConfirmAssetResultSchema)));
  if (
    confirmed.mediaAssetRef.resourceId !== mediaAssetRef.resourceId ||
    confirmed.mediaAssetRef.tenantId !== mediaAssetRef.tenantId ||
    confirmed.contentSha256 !== digest ||
    confirmed.byteSize !== bytes.byteLength
  ) {
    return yield* Effect.fail('confirmation-mismatch');
  }
  yield* Effect.sync(() => progress('ready'));
  return mediaAssetRef;
});

export const downloadImage = Effect.fn('ArticleMedia.download')(function* downloadImage(ref: MediaAssetRef) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const response = yield* client.get(`${assetPath(ref)}/content`);
  return new Blob([yield* response.arrayBuffer]);
});
