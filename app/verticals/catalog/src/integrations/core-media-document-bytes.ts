import type { MediaAssetRef } from '@app/core-runtime/resources/media-asset';
import type { CatalogDocumentRef } from '@app/catalog-customer-product-contracts/catalog-document-disclosure';
import { Config, Context, Effect, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

/**
 * The bytes of one asset that is linked to a Catalog document (#1791, ADR-0031). The Shell holds the object store and
 * decides every request: this deployment only authenticates with its own module credential and names the asset. It
 * keeps no grant and no copy, so each call is a new decision.
 */

export class CatalogDocumentBytesUnavailable extends Schema.TaggedError<CatalogDocumentBytesUnavailable>()(
  'CatalogDocumentBytesUnavailable',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    /** `REFUSED` is any answer other than the bytes; the Shell does not say whether the asset exists. */
    reason: Schema.Literals(['NOT_CONFIGURED', 'REFUSED', 'UNREACHABLE']),
    status: Schema.optionalKey(Schema.Number),
  },
) {}

const configuration = Config.all({
  apiKey: Config.Redacted('ONTOS_GATEWAY_MODULE_API_KEY'),
  baseUrl: Config.schema(Schema.URLFromString, 'ONTOS_SHELL_GATEWAY_BASE_URL'),
});

/** The Catalog document and the asset it holds: Core admits the pair only through that document's own link. */
export interface CatalogDocumentAsset {
  readonly documentRef: CatalogDocumentRef;
  readonly mediaAssetRef: MediaAssetRef;
}

const askShell = Effect.fn('CatalogDocumentBytes.ask')(function* askForBytes(
  asset: CatalogDocumentAsset,
  requestCorrelation: string,
  statOnly: boolean,
) {
  const { apiKey, baseUrl } = yield* configuration.pipe(
    Effect.mapError((cause) => new CatalogDocumentBytesUnavailable({ cause, reason: 'NOT_CONFIGURED' })),
  );
  const request = HttpClientRequest.post(`${baseUrl.href.replace(/\/$/u, '')}/core/media/document-downloads`, {
    headers: { 'x-api-key': Redacted.value(apiKey), 'x-correlation-id': requestCorrelation },
  }).pipe(HttpClientRequest.bodyJsonUnsafe(statOnly ? { ...asset, statOnly } : asset));
  const client = yield* HttpClient.HttpClient;
  // bounds the answer's head only; the bytes themselves are the caller's stream
  const response = yield* client.execute(request).pipe(
    Effect.timeout('10 seconds'),
    Effect.mapError((cause) => new CatalogDocumentBytesUnavailable({ cause, reason: 'UNREACHABLE' })),
  );
  // the stored object's facts alone come back as an empty answer
  if (response.status !== (statOnly ? 204 : 200)) {
    return yield* new CatalogDocumentBytesUnavailable({ reason: 'REFUSED', status: response.status });
  }
  return response;
});

export const fetchCatalogDocumentBytes = (asset: CatalogDocumentAsset, requestCorrelation: string) =>
  askShell(asset, requestCorrelation, false).pipe(Effect.map((response) => response.stream));

/** Not found or not linked, not ready, disposed and proven corrupt: the content is not available to this owner. */
const contentUnavailableStatuses = new Set([404, 409, 410, 422]);

/**
 * Whether Core Media would hand this owner the asset's content now: the whole download decision and the stored
 * object's facts, with no byte read. Every other failure is no answer.
 */
export const checkCatalogDocumentAsset = (asset: CatalogDocumentAsset, requestCorrelation: string) =>
  askShell(asset, requestCorrelation, true).pipe(
    Effect.as(true),
    Effect.catchTag('CatalogDocumentBytesUnavailable', (failure) =>
      failure.reason === 'REFUSED' && contentUnavailableStatuses.has(failure.status ?? 0)
        ? Effect.succeed(false)
        : Effect.fail(failure),
    ),
  );

/** The check the document disclosure asks; a test replaces it, the production default asks the Shell. */
export const CatalogDocumentAssetCheck = Context.Reference<
  (
    asset: CatalogDocumentAsset,
    requestCorrelation: string,
  ) => Effect.Effect<boolean, CatalogDocumentBytesUnavailable, HttpClient.HttpClient>
>('@app/catalog/integrations/core-media-document-bytes/CatalogDocumentAssetCheck', {
  defaultValue: () => checkCatalogDocumentAsset,
});
