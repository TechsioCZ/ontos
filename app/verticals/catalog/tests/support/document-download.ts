import { ConfigProvider, Effect, Stream } from 'effect';
import { FetchHttpClient } from 'effect/http';
import {
  CatalogDocumentAssetCheck,
  fetchCatalogDocumentBytes,
} from '../../src/integrations/core-media-document-bytes.ts';
import type { CatalogDocumentAsset } from '../../src/integrations/core-media-document-bytes.ts';

/** Exercise the real Catalog byte client with the test deployment's own module credential. */
export const catalogDocumentClient = (baseUrl: string, apiKey: string) => {
  const deployment = ConfigProvider.fromUnknown({
    ONTOS_GATEWAY_MODULE_API_KEY: apiKey,
    ONTOS_SHELL_GATEWAY_BASE_URL: baseUrl,
  });
  return {
    bytes: (asset: CatalogDocumentAsset) =>
      fetchCatalogDocumentBytes(asset, 'e2e-catalog-client').pipe(
        Effect.flatMap((stream) => Stream.runCollect(stream)),
        Effect.map((chunks) => Buffer.concat(chunks)),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(ConfigProvider.ConfigProvider, deployment),
      ),
    check: (asset: CatalogDocumentAsset) =>
      Effect.gen(function* askShell() {
        const check = yield* CatalogDocumentAssetCheck;
        return yield* check(asset, 'e2e-catalog-check');
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(ConfigProvider.ConfigProvider, deployment)),
  };
};
