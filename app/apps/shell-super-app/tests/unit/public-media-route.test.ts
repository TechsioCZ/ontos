// @rstest-environment node
import { NodeCrypto } from '@effect/platform-node';
import { HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpApi, HttpApiBuilder } from 'effect/http-api';

import { publicMediaGroupLive } from '../../api/public-media-server.ts';
import { PublicMediaGroup } from '../../shared/public-media-api.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { ObjectStorage } from '../../../../packages/core-runtime/src/media/object-storage.ts';
import { deriveMediaStorageKey } from '../../../../packages/core-runtime/src/media/storage-key.ts';
import { MediaRestoreHold } from '../../../../packages/core-runtime/src/media/restore-hold.ts';
import { makeInMemoryObjectStorage } from '../../../../packages/core-runtime/src/testing/media-object-storage.ts';
import { releasedMediaRestoreHold } from '../../../../packages/core-runtime/src/testing/media-restore-hold.ts';

/*
 * The anonymous image route as a client meets it (D27, #1722, #1730): the real handler and router over a stored object.
 * The one substitute is the grant query's answer; which grant and Tenant qualify is proven on PostgreSQL by
 * `core-media-public-use.test.ts`.
 */

const publicId = '0b8f6f0e-8d52-4b7a-9d55-6f2c8c1a7e11';
const tenantId = '7a0c9b52-1f0e-4c3b-9a3e-2d5b6c7d8e90';
const mediaAssetId = '3f1d2c4b-5a69-4788-97a6-b5c4d3e2f101';
const bytes = new TextEncoder().encode('image');

/** The one query the route makes, answered with these rows whatever its joins and conditions are. */
const grantsAnswering = (rows: readonly object[]) => {
  const query = {
    from: () => query,
    innerJoin: () => query,
    limit: () => Effect.succeed(rows),
    where: () => query,
  };
  return Schema.decodeUnknownSync(Schema.Any)({ executor: { select: () => query } });
};

const answer = Effect.fn('PublicMediaRouteTest.answer')(function* answer(method: 'GET' | 'HEAD') {
  const storage = yield* makeInMemoryObjectStorage();
  const storageKey = deriveMediaStorageKey(Schema.decodeUnknownSync(Schema.Any)({ mediaAssetId, tenantId }));
  yield* storage.service.put({ body: Stream.make(bytes), contentType: 'image/png', key: storageKey });
  const asset = {
    byteSize: BigInt(bytes.byteLength),
    contentDisposalRequestedAt: null,
    contentSha256: 'a'.repeat(64),
    mimeType: 'image/png',
    processingStatus: 'ready',
    sealedAt: new Date(0),
    storageKey,
    storageObjectVersionRef: null,
    storageProvider: storage.service.providerId,
    tenantId,
  };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make('shellAuthenticationApi').add(PublicMediaGroup)).pipe(
          Layer.provide(publicMediaGroupLive),
          HttpRouter.provideRequest(
            Layer.mergeAll(
              Layer.succeed(ObjectStorage, storage.service),
              Layer.succeed(MediaRestoreHold, releasedMediaRestoreHold),
              Layer.succeed(CoreDatabase, grantsAnswering([{ asset }])),
            ),
          ),
          Layer.provide(HttpServer.layerServices),
        ),
        { disableLogger: true },
      ),
    ),
    (handler) => Effect.promise(handler.dispose),
  );
  return yield* Effect.promise(
    async () => await server.handler(new Request(`https://shell.test/core/media/public/${publicId}`, { method })),
  );
});

it.layer(NodeCrypto.layer)('the anonymous public media route', (suite) => {
  suite.effect('answers HEAD with 200 and the headers of the image, without its bytes', () =>
    Effect.gen(function* head() {
      const response = yield* answer('HEAD');
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));
      expect(yield* Effect.promise(async () => await response.text())).toBe('');
    }).pipe(Effect.scoped),
  );
});
