import { isDeepStrictEqual } from 'node:util';

import { sha256 } from '@noble/hashes/sha2.js';
import { NodeCrypto } from '@effect/platform-node';
import { DateTime, Effect, Layer, Option, Predicate, Redacted, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import type { Scope } from 'effect';
import { Hex } from 'effect/encoding';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';
import { expect, it } from 'effect-rstest';

import {
  observeContent,
  observeOutcome,
  observeOutcomes,
} from '../../../../scripts/integration/support/core-media-observations.mts';
import { ContentDigest } from '../../src/media/content-digest.ts';
import { TenantMediaAssetKeySchema } from '../../src/media/identity.ts';
import { ObjectStorage, ObjectStorageObjectMissing, ObjectStorageServerError } from '../../src/media/object-storage.ts';
import type { ObjectStorageFailure, ObjectStorageService } from '../../src/media/object-storage.ts';
import type { S3ObjectStorageConfigValue } from '../../src/media/s3-config.ts';
import { makeS3ObjectStorage, partSizeFor } from '../../src/media/s3-object-storage.ts';
import { EMPTY_PAYLOAD_SHA256, signS3Request } from '../../src/media/s3-signing.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaStorageKey } from '../../src/media/storage-key.ts';
import type { MediaStorageKey } from '../../src/media/storage-key.ts';
import { verifyStoredMediaObject } from '../../src/media/verification.ts';
import { loopbackOrigin, startS3FaultProxy } from '../support/s3-fault-proxy.ts';
import {
  S3ProviderUnderTest,
  pointAt,
  recordKey,
  s3EvidenceName,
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

/** The bytes a read answers, whole (these objects are small enough to hold). */
const bytesOf = <Failure>(body: Stream.Stream<Uint8Array, Failure>) =>
  Stream.runCollect(body).pipe(Effect.map((chunks) => new Uint8Array(Buffer.concat(chunks))));

/** A digest tally, as an evidence fingerprint. */
const fingerprint = (tally: { readonly byteSize: number; readonly contentSha256: string }) => ({
  byteSize: tally.byteSize,
  sha256: tally.contentSha256,
});

/** The tag of a failure, for the evidence record. */
const tagOf = <Failure>(failure: Failure) =>
  Predicate.hasProperty(failure, '_tag') ? String(failure._tag) : 'MISSING';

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

/** A duplicate single PUT also yields ObjectStorageObjectExists. Observe the actual parts and completion. */
const observeMultipart = (key: MediaStorageKey) => {
  const parts: number[] = [];
  const completions: boolean[] = [];
  let uploadId: string | undefined;
  const tap = HttpClient.tap(({ request, status, url }) =>
    Effect.sync(() => {
      const { pathname, searchParams } = new URL(url);
      const id = searchParams.get('uploadId');
      if (id === null || !pathname.endsWith(`/${key}`)) {
        return;
      }
      uploadId ??= id;
      if (request.method === 'PUT' && status === 200) {
        expect(id === uploadId).toBe(true);
        expect(searchParams.get('partNumber')).toBe(String(parts.length + 1));
        parts.push(Predicate.isTagged(request.body, 'Uint8Array') ? request.body.body.byteLength : 0);
      }
      if (request.method === 'POST') {
        completions.push(id === uploadId && request.headers['if-none-match'] === '*');
      }
    }),
  );
  return { completions, parts, tap };
};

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
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const bytes = encoder.encode('the bytes of one governed media asset');
          const stat = yield* storage.put({
            body: Stream.make(bytes),
            byteSize: bytes.byteLength,
            contentType: 'image/png',
            key,
          });
          observeOutcome(ctx, `stored size, ${on}`, bytes.byteLength, stat.byteSize);
          // An unversioned bucket reports no version id: the pin is the ETag of the stored object.
          observeOutcome(ctx, `pin is an ETag, ${on}`, true, /^etag:"[0-9a-f]{32}"$/u.test(stat.versionRef ?? ''));
          const statted = yield* storage.stat(key);
          observeOutcome(ctx, `stat size, ${on}`, bytes.byteLength, statted.byteSize);
          const expected = { byteSize: bytes.byteLength, versionRef: stat.versionRef };
          expect(statted).toStrictEqual(
            base.contentEtags === true ? { ...expected, identifiesContent: true } : expected,
          );
          const opened = yield* storage.get(key);
          observeOutcome(ctx, `read size, ${on}`, bytes.byteLength, opened.stat.byteSize);
          observeContent(ctx, `object read back, ${on}`, bytes, yield* bytesOf(opened.body));
        }),
      );

      emulatorIt(
        'pins two same-length objects with different bytes differently, and the read and the stat alike',
        (ctx) =>
          Effect.gen(function* pinsDifferentBytes() {
            const base = yield* s3ProviderConfig(ctx);
            const on = yield* s3EvidenceName;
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
            observeOutcome(
              ctx,
              `both objects have a pin, ${on}`,
              true,
              pins.every((pin) => pin !== undefined),
            );
            observeOutcome(ctx, `same length other bytes share a pin, ${on}`, false, pins[0] === pins[1]);
          }),
      );

      emulatorIt('sees an unfinished multipart upload (positive control for the abort assertions)', (ctx) =>
        Effect.gen(function* positiveControl() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const key = yield* freshKey;
          const url = new URL(`${base.endpoint.origin}/${base.bucket}/${key}?uploads`);
          const started = yield* rawProviderRequest(base, 'POST', url);
          observeOutcome(ctx, `multipart upload started, ${on}`, 200, started.status);
          const uploadId = /<UploadId>(?<id>[^<]+)<\/UploadId>/u.exec(yield* started.text)?.groups?.['id'] ?? '';
          observeOutcome(
            ctx,
            `unfinished upload is listed, ${on}`,
            true,
            (yield* unfinishedUploadKeys(base)).includes(key),
          );
          const abort = new URL(`${base.endpoint.origin}/${base.bucket}/${key}`);
          abort.searchParams.set('uploadId', uploadId);
          observeOutcome(
            ctx,
            `abort of the upload, ${on}`,
            204,
            (yield* rawProviderRequest(base, 'DELETE', abort)).status,
          );
          observeOutcome(
            ctx,
            `upload listed after abort, ${on}`,
            false,
            (yield* unfinishedUploadKeys(base)).includes(key),
          );
        }),
      );

      emulatorIt('stores an empty object', (ctx) =>
        Effect.gen(function* emptyObject() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const written = yield* storage.put({
            body: Stream.empty,
            byteSize: 0,
            contentType: 'application/octet-stream',
            key,
          });
          observeOutcome(ctx, `stored size of an empty object, ${on}`, 0, written.byteSize);
          const opened = yield* storage.get(key);
          observeOutcome(ctx, `read size of an empty object, ${on}`, 0, opened.stat.byteSize);
          observeContent(ctx, `empty object read back, ${on}`, new Uint8Array(0), yield* bytesOf(opened.body));
        }),
      );

      emulatorIt('answers a missing object with the provider-missing failure, never a Core absence', (ctx) =>
        Effect.gen(function* missing() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const stat = yield* failureOf(storage.stat(key));
          const get = yield* failureOf(storage.get(key));
          observeOutcome(ctx, `stat of a missing object, ${on}`, 'ObjectStorageObjectMissing', tagOf(stat));
          observeOutcome(ctx, `read of a missing object, ${on}`, 'ObjectStorageObjectMissing', tagOf(get));
        }),
      );

      emulatorIt('never overwrites an object that is already stored (create-only write)', (ctx) =>
        Effect.gen(function* createOnly() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const first = encoder.encode('first and confirmed');
          yield* storage.put({ body: Stream.make(first), byteSize: first.byteLength, contentType: 'text/plain', key });
          const second = encoder.encode('a later write that must not win');
          yield* spaceSameKeyWrites;
          const refused = yield* failureOf(
            storage.put({ body: Stream.make(second), byteSize: second.byteLength, contentType: 'text/plain', key }),
          );
          observeOutcome(ctx, `second write to the key, ${on}`, 'ObjectStorageObjectExists', tagOf(refused));
          const opened = yield* storage.get(key);
          observeContent(ctx, `object after the second write, ${on}`, first, yield* bytesOf(opened.body));
        }),
      );

      emulatorIt('never overwrites an object with a multipart write either', (ctx) =>
        Effect.gen(function* createOnlyMultipart() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const key = yield* freshKey;
          const partSize = partSizeFor(base.partSizeBytes);
          const size = partSize + MIB;
          const { completions, parts, tap } = observeMultipart(key);
          const storage = yield* storageFor(base).pipe(Effect.updateService(HttpClient.HttpClient, tap));
          const first = encoder.encode('first and confirmed');
          yield* storage.put({ body: Stream.make(first), byteSize: first.byteLength, contentType: 'text/plain', key });
          yield* spaceSameKeyWrites;
          const outcome = yield* storage
            .put({ body: patterned(size, MIB), byteSize: size, contentType: 'text/plain', key })
            .pipe(Effect.match({ onFailure: tagOf, onSuccess: () => 'STORED' }));
          observeOutcomes(ctx, `accepted part sizes in bytes, ${on}`, [partSize, MIB], parts);
          observeOutcomes(ctx, `conditional multipart completion, ${on}`, [true], completions);
          observeOutcome(ctx, `multipart write to a stored key, ${on}`, 'ObjectStorageObjectExists', outcome);
          observeContent(
            ctx,
            `object after the multipart write, ${on}`,
            first,
            yield* bytesOf((yield* storage.get(key)).body),
          );
          observeOutcome(
            ctx,
            `upload left unfinished, ${on}`,
            false,
            (yield* unfinishedUploadKeys(base)).includes(key),
          );
        }),
      );

      emulatorIt('streams a multi-part object in bounded parts and reads it back identically', (ctx) =>
        Effect.gen(function* multipart() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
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
          observeOutcome(ctx, `multipart stored size, ${on}`, size, stat.byteSize);
          const statted = yield* storage.stat(key);
          observeOutcome(ctx, `multipart stat size, ${on}`, size, statted.byteSize);
          const opened = yield* storage.get(key);
          const sent = yield* bytesOf(patterned(size, 3 * MIB + 5));
          const read = yield* bytesOf(opened.body);
          observeContent(ctx, `multipart object read back, ${on}`, sent, read);
          expect(fingerprint(yield* tallyOf(Stream.make(read)))).toStrictEqual(fingerprint(expected));
          // A multipart ETag (the hash of the part hashes, with its part count) is one pin for the read and the stat.
          observeOutcome(
            ctx,
            `pin is a multipart ETag, ${on}`,
            true,
            /^etag:"[0-9a-f]{32}-\d+"$/u.test(statted.versionRef ?? ''),
          );
          observeOutcome(ctx, `read and stat give one pin, ${on}`, true, opened.stat.versionRef === statted.versionRef);
        }),
      );

      emulatorIt(
        'does not create an empty trailing part when the object is an exact multiple of the part size',
        (ctx) =>
          Effect.gen(function* exactParts() {
            const base = yield* s3ProviderConfig(ctx);
            const on = yield* s3EvidenceName;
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
            const read = yield* bytesOf((yield* storage.get(key)).body);
            observeContent(ctx, `exact multiple of the part size, ${on}`, yield* bytesOf(patterned(size, MIB)), read);
            expect(fingerprint(yield* tallyOf(Stream.make(read)))).toStrictEqual(fingerprint(expected));
          }),
      );

      emulatorIt('leaves nothing readable and no unfinished upload when the body fails after a part was sent', (ctx) =>
        Effect.gen(function* failingBody() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const body = Stream.concat(patterned(7 * MIB, MIB), Stream.fail('the request body broke' as const));
          const failure = yield* Effect.flip(
            storage.put({ body, byteSize: 9 * MIB, contentType: 'application/octet-stream', key }),
          );
          observeOutcome(ctx, `body failure reaches the caller, ${on}`, true, failure === 'the request body broke');
          observeOutcome(
            ctx,
            `object after a broken body, ${on}`,
            'ObjectStorageObjectMissing',
            tagOf(yield* failureOf(storage.stat(key))),
          );
          observeOutcome(
            ctx,
            `upload left unfinished, ${on}`,
            false,
            (yield* unfinishedUploadKeys(base)).includes(key),
          );
        }),
      );

      emulatorIt('never sends a single request when the body fails inside the first part', (ctx) =>
        Effect.gen(function* failingSmallBody() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const body = Stream.concat(Stream.make(encoder.encode('partial')), Stream.fail('broken' as const));
          const failure = yield* Effect.flip(storage.put({ body, contentType: 'text/plain', key }));
          observeOutcome(
            ctx,
            `body failure in the first part, ${on}`,
            'broken',
            failure === 'broken' ? failure : tagOf(failure),
          );
          observeOutcome(
            ctx,
            `object after that failure, ${on}`,
            'ObjectStorageObjectMissing',
            tagOf(yield* failureOf(storage.stat(key))),
          );
        }),
      );

      emulatorIt('does not ask the provider to verify a whole-object SHA-256', (ctx) =>
        Effect.gen(function* checksum() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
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
          observeOutcome(
            ctx,
            `whole object SHA-256 check asked, ${on}`,
            'ObjectStorageChecksumUnsupported',
            tagOf(failure),
          );
        }),
      );

      emulatorIt('maps a refused credential to a typed unavailable failure that never carries the credential', (ctx) =>
        Effect.gen(function* badCredential() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const secret = 'not-the-real-secret-value';
          const storage = yield* storageFor({ ...base, secretAccessKey: Redacted.make(secret) });
          const failure = yield* failureOf(storage.get(yield* freshKey));
          observeOutcome(ctx, `read with a refused credential, ${on}`, 'ObjectStorageServerError', tagOf(failure));
          const text = jsonText(failure);
          observeOutcomes(
            ctx,
            `failure names the secret, the key id, the bucket or the host, ${on}`,
            [false, false, false, false],
            [secret, Redacted.value(base.accessKeyId), base.bucket, base.endpoint.host].map((value) =>
              text.includes(value),
            ),
          );
        }),
      );

      emulatorIt('maps a missing bucket on a write to an unavailable failure, not a missing object', (ctx) =>
        Effect.gen(function* missingBucket() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor({
            ...base,
            bucket: `${base.bucket}-absent-${(yield* nextUuid).slice(0, 4)}`,
          });
          const bytes = encoder.encode('x');
          const failure = yield* failureOf(
            storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key: yield* freshKey }),
          );
          observeOutcome(ctx, `write to a missing bucket, ${on}`, 'ObjectStorageServerError', tagOf(failure));
        }),
      );

      emulatorIt('maps a connection that nothing listens on to a network failure', (ctx) =>
        Effect.gen(function* outage() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(pointAt(base, loopbackOrigin(1)));
          const failure = yield* failureOf(storage.stat(yield* freshKey));
          observeOutcome(ctx, `nothing listens, ${on}`, 'ObjectStorageNetworkError', tagOf(failure));
        }),
      );

      emulatorIt('does not hand bytes to a caller that only knows the object key (the provider is private)', (ctx) =>
        Effect.gen(function* anonymous() {
          const base = yield* s3ProviderConfig(ctx);
          const on = yield* s3EvidenceName;
          const storage = yield* storageFor(base);
          const key = yield* freshKey;
          const bytes = encoder.encode('private bytes');
          yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
          const { bucket, endpoint } = base;
          const anonymousRead = yield* (yield* HttpClient.HttpClient).execute(
            HttpClientRequest.get(`${endpoint.origin}/${bucket}/${key}`),
          );
          const { anonymousStatuses } = yield* S3ProviderUnderTest;
          observeOutcome(
            ctx,
            `read without credentials got ${anonymousRead.status}, refused, ${on}`,
            true,
            anonymousStatuses.includes(anonymousRead.status),
          );
          // The port exposes no URL, no signing and no listing: a credential holder behind it cannot mint one either.
          observeOutcomes(
            ctx,
            `members of the storage port, ${on}`,
            [
              ...(base.conditionalCreate === 'supported' ? ['conditionalCreate'] : []),
              'erase',
              'get',
              'holds',
              'maximumObjectBytes',
              'providerId',
              'put',
              'stat',
            ].toSorted(),
            Object.keys(storage).toSorted(),
          );
        }),
      );

      /* ---------------- CONTROLLED FAULT INJECTION through a real HTTP proxy to the emulator ---------------- */

      emulatorIt('CONTROLLED FAULT: a provider 503 on a write is an unavailable failure and nothing is stored', (ctx) =>
        Effect.scoped(
          withProxy(ctx, (proxy) =>
            Effect.gen(function* serverFault() {
              const base = yield* s3ProviderConfig(ctx);
              const on = yield* s3EvidenceName;
              const storage = yield* storageFor(pointAt(base, proxy.origin));
              const key = yield* freshKey;
              proxy.setRules([{ fault: { code: 'ServiceUnavailable', kind: 'status', status: 503 }, method: 'PUT' }]);
              const bytes = encoder.encode('bytes');
              const failure = yield* failureOf(
                storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key }),
              );
              observeOutcome(ctx, `write under an injected 503, ${on}`, 'ObjectStorageServerError', tagOf(failure));
              observeOutcome(
                ctx,
                `only the 503 was injected, ${on}`,
                true,
                isDeepStrictEqual(proxy.injected(), [{ fault: 'status-503-ServiceUnavailable', method: 'PUT' }]),
              );
              expect(proxy.injected()).toStrictEqual([{ fault: 'status-503-ServiceUnavailable', method: 'PUT' }]);
              observeOutcome(
                ctx,
                `object after the 503, ${on}`,
                'ObjectStorageObjectMissing',
                tagOf(yield* failureOf(storage.stat(key))),
              );
              // The same adapter reconnects once the fault is spent.
              yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
              observeOutcome(
                ctx,
                `size once the fault is spent, ${on}`,
                bytes.byteLength,
                (yield* storage.stat(key)).byteSize,
              );
            }),
          ),
        ),
      );

      emulatorIt('CONTROLLED FAULT: a reset connection is a network failure and the next request succeeds', (ctx) =>
        Effect.scoped(
          withProxy(ctx, (proxy) =>
            Effect.gen(function* resetFault() {
              const base = yield* s3ProviderConfig(ctx);
              const on = yield* s3EvidenceName;
              const storage = yield* storageFor(pointAt(base, proxy.origin));
              const key = yield* freshKey;
              const bytes = encoder.encode('bytes');
              yield* storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key });
              proxy.setRules([{ fault: { kind: 'reset-before' }, method: 'HEAD' }]);
              const failure = yield* failureOf(storage.stat(key));
              observeOutcome(ctx, `stat under a reset, ${on}`, 'ObjectStorageNetworkError', tagOf(failure));
              observeOutcome(ctx, `stat after the reset, ${on}`, bytes.byteLength, (yield* storage.stat(key)).byteSize);
            }),
          ),
        ),
      );

      emulatorIt('CONTROLLED FAULT: a hung provider times out only when the deployment configures a timeout', (ctx) =>
        Effect.scoped(
          withProxy(ctx, (proxy) =>
            Effect.gen(function* hangFault() {
              const base = yield* s3ProviderConfig(ctx);
              const on = yield* s3EvidenceName;
              const storage = yield* storageFor({
                ...pointAt(base, proxy.origin),
                requestTimeoutMillis: Option.some(250),
              });
              proxy.setRules([{ fault: { kind: 'hang' }, method: 'HEAD' }]);
              const failure = yield* failureOf(storage.stat(yield* freshKey));
              observeOutcome(ctx, `stat of a hung provider, ${on}`, 'ObjectStorageTimeout', tagOf(failure));
              observeOutcome(
                ctx,
                `only the hang was injected, ${on}`,
                true,
                isDeepStrictEqual(proxy.injected(), [{ fault: 'hang', method: 'HEAD' }]),
              );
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
                const on = yield* s3EvidenceName;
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
                observeOutcome(ctx, `read cut in the middle, ${on}`, 'ObjectStorageNetworkError', tagOf(failure));
                // Read-back verification must report this as unverifiable, not as a mismatch of the stored object.
                proxy.setRules([{ fault: { after: MIB, kind: 'truncate-body' }, method: 'GET' }]);
                const verification = yield* verifyStoredMediaObject({
                  expected: { byteSize: size },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                observeOutcome(ctx, `verification of a cut read, ${on}`, 'unverifiable', verification.outcome);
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
                const on = yield* s3EvidenceName;
                const storage = yield* storageFor(pointAt(base, proxy.origin));
                const key = yield* freshKey;
                const bytes = encoder.encode('committed at the provider, unknown to the caller');
                proxy.setRules([{ fault: { kind: 'drop-answer-after-commit' }, method: 'PUT' }]);
                const failure = yield* failureOf(
                  storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key }),
                );
                observeOutcome(ctx, `uncertain write, ${on}`, 'ObjectStorageNetworkError', tagOf(failure));
                // The caller cannot tell: the provider holds the object although the put failed.
                observeOutcome(
                  ctx,
                  `size held after the lost answer, ${on}`,
                  bytes.byteLength,
                  (yield* storage.stat(key)).byteSize,
                );
                yield* spaceSameKeyWrites;
                // A retry does not silently replace it; the stored object is judged by read-back.
                const retry = yield* failureOf(
                  storage.put({ body: Stream.make(bytes), contentType: 'text/plain', key }),
                );
                observeOutcome(ctx, `retry of the uncertain write, ${on}`, 'ObjectStorageObjectExists', tagOf(retry));
                const verification = yield* verifyStoredMediaObject({
                  expected: { byteSize: bytes.byteLength, contentSha256: digestOf(bytes) },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                observeOutcome(ctx, `read back of the uncertain write, ${on}`, 'verified', verification.outcome);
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
                const on = yield* s3EvidenceName;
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
                observeOutcome(ctx, `SHA-256 mismatch of stored bytes, ${on}`, 'mismatch', wrongHash.outcome);
                proxy.setRules([{ fault: { code: 'InternalError', kind: 'status', status: 500 }, method: 'GET' }]);
                const outage = yield* verifyStoredMediaObject({
                  expected: { byteSize: stored.byteLength, contentSha256: digestOf(stored) },
                  storageKey: key,
                  storageProvider: storage.providerId,
                }).pipe(Effect.provideService(ObjectStorage, storage));
                observeOutcome(ctx, `verification under an injected 500, ${on}`, 'unverifiable', outage.outcome);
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

          observeOutcome(ctx, 'erase', 'erased', (yield* storage.erase(key)).kind);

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
                observeOutcome(ctx, 'refused erase', 'blocked', (yield* storage.erase(key)).kind);
                expect(yield* stored).toBe(bytes.byteLength);

                proxy.setRules([{ fault: { code: 'InternalError', kind: 'status', status: 500 }, method: 'DELETE' }]);
                expect(Schema.is(ObjectStorageServerError)(yield* failureOf(storage.erase(key)))).toBe(true);
                expect(yield* stored).toBe(bytes.byteLength);

                // Never answered: it may still be carried out, so nothing definite is claimed.
                proxy.setRules([{ fault: { kind: 'reset-before' }, method: 'DELETE' }]);
                observeOutcome(ctx, 'unanswered erase', 'indeterminate', (yield* storage.erase(key)).kind);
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
                const on = yield* s3EvidenceName;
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
                observeOutcome(
                  ctx,
                  `second part under an injected 500, ${on}`,
                  'ObjectStorageServerError',
                  tagOf(failure),
                );
                observeOutcome(
                  ctx,
                  `object after the failed part, ${on}`,
                  'ObjectStorageObjectMissing',
                  tagOf(yield* failureOf(storage.stat(key))),
                );
                observeOutcome(
                  ctx,
                  `upload left unfinished, ${on}`,
                  false,
                  (yield* unfinishedUploadKeys(base)).includes(key),
                );
              }),
            ),
          ),
      );
    },
  );
}
