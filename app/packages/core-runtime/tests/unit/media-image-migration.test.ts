import { sha256 } from '@noble/hashes/sha2.js';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { ConfigProvider, Context, DateTime, Effect, Exit, Layer, Option, Schema, Stream } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { migrateMediaImages } from '../../scripts/media-image-migration.ts';
import { coreRelations } from '../../src/db/schema.ts';
import { insideDatabaseTransaction } from '../../src/db/transaction-io-guard.ts';
import { ObjectStorage, ObjectStorageObjectExists, ObjectStorageTimeout } from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { r2ImageStorageLayer } from '../../src/media/r2-image-storage.ts';
import { readMediaRenditionObject } from '../../src/media/rendition-object.ts';
import { MediaRestoreHold, makeMediaRestoreHold, parseRestoreHold } from '../../src/media/restore-hold.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaRenditionKey } from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { releasedMediaRestoreHold } from '../../src/testing/media-restore-hold.ts';
import { scriptedPgClientLayer, testSqlConnection } from '../../src/testing/scripted-pg-client.ts';

const tenantId = '00000000-0000-4000-8000-000000000001';
const mediaAssetId = '00000000-0000-4000-8000-000000000002';
const page = { limit: 1, tenantId };
const candidate = [{ mediaAssetId }];
const full = Uint8Array.of(0xff, 0xd8, 0xff, 1);
const thumbnail = Uint8Array.of(0xff, 0xd8, 0xff, 2);
const digest = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const source = [full, thumbnail].map((bytes, index) => ({
  assetHash: digest(full),
  assetKey: `media-asset/${mediaAssetId}`,
  assetMimeType: 'image/jpeg',
  assetSize: String(full.length),
  assetVersion: '19',
  byteSize: bytes.length,
  content: Base64.encode(bytes),
  contentSha256: digest(bytes),
  mimeType: 'image/jpeg',
  rendition: index === 0 ? 'full' : 'thumbnail',
  version: String(index + 20),
}));
const current = source.map(({ rendition, version }) => ({ rendition, version }));
const reserved = [{ version: '23' }];
const success = [candidate, source, reserved, candidate, current, candidate, candidate, candidate];

// A transfer failure leaves only the durable intent, never a partial pointer switch.
const expectIntentOnly = (statements: readonly string[]) => {
  expect(statements.slice(2)).toEqual(['BEGIN', expect.stringContaining('"image_stage_provider"'), 'COMMIT']);
  expect(statements[3]).not.toContain('"bytes"');
};

// The scripted driver still runs the actual Drizzle statements, decoders and transaction controls.
const database = Effect.fn('ImageMigrationTest.database')(function* database(
  responses: readonly (readonly object[])[],
) {
  const statements: string[] = [];
  const argumentsByQuery: (readonly unknown[])[] = [];
  let offset = 0;
  const connection = testSqlConnection((query, params) => {
    statements.push(query);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(query)) {
      return Effect.succeed([]);
    }
    expect(params).toContain(tenantId);
    argumentsByQuery.push(params);
    const rows = responses[offset];
    offset += 1;
    return rows === undefined ? Effect.die('Unexpected query') : Effect.succeed(rows);
  });
  const pg = scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer));
  const db = yield* makeWithDefaults({ relations: coreRelations }).pipe(Effect.provideContext(yield* Layer.build(pg)));
  const run = (
    storage?: ObjectStorageService,
    request: Parameters<typeof migrateMediaImages>[1] = page,
    hold = releasedMediaRestoreHold,
  ) =>
    migrateMediaImages(db, request, storage === undefined ? { mode: 'dry-run' } : { mode: 'apply', storage }).pipe(
      Effect.provideService(MediaRestoreHold, hold),
    );
  return { argumentsByQuery, run, statements };
});

const storageFixture = Effect.gen(function* storageFixture() {
  const memory = yield* makeInMemoryObjectStorage({ providerId: 'r2-image:0123456789abcdef' });
  const storage: ObjectStorageService = {
    ...memory.service,
    conditionalCreate: true,
    put: (request) =>
      memory
        .peek(request.key)
        .pipe(
          Effect.flatMap((found) =>
            Option.isSome(found)
              ? Effect.fail(
                  new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'already created' }),
                )
              : memory.service.put(request),
          ),
        ),
  };
  return { calls: memory.calls, storage };
});

it.effect('dry-run validates only a bounded page and returns the last visited asset, without locks or updates', () =>
  Effect.gen(function* dryRun() {
    const { run, statements } = yield* database([
      [...candidate, { mediaAssetId: '00000000-0000-4000-8000-000000000003' }],
      source,
    ]);
    expect(yield* run()).toEqual({ assets: 1, bytes: 8, mode: 'dry-run', nextAfter: mediaAssetId, variants: 2 });
    expect(statements).toHaveLength(2);
    expect(statements.every((query) => query.startsWith('select') && !query.includes('for update'))).toBe(true);
  }),
);

it.effect('invalid limits and a held tenant cannot reach PostgreSQL or storage', () =>
  Effect.gen(function* closed() {
    const { run, statements } = yield* database([]);
    const { calls, storage } = yield* storageFixture;
    for (const limit of [0, 101, 1.5]) {
      expect(Exit.isFailure(yield* Effect.exit(run(storage, { limit, tenantId })))).toBe(true);
    }
    const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
    expect(Exit.isFailure(yield* Effect.exit(run(storage, page, held)))).toBe(true);
    expect(statements).toEqual([]);
    expect(yield* calls).toEqual([]);
  }),
);

it.effect('a resumed page reads strictly after the cursor, and a full-only image needs one verified object', () =>
  Effect.gen(function* resumePage() {
    const cursor = '00000000-0000-4000-8000-000000000000';
    const { argumentsByQuery, run, statements } = yield* database([
      candidate,
      source.slice(0, 1),
      reserved,
      candidate,
      current.slice(0, 1),
      candidate,
      candidate,
    ]);
    const { calls, storage } = yield* storageFixture;
    expect(yield* run(storage, { ...page, after: cursor })).toEqual({
      assets: 1,
      bytes: 4,
      mode: 'apply',
      nextAfter: null,
      variants: 1,
    });
    expect(argumentsByQuery[0]).toContain(cursor);
    expect(argumentsByQuery[2]).toContain(null);
    expect(statements[3]).toMatch(/"image_stage_thumbnail_sha256" is null/u);
    expect(statements[0]).toMatch(/"media_asset_id" > \$\d+/u);
    expect((yield* calls).filter(({ operation }) => operation === 'get')).toEqual([
      { key: deriveMediaRenditionKey({ mediaAssetId, rendition: 'full', tenantId }), operation: 'get' },
    ]);
    expect(argumentsByQuery.flat()).not.toContain(Base64.encode(full));
    expect(statements.at(-1)).toBe('COMMIT');
  }),
);

it.effect('rejects an unsafe destination before querying even a single asset', () =>
  Effect.gen(function* refuseReplacement() {
    const { run, statements } = yield* database([]);
    const { calls, service } = yield* makeInMemoryObjectStorage({ providerId: 'r2-image:0123456789abcdef' });
    const invalid = ['database', 's3:0123456789abcdef', 'r2-image:', 'r2-image:0123456789abcdeZ'];
    for (const storage of [
      service,
      ...invalid.map((providerId) => ({ ...service, conditionalCreate: true as const, providerId })),
    ]) {
      expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'transfer_failed' });
    }
    expect(statements).toEqual([]);
    expect(yield* calls).toEqual([]);
  }),
);

it.effect('a governed caller cannot create a savepoint in place of a committed migration intent', () =>
  Effect.gen(function* rejectNestedMigration() {
    const { run, statements } = yield* database(success);
    const { calls, storage } = yield* storageFixture;
    const result = yield* Effect.exit(run(storage).pipe(insideDatabaseTransaction('synthetic.transaction')));
    expect(Exit.isFailure(result)).toBe(true);
    expect(statements).toEqual([]);
    expect(yield* calls).toEqual([]);
  }),
);

it.effect('a changed source or incompatible intent refuses reservation without contacting storage', () =>
  Effect.gen(function* intentConflict() {
    const { run, statements } = yield* database([candidate, source, []]);
    const { calls, storage } = yield* storageFixture;
    expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'concurrent_change' });
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(yield* calls).toEqual([]);
  }),
);

it.effect('a restore hold imposed after both GETs prevents cutover', () =>
  Effect.gen(function* heldAfterReadback() {
    const { run, statements } = yield* database([candidate, source, reserved]);
    const { calls, storage } = yield* storageFixture;
    const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
    const check = {
      ...releasedMediaRestoreHold,
      assertReleased: (tenant: string) =>
        calls.pipe(
          Effect.flatMap((observed) =>
            observed.filter(({ operation }) => operation === 'get').length === 2
              ? held.assertReleased(tenant)
              : Effect.void,
          ),
        ),
    };
    expect(Exit.isFailure(yield* Effect.exit(run(storage, page, check)))).toBe(true);
    expect((yield* calls).filter(({ operation }) => operation === 'get')).toHaveLength(2);
    expectIntentOnly(statements);
  }),
);

it.effect('refuses mismatched parent identity, missing full and mixed source objects before any PUT', () =>
  Effect.gen(function* invalidSource() {
    const { calls, storage } = yield* storageFixture;
    for (const rows of [
      source.slice(1),
      source.map((row) => ({ ...row, assetKey: 'foreign' })),
      source.map((row) => ({ ...row, content: null })),
    ]) {
      const { run } = yield* database([candidate, rows]);
      expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'invalid_source' });
    }
    expect(yield* calls).toEqual([]);
  }),
);

it.effect('a surviving disposal marker stops migration even if the restored parent appears ready', () =>
  Effect.gen(function* restoredDisposal() {
    const { calls, storage } = yield* storageFixture;
    const marker = deriveMediaDisposalMarkerKey({ mediaAssetId, tenantId });
    yield* storage.put({ body: Stream.make(Uint8Array.of(1)), contentType: 'application/octet-stream', key: marker });
    const { run, statements } = yield* database([candidate, source, reserved]);
    expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'transfer_failed' });
    expect((yield* calls).every(({ key }) => key === marker)).toBe(true);
    expectIntentOnly(statements);
  }),
);

it.effect('a corrupt source thumbnail prevents even a full upload', () =>
  Effect.gen(function* badSource() {
    const { calls, storage } = yield* storageFixture;
    const { run } = yield* database([candidate, source.map((row) => ({ ...row, contentSha256: digest(full) }))]);
    expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'invalid_source' });
    expect(yield* calls).toEqual([]);
  }),
);

it.effect('a truncated or equal-size wrong GET body never switches either rendition', () =>
  Effect.gen(function* badReadback() {
    for (const [rendition, wrong] of [
      ['full', thumbnail],
      ['thumbnail', thumbnail.slice(1)],
      ['thumbnail', full],
    ] as const) {
      const brokenKey = deriveMediaRenditionKey({ mediaAssetId, rendition, tenantId });
      const { storage } = yield* storageFixture;
      const { run, statements } = yield* database([candidate, source, reserved]);
      const broken: ObjectStorageService = {
        ...storage,
        get: (key) =>
          key === brokenKey
            ? storage.get(key).pipe(Effect.map((opened) => ({ ...opened, body: Stream.make(wrong) })))
            : storage.get(key),
      };
      expect(yield* Effect.flip(run(broken))).toMatchObject({ reason: 'transfer_failed' });
      expectIntentOnly(statements);
    }
  }),
);

it.effect('a changed, removed or newly inserted rendition or concurrent disposal rolls back the cutover', () =>
  Effect.gen(function* concurrentUpdate() {
    for (const responses of [
      [candidate, source, reserved, []],
      [candidate, source, reserved, candidate, current.slice(1)],
      [candidate, source.slice(0, 1), reserved, candidate, current],
      [candidate, source, reserved, candidate, current.map((row) => ({ ...row, version: '88' }))],
    ]) {
      const { storage } = yield* storageFixture;
      const { run, statements } = yield* database(responses);
      expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'concurrent_change' });
      expect(statements.at(-1)).toBe('ROLLBACK');
      expect(statements.filter((query) => query.startsWith('update'))).toEqual([
        expect.stringContaining('"image_stage_provider"'),
      ]);
    }
  }),
);

it.effect('a failed adoption rolls both variants back; restart re-reserves and verifies both existing objects', () =>
  Effect.gen(function* restart() {
    const { calls, storage } = yield* storageFixture;
    const retrySource = source.map((row) => ({ ...row, assetVersion: '23' }));
    const { argumentsByQuery, run, statements } = yield* database([
      ...success.slice(0, -1),
      [],
      candidate,
      retrySource,
      [{ version: '27' }],
      ...success.slice(3),
      [],
    ]);
    expect(yield* Effect.flip(run(storage))).toMatchObject({ reason: 'concurrent_change' });
    expect(statements.at(-1)).toBe('ROLLBACK');
    expect(yield* run(storage)).toEqual({ assets: 1, bytes: 8, mode: 'apply', nextAfter: null, variants: 2 });
    expect(statements.at(-1)).toBe('COMMIT');
    expect(argumentsByQuery[success.length + 2]).toContain('23');
    expect(argumentsByQuery.at(-1)).toContain('27');
    expect((yield* run(storage)).assets).toBe(0);
    const operations = yield* calls;
    const keys = (['full', 'thumbnail'] as const).map((rendition) =>
      deriveMediaRenditionKey({ mediaAssetId, rendition, tenantId }),
    );
    expect(operations.filter((call) => call.operation === 'put').map((call) => call.key)).toEqual(keys);
    expect(operations.filter((call) => call.operation === 'get').map((call) => call.key)).toEqual([...keys, ...keys]);
  }),
);

it.effect(
  'the strict CLI layer transfers both images only between the intent commit and the adoption transaction',
  () =>
    Effect.gen(function* strictMigration() {
      const { argumentsByQuery, run, statements } = yield* database(success);
      const endpoint = `https://${'0'.repeat(32)}.r2.cloudflarestorage.com`;
      const settings = {
        CORE_MEDIA_IMAGE_S3_ACCESS_KEY_ID: 'synthetic-access',
        CORE_MEDIA_IMAGE_S3_ADDRESSING_STYLE: 'path',
        CORE_MEDIA_IMAGE_S3_BUCKET: 'synthetic-images',
        CORE_MEDIA_IMAGE_S3_CONDITIONAL_CREATE: 'supported',
        CORE_MEDIA_IMAGE_S3_ENDPOINT: endpoint,
        CORE_MEDIA_IMAGE_S3_REGION: 'auto',
        CORE_MEDIA_IMAGE_S3_REQUEST_TIMEOUT_MS: '10000',
        CORE_MEDIA_IMAGE_S3_SECRET_ACCESS_KEY: 'synthetic-secret',
        CORE_MEDIA_S3_BUCKET: 'synthetic-documents',
      };
      const key = { mediaAssetId, tenantId };
      const prefix = `${endpoint}/synthetic-images/`;
      const marker = prefix + deriveMediaDisposalMarkerKey(key);
      const fullUrl = prefix + deriveMediaRenditionKey({ ...key, rendition: 'full' });
      const thumbnailUrl = prefix + deriveMediaRenditionKey({ ...key, rendition: 'thumbnail' });
      const conditional: (string | null)[] = [];
      const requests: string[] = [];
      const markerMethods: (string | undefined)[] = [];
      const writes: string[] = [];
      const reads: string[] = [];
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url = Schema.is(Schema.instanceOf(Request))(input) ? input.url : input.toString();
        requests.push(url);
        expectIntentOnly(statements);
        expect([marker, fullUrl, thumbnailUrl]).toContain(url);
        const headers = new Headers(init?.headers);
        expect(headers.has('authorization')).toBe(true);
        if (url === marker) {
          markerMethods.push(init?.method);
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        if (init?.method === 'PUT') {
          writes.push(url);
          conditional.push(headers.get('if-none-match'));
          return Promise.resolve(new Response(null, { status: 200 }));
        }
        const bytes = url === fullUrl ? full : thumbnail;
        if (init?.method === 'GET') {
          reads.push(url);
        }
        return Promise.resolve(
          new Response(init?.method === 'GET' ? bytes : null, { headers: { 'content-length': String(bytes.length) } }),
        );
      };
      const destination = (bucket: string) =>
        r2ImageStorageLayer.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ ...settings, CORE_MEDIA_IMAGE_S3_BUCKET: bucket })),
          ),
        );
      yield* Effect.gen(function* migrate() {
        const storage = Context.get(
          yield* Layer.build(destination(settings.CORE_MEDIA_IMAGE_S3_BUCKET)),
          ObjectStorage,
        );
        const other = Context.get(yield* Layer.build(destination('unrelated-images')), ObjectStorage);
        expect(storage.providerId).toMatch(/^r2-image:[0-9a-f]{16}$/u);
        expect(other.providerId).not.toBe(storage.providerId);
        expect((yield* run(storage)).variants).toBe(2);
        expect(argumentsByQuery[2]).toEqual(
          expect.arrayContaining([
            storage.providerId,
            'migration',
            digest(full),
            digest(thumbnail),
            '19',
            mediaAssetId,
          ]),
        );
        expect(statements[3]).toContain('"image_stage_repeated"');
        expect(statements[3]).toContain('returning xmin::text');
        expect(statements.slice(4, 6)).toEqual(['COMMIT', 'BEGIN']);
        for (const bound of [argumentsByQuery[3], argumentsByQuery.at(-1)]) {
          expect(bound).toEqual(
            expect.arrayContaining([
              storage.providerId,
              'migration',
              digest(full),
              digest(thumbnail),
              '23',
              mediaAssetId,
            ]),
          );
          expect(bound).not.toContain('19');
        }
        expect(statements.at(-2)).toContain('"image_stage_repeated"');
        const count = requests.length;
        expect(
          yield* Effect.isFailure(
            readMediaRenditionObject(other, {
              ...key,
              byteSize: full.length,
              contentSha256: digest(full),
              mimeType: 'image/jpeg',
              rendition: 'full',
              sealedAt: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
              storageKey: deriveMediaRenditionKey({ ...key, rendition: 'full' }),
              storageProvider: storage.providerId,
            }),
          ),
        ).toBe(true);
        expect(requests).toHaveLength(count);
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      expect(markerMethods.length).toBeGreaterThan(0);
      expect(markerMethods.every((method) => method === 'HEAD')).toBe(true);
      expect(conditional).toEqual(['*', '*']);
      expect(writes).toEqual([fullUrl, thumbnailUrl]);
      expect(reads).toEqual(writes);
      expect(statements.at(-1)).toBe('COMMIT');
    }),
);

it.effect(
  'a lost thumbnail PUT acknowledgement retries the exact pair and a lost adoption response never uploads again',
  () =>
    Effect.gen(function* lostReplies() {
      const { calls, storage } = yield* storageFixture;
      const keys = (['full', 'thumbnail'] as const).map((rendition) =>
        deriveMediaRenditionKey({ mediaAssetId, rendition, tenantId }),
      );
      const timeout = new ObjectStorageTimeout({ code: 'object_storage_timeout', reason: 'response lost' });
      const first = yield* database([candidate, source, reserved]);
      const lostPut: ObjectStorageService = {
        ...storage,
        put: (request) =>
          request.key === keys[1]
            ? storage.put(request).pipe(Effect.andThen(Effect.fail(timeout)))
            : storage.put(request),
      };
      expect(yield* Effect.flip(first.run(lostPut))).toMatchObject({ reason: 'transfer_failed' });
      expectIntentOnly(first.statements);
      const retry = yield* database([
        candidate,
        source.map((row) => ({ ...row, assetVersion: '23' })),
        [{ version: '27' }],
        ...success.slice(3),
        [],
      ]);
      const reply = retry.run(storage).pipe(Effect.andThen(Effect.fail('after-commit')));
      expect(yield* Effect.flip(reply)).toBe('after-commit');
      expect(retry.statements.at(-1)).toBe('COMMIT');
      const observed = yield* calls;
      expect(observed.filter((call) => call.operation === 'put').map((call) => call.key)).toEqual(keys);
      expect(observed.filter((call) => call.operation === 'get').map((call) => call.key)).toEqual([keys[0], ...keys]);
      expect((yield* retry.run(storage)).assets).toBe(0);
      expect(yield* calls).toEqual(observed);
    }),
);
