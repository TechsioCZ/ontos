/**
 * One image stored in Core Media and published for the Storefront. The Shell alone holds the object store, so this
 * deployment authenticates with its own module credential and hands over the bytes; the Shell reserves, stores,
 * confirms and grants public use as the Tenant's enrolled `core.media.module-ingest` principal (ADR-0031). An image
 * stored before is published again through the same route.
 */
import { MediaAssetRefSchema } from '@app/core-runtime/resources/media-asset';
import { withOwnModuleCredential } from '@app/shared-contracts/gateway-context-server';
import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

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

const moduleAssetsUrl = (baseUrl: URL) => `${baseUrl.href.replace(/\/$/u, '')}/core/media/module-assets`;
const uploadedSchema = Schema.Struct({ mediaAssetRef: MediaAssetRefSchema });

const failed = (reason: SymmyMediaUploadError['reason'], cause?: unknown) =>
  new SymmyMediaUploadError(cause === undefined ? { reason } : { cause, reason });

const moduleRequest = (
  client: HttpClient.HttpClient,
  requestCorrelation: string,
  build: (url: string) => HttpClientRequest.HttpClientRequest,
) =>
  withOwnModuleCredential({ callingAppId: 'symmy-integration', requestCorrelation }, ({ apiKey, baseUrl }) =>
    client
      .execute(
        build(moduleAssetsUrl(baseUrl)).pipe(
          HttpClientRequest.setHeaders({ 'x-api-key': Redacted.value(apiKey), 'x-correlation-id': requestCorrelation }),
        ),
      )
      .pipe(
        Effect.updateContext((context: Context.Context<never>) =>
          Context.add(context, FetchHttpClient.RequestInit, {
            ...Context.getOrUndefined(context, FetchHttpClient.RequestInit),
            redirect: 'manual',
          }),
        ),
        Effect.timeout('10 seconds'),
        Effect.mapError((cause) => failed('UNAVAILABLE', cause)),
      ),
  ).pipe(Effect.catchTag('GatewayDelegationSourceError', (cause) => Effect.fail(failed('NOT_CONFIGURED', cause))));

export const storeSymmyImage = Effect.fn('SymmyMediaUpload.store')(function* storeImage(
  client: HttpClient.HttpClient,
  upload: SymmyMediaUpload,
) {
  const response = yield* moduleRequest(client, upload.idempotencyKey, (url) =>
    HttpClientRequest.put(url, {
      headers: {
        'idempotency-key': upload.idempotencyKey,
        'x-media-content-sha256': upload.contentSha256,
        'x-media-file-name': encodeURIComponent(upload.fileName),
        'x-media-tenant-id': upload.tenantId,
      },
    }).pipe(HttpClientRequest.bodyUint8Array(upload.bytes, upload.mimeType)),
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
  const response = yield* moduleRequest(client, assetId, (url) =>
    HttpClientRequest.put(`${url}/${assetId}/public-use`, { headers: { 'x-media-tenant-id': tenantId } }),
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
