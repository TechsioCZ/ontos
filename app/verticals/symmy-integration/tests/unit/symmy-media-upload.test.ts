import { ConfigProvider, Effect } from 'effect';
import { FetchHttpClient, HttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { holdTestModuleCredentials } from '../../../../packages/core-runtime/tests/support/module-credentials.ts';
import { publishSymmyImage, storeSymmyImage } from '../../src/services/symmy-media-upload.service.ts';

const baseUrl = 'https://shell.example.test/shell-super-app-api';
const tenantId = '10000000-0000-4000-8000-000000000001';
const assetId = '20000000-0000-4000-8000-000000000001';
const upload = {
  bytes: Uint8Array.of(1, 2, 3),
  contentSha256: 'a'.repeat(64),
  fileName: 'obrázek.png',
  idempotencyKey: 'b'.repeat(64),
  mimeType: 'image/png',
  tenantId,
};

it.layer(FetchHttpClient.layer)((suite) => {
  suite.effect('uploads and republishes with the current Symmy credential, never following redirects', () => {
    const requests: Request[] = [];
    const peer: typeof globalThis.fetch = async (url, init) => {
      requests.push(new Request(url, init));
      return Response.json({
        mediaAssetRef: { moduleId: 'core.media', resourceId: assetId, resourceType: 'core.media.asset', tenantId },
      });
    };
    return Effect.gen(function* uploadAndPublish() {
      const client = yield* HttpClient.HttpClient;
      yield* holdTestModuleCredentials({ 'symmy-integration': 'initial-key' });
      expect(yield* storeSymmyImage(client, upload)).toBe(assetId);
      yield* holdTestModuleCredentials({ 'symmy-integration': 'rotated-key' });
      expect(yield* publishSymmyImage(client, { assetId, tenantId })).toBe(true);
      const path = `${baseUrl}/core/media/module-assets`;
      expect(
        requests.map(({ headers, method, redirect, url }) => [method, url, headers.get('x-api-key'), redirect]),
      ).toEqual([
        ['PUT', path, 'initial-key', 'manual'],
        ['PUT', `${path}/${assetId}/public-use`, 'rotated-key', 'manual'],
      ]);
      expect(requests[0]?.headers.get('x-media-file-name')).toBe(encodeURIComponent(upload.fileName));
      expect(requests[0]?.headers.get('idempotency-key')).toBe(upload.idempotencyKey);
      expect(requests.map(({ headers }) => headers.get('x-media-tenant-id'))).toEqual([tenantId, tenantId]);
    }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, peer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ ONTOS_SHELL_GATEWAY_BASE_URL: baseUrl }),
      ),
    );
  });
});
