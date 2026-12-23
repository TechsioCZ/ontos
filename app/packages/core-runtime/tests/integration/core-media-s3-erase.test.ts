import { NodeCrypto } from '@effect/platform-node';
import { sha256 } from '@noble/hashes/sha2.js';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { DateTime, Duration, Effect, Layer, Option, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Hex } from 'effect/encoding';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';

import type { HttpClientError } from 'effect/http';
import type { S3ObjectStorageConfigValue } from '../../src/media/s3-config.ts';
import { makeS3ObjectStorage } from '../../src/media/s3-object-storage.ts';
import { signS3Request } from '../../src/media/s3-signing.ts';
import { deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import type { MediaStorageKey } from '../../src/media/storage-key.ts';
import { observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { S3ProviderUnderTest, s3ProviderConfig, s3Providers } from '../support/s3-provider-under-test.ts';

/*
 * EVIDENCE LEVEL: INTEGRATION EXECUTED against the S3-compatible EMULATOR (MinIO) only, NOT AWS S3 and NOT Cloudflare
 * R2: `erase` on a versioned bucket and on an Object Lock bucket. Each test creates its own bucket and removes it, so
 * it needs a credential that may do that, and it never runs against a remote endpoint. MinIO refuses a locked version
 * with `400 InvalidRequest` ("WORM protected"), where AWS S3 documents `403 Access Denied`.
 */

const node = process.getBuiltinModule('node:crypto');
const encoder = new TextEncoder();

interface RawInput {
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method: 'DELETE' | 'GET' | 'POST' | 'PUT';
  /** The key, or none for the bucket itself. */
  readonly name?: string;
  readonly query?: Readonly<Record<string, string>>;
}

/** One signed request to the test bucket, outside the adapter: to set the bucket up and to observe it. */
const raw = Effect.fn('S3EraseTest.raw')(function* rawRequest(settings: S3ObjectStorageConfigValue, input: RawInput) {
  const client = yield* HttpClient.HttpClient;
  const bucket = `${settings.endpoint.origin}/${settings.bucket}`;
  const url = new URL(input.name === undefined ? bucket : `${bucket}/${input.name}`);
  for (const [parameter, value] of Object.entries(input.query ?? {})) {
    url.searchParams.set(parameter, value);
  }
  const body = utf8ToBytes(input.body ?? '');
  // The provider's own clock signs the request: its `Date` header answers any request, even a refused one.
  const clock = yield* client.execute(HttpClientRequest.get(settings.endpoint.href));
  const now = DateTime.makeUnsafe(clock.headers['date'] ?? '');
  const digest = { 'content-md5': node.createHash('md5').update(body).digest('base64') };
  const headers = signS3Request({
    accessKeyId: settings.accessKeyId,
    headers: Object.assign(input.body === undefined ? {} : digest, input.headers),
    method: input.method,
    now,
    payloadSha256: Hex.encode(sha256(body)),
    region: settings.region,
    secretAccessKey: settings.secretAccessKey,
    url,
  });
  const request = HttpClientRequest.make(input.method)(url.href).pipe(HttpClientRequest.setHeaders(headers));
  const response = yield* client.execute(
    input.body === undefined ? request : HttpClientRequest.bodyUint8Array(request, new Uint8Array(body)),
  );
  return {
    signedAt: now,
    status: response.status,
    text: yield* response.text,
    versionId: response.headers['x-amz-version-id'] ?? '',
  };
});

const succeeding = (settings: S3ObjectStorageConfigValue, input: RawInput) =>
  raw(settings, input).pipe(
    // A refused setup request fails the test with the emulator's own answer.
    Effect.tap(({ status, text }) =>
      Effect.sync(() => {
        expect(status, text).toBeLessThan(300);
      }),
    ),
  );

interface ListedVersion {
  readonly id: string;
  readonly key: string;
  readonly marker: boolean;
}

/** Every version and delete marker in the test bucket under the prefix (one page: at most 1000). */
const versionsOf = (settings: S3ObjectStorageConfigValue, prefix: string) =>
  succeeding(settings, { method: 'GET', query: { prefix, versions: '' } }).pipe(
    Effect.map(({ text }): readonly ListedVersion[] =>
      [...text.matchAll(/<(?<tag>Version|DeleteMarker)>(?<entry>.*?)<\/\k<tag>>/gsu)].map((match) => {
        const entry = match.groups?.['entry'] ?? '';
        return {
          id: /<VersionId>(?<id>[^<]+)<\/VersionId>/u.exec(entry)?.groups?.['id'] ?? '',
          key: /<Key>(?<key>[^<]+)<\/Key>/u.exec(entry)?.groups?.['key'] ?? '',
          marker: match.groups?.['tag'] === 'DeleteMarker',
        };
      }),
    ),
  );

const BYPASS = { 'x-amz-bypass-governance-retention': 'true' };

const emptyBucket = (
  settings: S3ObjectStorageConfigValue,
): Effect.Effect<void, HttpClientError.HttpClientError, HttpClient.HttpClient> =>
  Effect.gen(function* emptyOnePage() {
    const versions = yield* versionsOf(settings, '');
    if (versions.length === 0) {
      return;
    }
    yield* Effect.forEach(
      versions,
      ({ id, key }) => raw(settings, { headers: BYPASS, method: 'DELETE', name: key, query: { versionId: id } }),
      { concurrency: 16, discard: true },
    );
    yield* emptyBucket(settings);
  });

const versioning = (settings: S3ObjectStorageConfigValue, status: 'Enabled' | 'Suspended') =>
  succeeding(settings, {
    body: `<VersioningConfiguration><Status>${status}</Status></VersioningConfiguration>`,
    method: 'PUT',
    query: { versioning: '' },
  });

/** A bucket of its own for one test, removed with everything in it when the test ends. */
const ownBucket = (ctx: { readonly skip: () => void }, kind: 'lock' | 'versioned') =>
  Effect.gen(function* createBucket() {
    const base = yield* s3ProviderConfig(ctx);
    const provider = yield* S3ProviderUnderTest;
    if (provider.id !== 'emulator') {
      return yield* Effect.sync(() => {
        ctx.skip();
      }).pipe(Effect.andThen(Effect.never));
    }
    const uuid = yield* SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
    const settings: S3ObjectStorageConfigValue = {
      ...base,
      addressingStyle: 'path',
      bucket: `d20e-erase-${kind}-${uuid.slice(0, 8)}`,
      conditionalCreate: 'unsupported',
    };
    const client = yield* HttpClient.HttpClient;
    yield* Effect.acquireRelease(
      succeeding(settings, {
        headers: kind === 'lock' ? { 'x-amz-bucket-object-lock-enabled': 'true' } : {},
        method: 'PUT',
      }),
      () =>
        emptyBucket(settings).pipe(
          Effect.andThen(raw(settings, { method: 'DELETE' })),
          Effect.provideService(HttpClient.HttpClient, client),
          Effect.ignore,
        ),
    );
    if (kind === 'versioned') {
      yield* versioning(settings, 'Enabled');
    }
    return settings;
  });

const freshKey = Effect.gen(function* freshKeyEffect() {
  const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
  return deriveMediaStorageKey({ mediaAssetId: yield* nextUuid, tenantId: yield* nextUuid });
});

const store = (settings: S3ObjectStorageConfigValue, name: string, text = 'content to be disposed') =>
  succeeding(settings, { body: text, method: 'PUT', name });

const emulator = s3Providers.filter(({ id }) => id === 'emulator');

for (const provider of emulator) {
  it.layer(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer, provider.layer), { excludeTestServices: true })(
    'core media erase on versioned and Object Lock buckets [S3-compatible emulator (MinIO), NOT R2]',
    (suite) => {
      suite.effect('removes every version and delete marker of the key and no version of a longer key', (ctx) =>
        Effect.gen(function* everyVersion() {
          const settings = yield* ownBucket(ctx, 'versioned');
          const storage = yield* makeS3ObjectStorage(settings);
          const key = yield* freshKey;
          const longer = `${key}-other`;
          yield* store(settings, key, 'first');
          yield* store(settings, key, 'second');
          // A delete by key alone, as an operator would send it: the content stays behind a marker.
          yield* succeeding(settings, { method: 'DELETE', name: key });
          yield* store(settings, longer, 'kept');
          yield* store(settings, longer, 'kept too');
          yield* succeeding(settings, { method: 'POST', name: key, query: { uploads: '' } });
          const before = yield* versionsOf(settings, key);
          expect(before.filter((version) => version.key === key).map(({ marker }) => marker)).toStrictEqual([
            true,
            false,
            false,
          ]);
          // The marker hides the versions from a stat, not from the probe the restore verification uses.
          expect(Option.isNone(yield* storage.stat(key).pipe(Effect.option))).toBe(true);
          observeOutcome(ctx, 'held before erase', true, yield* storage.holds(key));

          observeOutcome(ctx, 'erase of every version', 'erased', (yield* storage.erase(key)).kind);
          observeOutcome(ctx, 'held after erase', false, yield* storage.holds(key));

          const after = yield* versionsOf(settings, key);
          expect(after.map((version) => version.key)).toStrictEqual([longer, longer]);
          const uploads = yield* succeeding(settings, { method: 'GET', query: { prefix: key, uploads: '' } });
          expect(uploads.text).not.toContain('<Upload>');
          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
        }),
      );

      suite.effect('removes the null version and marker of suspended versioning with the earlier versions', (ctx) =>
        Effect.gen(function* suspended() {
          const settings = yield* ownBucket(ctx, 'versioned');
          const storage = yield* makeS3ObjectStorage(settings);
          const key = yield* freshKey;
          yield* store(settings, key, 'kept as a version');
          yield* versioning(settings, 'Suspended');
          yield* store(settings, key, 'null version');
          expect((yield* versionsOf(settings, key)).map(({ id }) => id)).toContain('null');
          observeOutcome(ctx, 'erase of the null version', 'erased', (yield* storage.erase(key)).kind);
          observeOutcome(ctx, 'versions left', 0, (yield* versionsOf(settings, key)).length);

          // A delete by key alone leaves a delete marker as the null version over an earlier version.
          yield* versioning(settings, 'Enabled');
          yield* store(settings, key, 'kept as a version');
          yield* versioning(settings, 'Suspended');
          yield* succeeding(settings, { method: 'DELETE', name: key });
          expect((yield* versionsOf(settings, key)).map(({ id, marker }) => [id === 'null', marker])).toStrictEqual([
            [true, true],
            [false, false],
          ]);
          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
          expect(yield* versionsOf(settings, key)).toHaveLength(0);
        }),
      );

      suite.effect(
        'follows the version listing past one page of the provider',
        (ctx) =>
          Effect.gen(function* manyVersions() {
            const settings = yield* ownBucket(ctx, 'versioned');
            const storage = yield* makeS3ObjectStorage(settings);
            const key = yield* freshKey;
            // One more than the 1000 entries a listing page holds.
            yield* Stream.range(1, 1001).pipe(
              Stream.mapEffect(() => store(settings, key, 'v'), { concurrency: 16 }),
              Stream.runDrain,
            );
            const page = yield* succeeding(settings, { method: 'GET', query: { prefix: key, versions: '' } });
            expect(page.text).toContain('<IsTruncated>true</IsTruncated>');

            observeOutcome(ctx, 'erase past one page', 'erased', (yield* storage.erase(key)).kind);
            observeOutcome(ctx, 'versions left', 0, (yield* versionsOf(settings, key)).length);
          }),
        { timeout: 180_000 },
      );

      suite.effect('answers blocked for a version under retention, and erases it once the retention is lifted', (ctx) =>
        Effect.gen(function* retention() {
          const settings = yield* ownBucket(ctx, 'lock');
          const storage = yield* makeS3ObjectStorage(settings);
          const key = yield* freshKey;
          const locked = yield* store(settings, key, 'locked');
          const until = locked.signedAt.pipe(DateTime.addDuration(Duration.days(1)), DateTime.formatIso);
          yield* succeeding(settings, {
            body: `<Retention><Mode>GOVERNANCE</Mode><RetainUntilDate>${until}</RetainUntilDate></Retention>`,
            method: 'PUT',
            name: key,
            query: { retention: '', versionId: locked.versionId },
          });
          yield* store(settings, key, 'not locked');

          observeOutcome(ctx, 'erase under retention', 'blocked', (yield* storage.erase(key)).kind);

          // Everything that could be removed is gone, the locked version stays and no delete marker hides it.
          expect(yield* versionsOf(settings, key)).toStrictEqual([{ id: locked.versionId, key, marker: false }]);
          expect((yield* storage.stat(key)).byteSize).toBe(encoder.encode('locked').byteLength);
          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'blocked' });
          // The account owner removes the lock together with the version; the retry then finds nothing.
          yield* succeeding(settings, {
            headers: BYPASS,
            method: 'DELETE',
            name: key,
            query: { versionId: locked.versionId },
          });
          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
        }),
      );

      suite.effect('answers blocked under a legal hold, and a retry after it is lifted erases', (ctx) =>
        Effect.gen(function* legalHold() {
          const settings = yield* ownBucket(ctx, 'lock');
          const storage = yield* makeS3ObjectStorage(settings);
          const key: MediaStorageKey = yield* freshKey;
          const held = yield* store(settings, key, 'held');
          const hold = (status: 'OFF' | 'ON') =>
            succeeding(settings, {
              body: `<LegalHold><Status>${status}</Status></LegalHold>`,
              method: 'PUT',
              name: key,
              query: { 'legal-hold': '', versionId: held.versionId },
            });
          yield* hold('ON');

          observeOutcome(ctx, 'erase under legal hold', 'blocked', (yield* storage.erase(key)).kind);
          expect((yield* storage.stat(key)).byteSize).toBe(encoder.encode('held').byteLength);

          yield* hold('OFF');
          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
          expect(Option.isNone(yield* storage.stat(key).pipe(Effect.option))).toBe(true);
        }),
      );
    },
  );
}
