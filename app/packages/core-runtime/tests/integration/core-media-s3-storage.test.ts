import { sha256 } from '@noble/hashes/sha2.js';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Option, Redacted, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Scope } from 'effect';
import { Hex } from 'effect/encoding';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { ContentDigest } from '../../src/media/content-digest.ts';
import { TenantMediaAssetKeySchema } from '../../src/media/identity.ts';
import {
  ObjectStorage,
  ObjectStorageChecksumUnsupported,
  ObjectStorageNetworkError,
  ObjectStorageObjectExists,
  ObjectStorageObjectMissing,
  ObjectStorageServerError,
  ObjectStorageTimeout,
} from '../../src/media/object-storage.ts';
import type { ObjectStorageFailure, ObjectStorageService } from '../../src/media/object-storage.ts';
import type { S3ObjectStorageConfigValue } from '../../src/media/s3-config.ts';
import { makeS3ObjectStorage } from '../../src/media/s3-object-storage.ts';
import { EMPTY_PAYLOAD_SHA256, signS3Request } from '../../src/media/s3-signing.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import type { MediaStorageKey } from '../../src/media/storage-key.ts';
import { verifyStoredMediaObject } from '../../src/media/verification.ts';
import { loopbackOrigin, startS3FaultProxy } from '../support/s3-fault-proxy.ts';
import {
  S3ProviderUnderTest,
  pointAt,
  recordKey,
  s3FaultInjectableConfig,
  s3ProviderConfig,
  s3Providers,
  spaceSameKeyWrites,
} from '../support/s3-provider-under-test.ts';
import type { S3FaultProxy } from '../support/s3-fault-proxy.ts';

/*
 * EVIDENCE LEVEL: INTEGRATION EXECUTED against an S3-compatible EMULATOR (MinIO) and against the R2-behaviour MOCK built
 * from documentation. NEITHER IS Cloudflare R2. The provider rows are in tests/support/s3-provider-under-test.ts.
 *
 * The emulator row runs only when the CORE_MEDIA_S3_* settings in the process environment point at a LOOPBACK
 * S3-compatible server. A non-loopback endpoint is refused unless CORE_MEDIA_S3_ALLOW_REMOTE=1 and the bucket name
 * carries the safety marker (tests/support/s3-remote-guard.ts), so by default the suite cannot write to a real provider.
 * Every fault below is CONTROLLED FAULT INJECTION by the proxy in tests/support, not a real incident. Nothing
 * here proves R2: its rows stay NOT VERIFIED until a real endpoint is configured and run by its owner.
 */

const MIB = 1024 * 1024;
const encoder = new TextEncoder();
const digestOf = (bytes: Uint8Array) => Hex.encode(sha256(bytes));
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const freshIdentity = Effect.gen(function* freshIdentityEffect() {
  return yield* Schema.decodeUnknownEffect(TenantMediaAssetKeySchema)({
    mediaAssetId: yield* nextUuid,
    tenantId: yield* nextUuid,
  }).pipe(Effect.orDie);
});

const freshKey = Effect.gen(function* freshKeyEffect() {
  const key = deriveMediaStorageKey(yield* freshIdentity);
  yield* recordKey(key);
  return key;
});

/** Deterministic pseudo-random bytes in chunks, never held whole. */
const patterned = (totalBytes: number, chunkBytes: number, seed = 1) =>
  Stream.unfold({ offset: 0, state: seed }, (cursor) => {
    if (cursor.offset >= totalBytes) {
      return Effect.undefined;
    }
    const size = Math.min(chunkBytes, totalBytes - cursor.offset);
    const chunk = new Uint8Array(size);
    let { state } = cursor;
    for (let index = 0; index < size; index += 1) {
      state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
      chunk[index] = Math.floor(state / 16_777_216);
    }
    return Effect.succeed([chunk, { offset: cursor.offset + size, state }] as const);
  });

const tallyOf = <Failure>(body: Stream.Stream<Uint8Array, Failure>) =>
  Effect.gen(function* tallyEffect() {
    const digest = new ContentDigest();
    yield* Stream.runForEach(body, (chunk) => digest.add(chunk));
    return yield* digest.finish();
  });

const storageFor = makeS3ObjectStorage;

const storedSize = (storage: ObjectStorageService, key: MediaStorageKey) =>
  storage.stat(key).pipe(Effect.map(({ byteSize }) => byteSize));

const failureOf = <Value>(effect: Effect.Effect<Value, ObjectStorageFailure>) =>
  Effect.flip(effect).pipe(Effect.map((failure) => failure));

/** One signed request straight to the provider, outside the adapter (used to observe and to seed the emulator). */
const rawProviderRequest = Effect.fn('S3IntegrationTest.raw')(function* rawProviderRequest(
  settings: S3ObjectStorageConfigValue,
  method: 'DELETE' | 'GET' | 'POST' | 'PUT',
  url: URL,
) {
  const client = yield* HttpClient.HttpClient;
  // The provider's own clock signs the request: its `Date` header answers any request, even a refused one.
  const clock = yield* client.execute(HttpClientRequest.get(settings.endpoint.href));
  const headers = signS3Request({
    accessKeyId: settings.accessKeyId,
    headers: {},
    method,
    now: DateTime.makeUnsafe(clock.headers['date'] ?? ''),
    payloadSha256: EMPTY_PAYLOAD_SHA256,
    region: settings.region,
    secretAccessKey: settings.secretAccessKey,
    url,
  });
  return yield* client.execute(HttpClientRequest.make(method)(url.href).pipe(HttpClientRequest.setHeaders(headers)));
});

/** The keys that still have an unfinished multipart upload; it fails unless the provider answers a real listing. */
const unfinishedUploadKeys = Effect.fn('S3IntegrationTest.unfinishedUploads')(function* unfinishedUploads(
  settings: S3ObjectStorageConfigValue,
) {
  const response = yield* rawProviderRequest(
    settings,
    'GET',
    new URL(`${settings.endpoint.origin}/${settings.bucket}?uploads`),
  );
  const text = yield* response.text;
  expect(response.status).toBe(200);
  expect(text).toContain('<ListMultipartUploadsResult');
  return [...text.matchAll(/<Key>(?<key>[^<]+)<\/Key>/gu)].map((match) => match.groups?.['key'] ?? '');
});

const withProxy = <Value, Failure, Requirement>(
  ctx: { readonly skip: () => void },
  use: (proxy: S3FaultProxy) => Effect.Effect<Value, Failure, Requirement>,
): Effect.Effect<Value, Failure, Requirement | Scope.Scope | S3ProviderUnderTest> =>
  s3FaultInjectableConfig(ctx).pipe(Effect.flatMap((base) => Effect.flatMap(startS3FaultProxy(base.endpoint), use)));

for (const provider of s3Providers) {
  it.layer(Layer.mergeAll(NodeCrypto.layer, FetchHttpClient.layer, provider.layer), { excludeTestServices: true })(
    `core media S3-compatible object storage [${provider.label}]`,
    (suite) => {
      // Live clock (no test services): a request is signed with the real time, which a provider checks.
      const emulatorIt = suite.effect;

      emulatorIt('stores, stats and reads back a small object through the port', (ctx) =>
        Effect.gen(function* roundTrip() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const bytes = encoder.encode('the bytes of one governed media asset');
          const stat = yield* storage.put({
            body: Stream.make(bytes),
            byteSize: bytes.byteLength,
            contentType: 'image/png',
            key,
          });
          expect(stat.byteSize).toBe(bytes.byteLength);
          // An unversioned bucket reports no version id: the pin is the ETag of the stored object.
          expect(stat.versionRef).toMatch(/^etag:"[0-9a-f]{32}"$/u);
          expect(yield* storage.stat(key)).toStrictEqual({ byteSize: bytes.byteLength, versionRef: stat.versionRef });
          const opened = yield* storage.get(key);
          expect(opened.stat.byteSize).toBe(bytes.byteLength);
          expect((yield* tallyOf(opened.body)).contentSha256).toBe(digestOf(bytes));
        }),
      );

      emulatorIt(
        'pins two same-length objects with different bytes differently, and the read and the stat alike',
        (ctx) =>
          Effect.gen(function* pinsDifferentBytes() {
            const base = yield* s3ProviderConfig(ctx);
            const storage = yield* storageFor(base);
            const first = encoder.encode('the first body of one governed asset');
            const other = encoder.encode('the other body of one governed asset');
            expect(other.byteLength).toBe(first.byteLength);
            const pins = [];
            for (const bytes of [first, other]) {
              const key = yield* freshKey;
              const written = yield* storage.put({ body: Stream.make(bytes), contentType: 'image/png', key });
              const opened = yield* storage.get(key);
              yield* Stream.runDrain(opened.body);
              const statted = yield* storage.stat(key);
              expect(opened.stat.versionRef).toBe(statted.versionRef);
              expect(written.versionRef).toBe(statted.versionRef);
              pins.push(statted.versionRef);
            }
            expect(pins[0]).toBeDefined();
            expect(pins[1]).toBeDefined();
            expect(pins[0]).not.toBe(pins[1]);
          }),
      );

      emulatorIt('sees an unfinished multipart upload (positive control for the abort assertions)', (ctx) =>
        Effect.gen(function* positiveControl() {
          const base = yield* s3ProviderConfig(ctx);
          const key = yield* freshKey;
          const url = new URL(`${base.endpoint.origin}/${base.bucket}/${key}?uploads`);
          const started = yield* rawProviderRequest(base, 'POST', url);
          expect(started.status).toBe(200);
          const uploadId = /<UploadId>(?<id>[^<]+)<\/UploadId>/u.exec(yield* started.text)?.groups?.['id'] ?? '';
          expect(yield* unfinishedUploadKeys(base)).toContain(key);
          const abort = new URL(`${base.endpoint.origin}/${base.bucket}/${key}`);
          abort.searchParams.set('uploadId', uploadId);
          expect((yield* rawProviderRequest(base, 'DELETE', abort)).status).toBe(204);
          expect(yield* unfinishedUploadKeys(base)).not.toContain(key);
        }),
      );

      emulatorIt('stores an empty object', (ctx) =>
        Effect.gen(function* emptyObject() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          expect(
            (yield* storage.put({ body: Stream.empty, byteSize: 0, contentType: 'application/octet-stream', key }))
              .byteSize,
          ).toBe(0);
          const opened = yield* storage.get(key);
          expect(opened.stat.byteSize).toBe(0);
          expect((yield* tallyOf(opened.body)).byteSize).toBe(0);
        }),
      );

      emulatorIt('answers a missing object with the provider-missing failure, never a Core absence', (ctx) =>
        Effect.gen(function* missing() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const stat = yield* failureOf(storage.stat(key));
          const get = yield* failureOf(storage.get(key));
          expect(Schema.is(ObjectStorageObjectMissing)(stat)).toBe(true);
          expect(Schema.is(ObjectStorageObjectMissing)(get)).toBe(true);
        }),
      );

      emulatorIt('never overwrites an object that is already stored (create-only write)', (ctx) =>
        Effect.gen(function* createOnly() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const first = encoder.encode('first and confirmed');
          yield* storage.put({ body: Stream.make(first), byteSize: first.byteLength, contentType: 'text/plain', key });
          const second = encoder.encode('a later write that must not win');
          yield* spaceSameKeyWrites;
          const refused = yield* failureOf(
            storage.put({ body: Stream.make(second), byteSize: second.byteLength, contentType: 'text/plain', key }),
          );
          expect(Schema.is(ObjectStorageObjectExists)(refused)).toBe(true);
          const opened = yield* storage.get(key);
          expect((yield* tallyOf(opened.body)).contentSha256).toBe(digestOf(first));
        }),
      );

      emulatorIt('never overwrites an object with a multipart write either', (ctx) =>
        Effect.gen(function* createOnlyMultipart() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const first = encoder.encode('first and confirmed');
          yield* storage.put({ body: Stream.make(first), byteSize: first.byteLength, contentType: 'text/plain', key });
          yield* spaceSameKeyWrites;
          const refused = yield* failureOf(
            storage.put({ body: patterned(6 * MIB, MIB), byteSize: 6 * MIB, contentType: 'text/plain', key }),
          );
          expect(Schema.is(ObjectStorageObjectExists)(refused)).toBe(true);
          expect((yield* tallyOf((yield* storage.get(key)).body)).contentSha256).toBe(digestOf(first));
          expect(yield* unfinishedUploadKeys(base)).not.toContain(key);
        }),
      );

      emulatorIt('streams a multi-part object in bounded parts and reads it back identically', (ctx) =>
        Effect.gen(function* multipart() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const size = 11 * MIB + 17;
          const expected = yield* tallyOf(patterned(size, 3 * MIB + 5));
          const stat = yield* storage.put({
            body: patterned(size, 3 * MIB + 5),
            byteSize: size,
            contentType: 'application/octet-stream',
            key,
          });
          expect(stat.byteSize).toBe(size);
          const statted = yield* storage.stat(key);
          expect(statted.byteSize).toBe(size);
          const opened = yield* storage.get(key);
          expect(yield* tallyOf(opened.body)).toStrictEqual(expected);
          // A multipart ETag (the hash of the part hashes, with its part count) is one pin for the read and the stat.
          expect(statted.versionRef).toMatch(/^etag:"[0-9a-f]{32}-\d+"$/u);
          expect(opened.stat.versionRef).toBe(statted.versionRef);
        }),
      );

      emulatorIt(
        'does not create an empty trailing part when the object is an exact multiple of the part size',
        (ctx) =>
          Effect.gen(function* exactParts() {
            const base = yield* s3ProviderConfig(ctx);
            const storage = yield* storageFor(base);
            const key = yield* freshKey;
            const size = 10 * MIB;
            const expected = yield* tallyOf(patterned(size, MIB));
            yield* storage.put({
              body: patterned(size, MIB),
              byteSize: size,
              contentType: 'application/octet-stream',
              key,
            });
            expect(yield* tallyOf((yield* storage.get(key)).body)).toStrictEqual(expected);
          }),
      );

      emulatorIt('leaves nothing readable and no unfinished upload when the body fails after a part was sent', (ctx) =>
        Effect.gen(function* failingBody() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const body = Stream.concat(patterned(7 * MIB, MIB), Stream.fail('the request body broke' as const));
          const failure = yield* Effect.flip(
            storage.put({ body, byteSize: 9 * MIB, contentType: 'application/octet-stream', key }),
          );
          expect(failure).toBe('the request body broke');
          expect(Schema.is(ObjectStorageObjectMissing)(yield* failureOf(storage.stat(key)))).toBe(true);
          expect(yield* unfinishedUploadKeys(base)).not.toContain(key);
        }),
      );

      emulatorIt('never sends a single request when the body fails inside the first part', (ctx) =>
        Effect.gen(function* failingSmallBody() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const body = Stream.concat(Stream.make(encoder.encode('partial')), Stream.fail('broken' as const));
          expect(yield* Effect.flip(storage.put({ body, contentType: 'text/plain', key }))).toBe('broken');
          expect(Schema.is(ObjectStorageObjectMissing)(yield* failureOf(storage.stat(key)))).toBe(true);
        }),
      );

      emulatorIt('does not ask the provider to verify a whole-object SHA-256', (ctx) =>
        Effect.gen(function* checksum() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const bytes = encoder.encode('x');
          const failure = yield* failureOf(
            storage.put({
              body: Stream.make(bytes),
              contentType: 'text/plain',
              expectedSha256: digestOf(bytes),
              key: yield* freshKey,
            }),
          );
          expect(Schema.is(ObjectStorageChecksumUnsupported)(failure)).toBe(true);
        }),
      );

      emulatorIt('maps a refused credential to a typed unavailable failure that never carries the credential', (ctx) =>
        Effect.gen(function* badCredential() {
          const base = yield* s3ProviderConfig(ctx);
          const secret = 'not-the-real-secret-value';
          const storage = yield* storageFor({ ...base, secretAccessKey: Redacted.make(secret) });
          const failure = yield* failureOf(storage.get(yield* freshKey));
          expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
          expect(jsonText(failure)).not.toContain(secret);
          expect(jsonText(failure)).not.toContain(Redacted.value(base.accessKeyId));
          expect(jsonText(failure)).not.toContain(base.bucket);
          expect(jsonText(failure)).not.toContain(base.endpoint.host);
        }),
      );

      emulatorIt('maps a missing bucket on a write to an unavailable failure, not a missing object', (ctx) =>
        Effect.gen(function* missingBucket() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor({
            ...base,
            bucket: `${base.bucket}-absent-${(yield* nextUuid).slice(0, 4)}`,
          });
          const bytes = encoder.encode('x');
          const failure = yield* failureOf(
            storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key: yield* freshKey }),
          );
          expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
          expect(Schema.is(ObjectStorageObjectMissing)(failure)).toBe(false);
        }),
      );

      emulatorIt('maps a connection that nothing listens on to a network failure', (ctx) =>
        Effect.gen(function* outage() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(pointAt(base, loopbackOrigin(1)));
          const failure = yield* failureOf(storage.stat(yield* freshKey));
          expect(Schema.is(ObjectStorageNetworkError)(failure)).toBe(true);
        }),
      );

      emulatorIt('does not hand bytes to a caller that only knows the object key (the provider is private)', (ctx) =>
        Effect.gen(function* anonymous() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const bytes = encoder.encode('private bytes');
          yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
          const { bucket, endpoint } = base;
          const anonymousRead = yield* (yield* HttpClient.HttpClient).execute(
            HttpClientRequest.get(`${endpoint.origin}/${bucket}/${key}`),
          );
          expect((yield* S3ProviderUnderTest).anonymousStatuses).toContain(anonymousRead.status);
          // The port exposes no URL, no signing and no listing: a credential holder behind it cannot mint one either.
          expect(Object.keys(storage).toSorted()).toStrictEqual([
            'erase',
            'get',
            'holds',
            'maximumObjectBytes',
            'providerId',
            'put',
            'stat',
          ]);
        }),
      );

      /* ---------------- CONTROLLED FAULT INJECTION through a real HTTP proxy to the emulator ---------------- */

      emulatorIt('CONTROLLED FAULT: a provider 503 on a write is an unavailable failure and nothing is stored', (ctx) =>
        Effect.scoped(
          withProxy(ctx, (proxy) =>
            Effect.gen(function* serverFault() {
              const base = yield* s3ProviderConfig(ctx);
              const storage = yield* storageFor(pointAt(base, proxy.origin));
              const key = yield* freshKey;
              proxy.setRules([{ fault: { code: 'ServiceUnavailable', kind: 'status', status: 503 }, method: 'PUT' }]);
              const bytes = encoder.encode('bytes');
              const failure = yield* failureOf(
                storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key }),
              );
              expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
              expect(proxy.injected()).toStrictEqual([{ fault: 'status-503-ServiceUnavailable', method: 'PUT' }]);
              expect(Schema.is(ObjectStorageObjectMissing)(yield* failureOf(storage.stat(key)))).toBe(true);
              // The same adapter reconnects once the fault is spent.
              yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
              expect((yield* storage.stat(key)).byteSize).toBe(bytes.byteLength);
            }),
          ),
        ),
      );

      emulatorIt('CONTROLLED FAULT: a reset connection is a network failure and the next request succeeds', (ctx) =>
        Effect.scoped(
          withProxy(ctx, (proxy) =>
            Effect.gen(function* resetFault() {
              const base = yield* s3ProviderConfig(ctx);
              const storage = yield* storageFor(pointAt(base, proxy.origin));
              const key = yield* freshKey;
              const bytes = encoder.encode('bytes');
              yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
              proxy.setRules([{ fault: { kind: 'reset-before' }, method: 'HEAD' }]);
              const failure = yield* failureOf(storage.stat(key));
              expect(Schema.is(ObjectStorageNetworkError)(failure)).toBe(true);
              expect((yield* storage.stat(key)).byteSize).toBe(bytes.byteLength);
            }),
          ),
        ),
      );

      emulatorIt('CONTROLLED FAULT: a hung provider times out only when the deployment configures a timeout', (ctx) =>
        Effect.scoped(
          withProxy(ctx, (proxy) =>
            Effect.gen(function* hangFault() {
              const base = yield* s3ProviderConfig(ctx);
              const storage = yield* storageFor({
                ...pointAt(base, proxy.origin),
                requestTimeoutMillis: Option.some(250),
              });
              proxy.setRules([{ fault: { kind: 'hang' }, method: 'HEAD' }]);
              const failure = yield* failureOf(storage.stat(yield* freshKey));
              expect(Schema.is(ObjectStorageTimeout)(failure)).toBe(true);
              expect(proxy.injected()).toStrictEqual([{ fault: 'hang', method: 'HEAD' }]);
            }),
          ),
        ),
      );

      emulatorIt(
        'CONTROLLED FAULT: a connection cut in the middle of a read is a failed stream, never a clean end',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy) =>
              Effect.gen(function* truncatedRead() {
                const base = yield* s3ProviderConfig(ctx);
                const storage = yield* storageFor(pointAt(base, proxy.origin));
                const key = yield* freshKey;
                const size = 3 * MIB;
                yield* storage.put({
                  body: patterned(size, MIB),
                  byteSize: size,
                  contentType: 'application/octet-stream',
                  key,
                });
                proxy.setRules([{ fault: { after: MIB, kind: 'truncate-body' }, method: 'GET' }]);
                const opened = yield* storage.get(key);
                const failure = yield* opened.body.pipe(Stream.runDrain, Effect.flip);
                expect(Schema.is(ObjectStorageNetworkError)(failure)).toBe(true);
                // Read-back verification must report this as unverifiable, not as a mismatch of the stored object.
                proxy.setRules([{ fault: { after: MIB, kind: 'truncate-body' }, method: 'GET' }]);
                const verification = yield* verifyStoredMediaObject({
                  expected: { byteSize: size },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                expect(verification.outcome).toBe('unverifiable');
              }),
            ),
          ),
      );

      emulatorIt(
        'CONTROLLED FAULT: a write that committed but was never acknowledged is uncertain, and a retry cannot replace it',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy) =>
              Effect.gen(function* uncertainCommit() {
                const base = yield* s3ProviderConfig(ctx);
                const storage = yield* storageFor(pointAt(base, proxy.origin));
                const key = yield* freshKey;
                const bytes = encoder.encode('committed at the provider, unknown to the caller');
                proxy.setRules([{ fault: { kind: 'drop-answer-after-commit' }, method: 'PUT' }]);
                const failure = yield* failureOf(
                  storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key }),
                );
                expect(Schema.is(ObjectStorageNetworkError)(failure)).toBe(true);
                // The caller cannot tell: the provider holds the object although the put failed.
                expect((yield* storage.stat(key)).byteSize).toBe(bytes.byteLength);
                yield* spaceSameKeyWrites;
                // A retry does not silently replace it; the stored object is judged by read-back.
                const retry = yield* failureOf(
                  storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key }),
                );
                expect(Schema.is(ObjectStorageObjectExists)(retry)).toBe(true);
                const verification = yield* verifyStoredMediaObject({
                  expected: { byteSize: bytes.byteLength, contentSha256: digestOf(bytes) },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                expect(verification.outcome).toBe('verified');
              }),
            ),
          ),
      );

      emulatorIt(
        'CONTROLLED FAULT: a hash mismatch of stored bytes is a mismatch, an unreachable provider is not',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy) =>
              Effect.gen(function* mismatch() {
                const base = yield* s3ProviderConfig(ctx);
                const storage = yield* storageFor(pointAt(base, proxy.origin));
                const key = yield* freshKey;
                const stored = encoder.encode('what the provider actually holds');
                yield* storage.put({ body: Stream.make(stored), contentType: 'text/plain', key });
                const declared = encoder.encode('what the asset was declared as');
                const wrongHash = yield* verifyStoredMediaObject({
                  expected: { byteSize: stored.byteLength, contentSha256: digestOf(declared) },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                expect(wrongHash.outcome).toBe('mismatch');
                proxy.setRules([{ fault: { code: 'InternalError', kind: 'status', status: 500 }, method: 'GET' }]);
                const outage = yield* verifyStoredMediaObject({
                  expected: { byteSize: stored.byteLength, contentSha256: digestOf(stored) },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                expect(outage.outcome).toBe('unverifiable');
              }),
            ),
          ),
      );

      emulatorIt('erases exactly one key: its object and unfinished uploads, never another key or its marker', (ctx) =>
        Effect.gen(function* eraseOneKey() {
          const base = yield* s3ProviderConfig(ctx);
          const storage = yield* storageFor(base);
          const identity = yield* freshIdentity;
          const key = deriveMediaStorageKey(identity);
          const marker = deriveMediaDisposalMarkerKey(identity);
          const other = yield* freshKey;
          // A key that starts with the erased one is returned by the prefix listings and must survive.
          const longer = `${key}-other`;
          yield* recordKey(key);
          yield* recordKey(marker);
          yield* recordKey(longer);
          const bytes = encoder.encode('content to be disposed');
          for (const stored of [key, marker, other]) {
            yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key: stored });
          }
          const objectAt = (name: string) => new URL(`${base.endpoint.origin}/${base.bucket}/${name}`);
          expect((yield* rawProviderRequest(base, 'PUT', objectAt(longer))).status).toBe(200);
          for (const name of [key, other]) {
            const started = yield* rawProviderRequest(base, 'POST', new URL(`${objectAt(name).href}?uploads`));
            expect(started.status).toBe(200);
          }

          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });

          expect(Schema.is(ObjectStorageObjectMissing)(yield* failureOf(storage.stat(key)))).toBe(true);
          expect(yield* unfinishedUploadKeys(base)).not.toContain(key);
          expect(yield* unfinishedUploadKeys(base)).toContain(other);
          expect((yield* storage.stat(other)).byteSize).toBe(bytes.byteLength);
          expect((yield* storage.stat(marker)).byteSize).toBe(bytes.byteLength);
          expect((yield* rawProviderRequest(base, 'GET', objectAt(longer))).status).toBe(200);
          // A repeat, and a key nothing was ever stored under, are erased too.
          expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
          expect(yield* storage.erase(yield* freshKey)).toStrictEqual({ kind: 'erased' });
        }),
      );

      emulatorIt(
        'CONTROLLED FAULT: an erase is erased only by proof, and a refusal or failure keeps the object',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy) =>
              Effect.gen(function* eraseFaults() {
                const base = yield* s3ProviderConfig(ctx);
                const storage = yield* storageFor(pointAt(base, proxy.origin));
                const key = yield* freshKey;
                const bytes = encoder.encode('content to be disposed');
                yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
                const stored = storedSize(storage, key);

                proxy.setRules([{ fault: { code: 'AccessDenied', kind: 'status', status: 403 }, method: 'DELETE' }]);
                expect(yield* storage.erase(key)).toStrictEqual({ kind: 'blocked' });
                expect(yield* stored).toBe(bytes.byteLength);

                proxy.setRules([{ fault: { code: 'InternalError', kind: 'status', status: 500 }, method: 'DELETE' }]);
                expect(Schema.is(ObjectStorageServerError)(yield* failureOf(storage.erase(key)))).toBe(true);
                expect(yield* stored).toBe(bytes.byteLength);

                // Never answered: it may still be carried out, so nothing definite is claimed.
                proxy.setRules([{ fault: { kind: 'reset-before' }, method: 'DELETE' }]);
                expect(yield* storage.erase(key)).toStrictEqual({ kind: 'indeterminate' });
                expect(yield* stored).toBe(bytes.byteLength);

                // The provider removed the object and its answer was lost: the read back is the proof.
                proxy.setRules([{ fault: { kind: 'drop-answer-after-commit' }, method: 'DELETE' }]);
                expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
                expect(proxy.injected()).toContainEqual({ fault: 'drop-answer-after-commit', method: 'DELETE' });

                yield* spaceSameKeyWrites;
                yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
                proxy.setRules([{ fault: { code: 'InternalError', kind: 'status', status: 500 }, method: 'HEAD' }]);
                expect(yield* storage.erase(key)).toStrictEqual({ kind: 'indeterminate' });
                // The retry settles it.
                expect(yield* storage.erase(key)).toStrictEqual({ kind: 'erased' });
              }),
            ),
          ),
      );

      emulatorIt(
        'CONTROLLED FAULT: a part upload that fails aborts the multipart upload and leaves nothing readable',
        (ctx) =>
          Effect.scoped(
            withProxy(ctx, (proxy) =>
              Effect.gen(function* partFault() {
                const base = yield* s3ProviderConfig(ctx);
                const storage: ObjectStorageService = yield* storageFor(pointAt(base, proxy.origin));
                const key = yield* freshKey;
                proxy.setRules([
                  {
                    fault: { code: 'InternalError', kind: 'status', status: 500 },
                    method: 'PUT',
                    pathIncludes: 'partNumber=2',
                  },
                ]);
                const failure = yield* failureOf(
                  storage.put({
                    body: patterned(12 * MIB, MIB),
                    byteSize: 12 * MIB,
                    contentType: 'application/octet-stream',
                    key,
                  }),
                );
                expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
                expect(Schema.is(ObjectStorageObjectMissing)(yield* failureOf(storage.stat(key)))).toBe(true);
                expect(yield* unfinishedUploadKeys(base)).not.toContain(key);
              }),
            ),
          ),
      );
    },
  );
}
