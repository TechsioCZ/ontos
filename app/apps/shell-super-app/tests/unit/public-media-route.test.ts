// @rstest-environment node
import { NodeCrypto } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { HttpRouter, HttpServer } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Schema, Stream } from 'effect';
import { Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';
import { HttpApi, HttpApiBuilder } from 'effect/http-api';

import { publicMediaGroupLive } from '../../api/public-media-server.ts';
import { PublicMediaGroup } from '../../shared/public-media-api.ts';
import { CoreDatabase } from '../../../../packages/core-runtime/src/db/client.ts';
import { ObjectStorage } from '../../../../packages/core-runtime/src/media/object-storage.ts';
import type { ObjectStorageService } from '../../../../packages/core-runtime/src/media/object-storage.ts';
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
const bytes = new TextEncoder().encode('the confirmed image');
const chunksOf = (image: Uint8Array) => [image.slice(0, 6), image.slice(6, 12), image.slice(12)];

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

/** The route's answer for the image confirmed as `bytes`, whose stored object the provider delivers as `chunks`. */
const answer = Effect.fn('PublicMediaRouteTest.answer')(function* answer(
  method: 'GET' | 'HEAD',
  chunks: readonly Uint8Array[] = [bytes],
) {
  const storage = yield* makeInMemoryObjectStorage();
  const storageKey = deriveMediaStorageKey(yield* Schema.decodeUnknownEffect(Schema.Any)({ mediaAssetId, tenantId }));
  yield* storage.service.put({ body: Stream.fromIterable(chunks), contentType: 'image/png', key: storageKey });
  // The double hands an object over whole; a provider sends it in parts.
  const provider: ObjectStorageService = {
    ...storage.service,
    get: (key) =>
      storage.service.get(key).pipe(Effect.map(({ stat }) => ({ body: Stream.fromIterable(chunks), stat }))),
  };
  const asset = {
    byteSize: BigInt(bytes.byteLength),
    contentDisposalRequestedAt: null,
    contentSha256: Hex.encode(sha256(bytes)),
    mimeType: 'image/png',
    processingStatus: 'ready',
    sealedAt: new Date(0),
    storageKey,
    storageObjectVersionRef: null,
    storageProvider: provider.providerId,
    tenantId,
  };
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        HttpApiBuilder.layer(HttpApi.make('shellAuthenticationApi').add(PublicMediaGroup)).pipe(
          Layer.provide(publicMediaGroupLive),
          HttpRouter.provideRequest(
            Layer.mergeAll(
              Layer.succeed(ObjectStorage, provider),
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
  const response = yield* Effect.promise(
    async () => await server.handler(new Request(`https://shell.test/core/media/public/${publicId}`, { method })),
  );
  if (method === 'HEAD') {
    expect((yield* storage.calls).map(({ operation }) => operation)).toEqual(['put', 'stat']);
  }
  return response;
});

/** What a client received chunk by chunk, and whether the body ended cleanly. */
const receive = (response: Response) =>
  Effect.promise(async () => {
    const received: Uint8Array[] = [];
    try {
      for await (const chunk of response.body ?? []) {
        received.push(chunk);
      }
      return { bytes: Buffer.concat(received), endedCleanly: true };
    } catch {
      return { bytes: Buffer.concat(received), endedCleanly: false };
    }
  });

it.layer(NodeCrypto.layer)('the anonymous public media route', (suite) => {
  suite.effect('answers HEAD with 200 and the headers of the image, without its bytes', () =>
    Effect.gen(function* head() {
      const response = yield* answer('HEAD', [new Uint8Array(bytes.byteLength)]);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));
      expect(yield* Effect.promise(async () => await response.text())).toBe('');
    }).pipe(Effect.scoped),
  );

  suite.effect('delivers an image of several chunks whole and ends cleanly', () =>
    Effect.gen(function* whole() {
      const response = yield* answer('GET', chunksOf(bytes));
      expect(response.status).toBe(200);
      const received = yield* receive(response);
      expect(received.endedCleanly).toBe(true);
      expect(received.bytes.equals(Buffer.from(bytes))).toBe(true);
    }).pipe(Effect.scoped),
  );

  /*
   * What the route does today, not an approved zero-byte guarantee: the verdict comes at the end of the read, so earlier
   * chunks of a damaged image have already left and a browser may have drawn them. Whether published images need every
   * byte verified first is an open decision of the product owner and Core Media (#2361).
   */
  suite.effect('never ends the body of a damaged image cleanly, although its first chunks have already left', () =>
    Effect.gen(function* damaged() {
      for (const damagedAt of [0, bytes.byteLength - 1]) {
        const stored = bytes.map((byte, index) => (index === damagedAt ? (byte + 1) % 256 : byte));
        const response = yield* answer('GET', chunksOf(stored));
        // The announced length is the confirmed one, so a shorter body is recognizable as incomplete.
        expect(response.status).toBe(200);
        expect(response.headers.get('content-length')).toBe(String(bytes.byteLength));
        const received = yield* receive(response);
        expect(received.endedCleanly).toBe(false);
        // Everything but the withheld last chunk was delivered before the verdict.
        expect(received.bytes.equals(Buffer.from(stored.slice(0, 12)))).toBe(true);
      }
    }).pipe(Effect.scoped),
  );
});
