import { sha256 } from '@noble/hashes/sha2.js';
import { DateTime, Effect, Option, Schema, Stream } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import { executeMediaDisposal } from '../../src/media/disposal-executor.ts';
import { mediaAssetRefFor, TenantMediaAssetKeySchema } from '../../src/media/identity.ts';
import { prepareLinkedMediaImage } from '../../src/media/media-image-store.ts';
import { MediaStageAdmission } from '../../src/media/stage-admission.ts';
import { MEDIA_IMAGE_LIMITS } from '../../src/media/media-image-contract.ts';
import {
  ImageObjectStorage,
  ObjectStorage,
  ObjectStorageNetworkError,
  ObjectStorageObjectExists,
} from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import {
  imageObjectStorage,
  readMediaRenditionObject,
  storeMediaRenditionObject,
} from '../../src/media/rendition-object.ts';
import { makeMediaRestoreHold, MediaRestoreHold, parseRestoreHold } from '../../src/media/restore-hold.ts';
import {
  deriveMediaDisposalMarkerKey,
  deriveMediaRenditionKey,
  deriveMediaStorageKey,
} from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';

const identity = {
  mediaAssetId: '00000000-0000-4000-8000-0000000000a1',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0);
const full = {
  ...identity,
  bytes,
  contentSha256: Hex.encode(sha256(bytes)),
  mimeType: 'image/jpeg',
  rendition: 'full',
} as const;
const sealedAt = DateTime.toDateUtc(DateTime.makeUnsafe(0));
const read = {
  ...full,
  byteSize: bytes.length,
  sealedAt,
  storageKey: deriveMediaStorageKey(identity),
  storageProvider: 'r2-image:0123456789abcdef',
};
const outage = new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'injected' });
const exists = new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'injected' });

it.effect('keeps object ownership per tenant, asset and rendition; reuses only a verified identical object', () =>
  Effect.gen(function* immutable() {
    const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider, versionRefs: true });
    const service: ObjectStorageService = { ...storage.service, conditionalCreate: true };
    const location = yield* storeMediaRenditionObject(service, full);
    expect(location).toEqual({ created: true, storageKey: read.storageKey, storageProvider: read.storageProvider });
    const thumbnail = yield* storeMediaRenditionObject(service, { ...full, rendition: 'thumbnail' });
    expect(
      new Set([
        location.storageKey,
        thumbnail.storageKey,
        deriveMediaRenditionKey({ ...full, tenantId: '00000000-0000-4000-8000-000000000002' }),
        deriveMediaRenditionKey({ ...full, mediaAssetId: '00000000-0000-4000-8000-0000000000a2' }),
      ]).size,
    ).toBe(4);
    const retry: ObjectStorageService = { ...service, put: () => Effect.fail(exists) };
    expect(yield* storeMediaRenditionObject(retry, full)).toEqual({ ...location, created: false });
    const different = Uint8Array.of(0xff, 0xd8, 0xff, 0xfe);
    const changed = { ...full, bytes: different, contentSha256: Hex.encode(sha256(different)) };
    expect((yield* Effect.flip(storeMediaRenditionObject(retry, changed))).code).toBe('media_store_unavailable');
    expect(Option.getOrThrow(yield* storage.peek(location.storageKey))).toEqual(bytes);
    expect(yield* readMediaRenditionObject(service, read)).toEqual(bytes);
    expect(yield* readMediaRenditionObject(service, { ...read, ...thumbnail, rendition: 'thumbnail' })).toEqual(bytes);
  }),
);

it.effect('refuses missing host policy, missing provider and held tenants before reaching storage', () =>
  Effect.gen(function* withheld() {
    const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider });
    const released = makeMediaRestoreHold();
    const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
    const request = imageObjectStorage(identity.tenantId);
    expect((yield* Effect.flip(request.pipe(Effect.provideService(ObjectStorage, storage.service)))).code).toBe(
      'media_store_unavailable',
    );
    expect((yield* Effect.flip(request.pipe(Effect.provideService(MediaRestoreHold, released)))).code).toBe(
      'media_store_unavailable',
    );
    expect(
      (yield* Effect.flip(
        request.pipe(
          Effect.provideService(ObjectStorage, storage.service),
          Effect.provideService(MediaRestoreHold, held),
        ),
      )).code,
    ).toBe('media_store_unavailable');
    expect(yield* storage.calls).toEqual([]);
  }),
);

it.effect('refuses wrong keys, provider, size, signature, digest or overwrite-capable writes without I/O', () =>
  Effect.gen(function* metadata() {
    const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider });
    const service: ObjectStorageService = { ...storage.service, conditionalCreate: true };
    for (const invalid of [
      { ...read, storageProvider: 'other' },
      { ...read, storageKey: 'wrong' },
      { ...read, byteSize: 0 },
      { ...read, byteSize: MEDIA_IMAGE_LIMITS.fullMaxBytes + 1 },
    ]) {
      expect((yield* Effect.flip(readMediaRenditionObject(service, invalid))).code).toBe('media_store_unavailable');
    }
    expect((yield* Effect.flip(storeMediaRenditionObject(storage.service, full))).code).toBe('media_store_unavailable');
    for (const invalid of [
      { ...full, mimeType: 'image/png' },
      { ...full, contentSha256: 'a'.repeat(64) },
      { ...full, bytes: new Uint8Array(MEDIA_IMAGE_LIMITS.thumbnailMaxBytes + 1), rendition: 'thumbnail' as const },
    ]) {
      expect((yield* Effect.flip(storeMediaRenditionObject(service, invalid))).code).toBe('media_store_unavailable');
    }
    expect(yield* storage.calls).toEqual([]);
  }),
);

it.effect('never returns unverified bytes after missing, corrupt, changed, or failed provider reads', () =>
  Effect.gen(function* verify() {
    const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider, versionRefs: true });
    const service: ObjectStorageService = { ...storage.service, conditionalCreate: true };
    expect((yield* Effect.flip(readMediaRenditionObject(service, read))).code).toBe('media_store_unavailable');
    expect(
      (yield* Effect.flip(storeMediaRenditionObject({ ...service, get: () => Effect.fail(outage) }, full))).code,
    ).toBe('media_store_unavailable');
    expect(
      (yield* Effect.flip(readMediaRenditionObject(service, { ...read, contentSha256: '0'.repeat(64) }))).code,
    ).toBe('media_store_unavailable');
    const replaced: ObjectStorageService = {
      ...service,
      stat: (key) =>
        key === read.storageKey ? Effect.succeed({ byteSize: bytes.length, versionRef: 'v2' }) : service.stat(key),
    };
    expect((yield* Effect.flip(readMediaRenditionObject(replaced, read))).code).toBe('media_store_unavailable');
  }),
);

it.effect('a disposal marker or uncertain marker lookup blocks both reads and writes', () =>
  Effect.gen(function* disposed() {
    const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider });
    const service: ObjectStorageService = { ...storage.service, conditionalCreate: true };
    const down: ObjectStorageService = { ...service, stat: () => Effect.fail(outage) };
    yield* service.put({
      body: Stream.make(bytes),
      contentType: 'text/plain',
      key: deriveMediaDisposalMarkerKey(identity),
    });
    for (const provider of [service, down]) {
      expect((yield* Effect.flip(storeMediaRenditionObject(provider, full))).code).toBe('media_store_unavailable');
      expect((yield* Effect.flip(readMediaRenditionObject(provider, read))).code).toBe('media_store_unavailable');
    }
    expect((yield* storage.calls).some((call) => call.key === read.storageKey)).toBe(false);
  }),
);

const part = { contentBase64: Base64.encode(bytes) };
const admitted = {
  ...identity,
  legalEntityId: '00000000-0000-4000-8000-0000000000c1',
  target: {
    linkKind: 'image',
    moduleKey: 'commerce.catalog',
    resourceId: identity.mediaAssetId,
    resourceType: 'product',
  },
  upload: { filename: 'synthetic.jpg', full: part, thumbnail: part },
};
const preparation = (service: ObjectStorageService) =>
  prepareLinkedMediaImage(admitted).pipe(
    Effect.provideService(ObjectStorage, service),
    Effect.provideService(MediaRestoreHold, makeMediaRestoreHold()),
  );
const authorized = Effect.provideService(MediaStageAdmission, {
  allows: () => Effect.succeed(true),
  record: () => Effect.void,
});

it.effect(
  'requires owner admission and an isolated image provider even if the document provider supports conditional PUT',
  () =>
    Effect.gen(function* isolated() {
      const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider });
      const images = { ...storage.service, conditionalCreate: true as const };
      const documents = { ...images, providerId: 's3:0123456789abcdef' };
      expect((yield* Effect.flip(preparation(images))).code).toBe('media_store_unavailable');
      expect((yield* Effect.flip(preparation(documents).pipe(authorized))).code).toBe('media_store_unavailable');
      expect((yield* Effect.flip(storeMediaRenditionObject(documents, full))).code).toBe('media_store_unavailable');
      expect(
        (yield* Effect.flip(readMediaRenditionObject(documents, { ...read, storageProvider: documents.providerId })))
          .code,
      ).toBe('media_store_unavailable');
      expect(yield* storage.calls).toEqual([]);
      expect(Object.keys(yield* preparation(images).pipe(authorized))).toEqual([]);
    }),
);

it.effect('settles a late full or thumbnail PUT after the disposal has already proved both keys empty', () =>
  Effect.gen(function* lateWrite() {
    const mediaAssetRef = mediaAssetRefFor(yield* Schema.decodeUnknownEffect(TenantMediaAssetKeySchema)(identity));
    const thumbnailKey = deriveMediaRenditionKey({ ...identity, rendition: 'thumbnail' });
    const documents = yield* makeInMemoryObjectStorage();
    for (const lateKey of [read.storageKey, thumbnailKey]) {
      const storage = yield* makeInMemoryObjectStorage({ providerId: read.storageProvider });
      const disposal = executeMediaDisposal({ mediaAssetRef, storageProvider: read.storageProvider }).pipe(
        Effect.provideService(ObjectStorage, documents.service),
        Effect.provideService(ImageObjectStorage, storage.service),
        Effect.tap((finding) =>
          Effect.sync(() => {
            expect(finding.status).toBe('indeterminate');
          }),
        ),
      );
      const service: ObjectStorageService = {
        ...storage.service,
        conditionalCreate: true,
        put: (request) =>
          request.key === lateKey
            ? disposal.pipe(Effect.andThen(() => storage.service.put(request)))
            : storage.service.put(request),
      };
      expect((yield* Effect.flip(preparation(service).pipe(authorized))).code).toBe('media_store_unavailable');
      expect(Option.isNone(yield* storage.peek(read.storageKey))).toBe(true);
      expect(Option.isNone(yield* storage.peek(thumbnailKey))).toBe(true);
      expect(Option.isSome(yield* storage.peek(deriveMediaDisposalMarkerKey(identity)))).toBe(true);
      expect((yield* storage.calls).at(-1)).toEqual({ key: lateKey, operation: 'erase' });
    }
    expect(yield* documents.calls).toEqual([]);
  }),
);
