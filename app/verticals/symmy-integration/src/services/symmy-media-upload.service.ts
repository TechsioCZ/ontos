/**
 * One image stored in Core Media and published for the Storefront. The Shell alone holds the object store, so this
 * deployment authenticates with its own module credential and hands over the bytes; the Shell reserves, stores,
 * confirms and grants public use as the Tenant's enrolled `core.media.module-ingest` principal (ADR-0031). An image
 * stored before is published again through the same route.
 */
import { MediaAssetRefSchema } from '@app/core-runtime/resources/media-asset';
import { Config, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { SymmyMediaUploadError } from './symmy-media-upload-error.ts';

export interface SymmyMediaUpload {
  readonly bytes: Uint8Array;
  readonly contentSha256: string;
  readonly fileName: string;
  /** Names one attempt to store these bytes, so a repeated one completes the same asset. */
  readonly idempotencyKey: string;
  readonly mimeType: string;
  readonly tenantId: string;
}

const configuration = Config.all({
  apiKey: Config.Redacted('ONTOS_GATEWAY_MODULE_API_KEY'),
  baseUrl: Config.schema(Schema.URLFromString, 'ONTOS_SHELL_GATEWAY_BASE_URL'),
});
const moduleAssetsUrl = (baseUrl: URL) => `${baseUrl.href.replace(/\/$/u, '')}/core/media/module-assets`;
const uploadedSchema = Schema.Struct({ mediaAssetRef: MediaAssetRefSchema });

const failed = (reason: SymmyMediaUploadError['reason'], cause?: unknown) =>
  new SymmyMediaUploadError(cause === undefined ? { reason } : { cause, reason });

export const storeSymmyImage = Effect.fn('SymmyMediaUpload.store')(function* storeImage(
  client: HttpClient.HttpClient,
  upload: SymmyMediaUpload,
) {
  const { apiKey, baseUrl } = yield* configuration.pipe(Effect.mapError((cause) => failed('NOT_CONFIGURED', cause)));
  const request = HttpClientRequest.put(moduleAssetsUrl(baseUrl), {
    headers: {
      'idempotency-key': upload.idempotencyKey,
      'x-api-key': Redacted.value(apiKey),
      'x-media-content-sha256': upload.contentSha256,
      'x-media-file-name': encodeURIComponent(upload.fileName),
      'x-media-tenant-id': upload.tenantId,
    },
  }).pipe(HttpClientRequest.bodyUint8Array(upload.bytes, upload.mimeType));
  const response = yield* client.execute(request).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError((cause) => failed('UNAVAILABLE', cause)),
  );
  if (response.status !== 200) {
    return yield* failed(response.status === 413 || response.status === 422 ? 'REJECTED' : 'UNAVAILABLE');
  }
  const { mediaAssetRef } = yield* HttpClientResponse.schemaBodyJson(uploadedSchema)(response).pipe(
    Effect.mapError((cause) => failed('UNAVAILABLE', cause)),
  );
  return mediaAssetRef.tenantId === upload.tenantId ? mediaAssetRef.resourceId : yield* failed('UNAVAILABLE');
});

export interface SymmyMediaPublication {
  readonly assetId: string;
  readonly tenantId: string;
}

/**
 * Publishes an image this deployment stored before, so a grant revoked by hand is restored. Answers `false` when the
 * asset can no longer be served, which means the image has to be stored again.
 */
export const publishSymmyImage = Effect.fn('SymmyMediaUpload.publish')(function* publishImage(
  client: HttpClient.HttpClient,
  { assetId, tenantId }: SymmyMediaPublication,
) {
  const { apiKey, baseUrl } = yield* configuration.pipe(Effect.mapError((cause) => failed('NOT_CONFIGURED', cause)));
  const request = HttpClientRequest.put(`${moduleAssetsUrl(baseUrl)}/${assetId}/public-use`, {
    headers: { 'x-api-key': Redacted.value(apiKey), 'x-media-tenant-id': tenantId },
  });
  const response = yield* client.execute(request).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError((cause) => failed('UNAVAILABLE', cause)),
  );
  if (response.status === 404) {
    return false;
  }
  return response.status === 200 ? true : yield* failed('UNAVAILABLE');
});

export class SymmyMediaUploads extends Context.Service<
  SymmyMediaUploads,
  {
    readonly publish: (publication: SymmyMediaPublication) => Effect.Effect<boolean, SymmyMediaUploadError>;
    readonly store: (upload: SymmyMediaUpload) => Effect.Effect<string, SymmyMediaUploadError>;
  }
>()('@app/symmy-integration/services/symmy-media-upload.service/SymmyMediaUploads') {}

export const SymmyMediaUploadsLive = Layer.effect(
  SymmyMediaUploads,
  Effect.gen(function* makeMediaUploads() {
    const client = yield* HttpClient.HttpClient;
    return {
      publish: (publication: SymmyMediaPublication) => publishSymmyImage(client, publication),
      store: (upload: SymmyMediaUpload) => storeSymmyImage(client, upload),
    };
  }),
);
