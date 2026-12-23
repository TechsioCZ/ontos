import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { Effect, Schema, Stream } from 'effect';
import { isDeepStrictEqual } from 'node:util';
import { expect, it } from 'effect-rstest';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  digestOf,
  downloadOf,
  failureCodeOf,
  failureTagOf,
  metadataOf,
  patternBytes,
  putBytes,
  requireFaultInjection,
  reserve,
  reservationPayload,
  rowOf,
  rowsOf,
  textOf,
} from '../support/core-media-e2e-steps.ts';
import {
  observeContent,
  observeOutcome,
  observeFields,
} from '../../../../scripts/integration/support/core-media-observations.mts';
import { deriveMediaStorageKey } from '../../../../packages/core-runtime/src/media/storage-key.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (#1446, rows 1-3 of the #1428 minimal acceptance).
 *
 *  - Shell: the production BFF runtime on a real loopback HTTP server (`PUT .../bytes`, `GET .../content`, the metadata
 *    read). The signed-in person is a header-named seeded principal (the one authentication substitute).
 *  - Core: the governed Action runtime over the same PostgreSQL and the real access gate (reserve).
 *  - PostgreSQL: a database cloned per case. SpiceDB: the integration engine, grants made by the real stage install
 *    and the real people commands. Object store: the real S3 adapter on an S3-compatible EMULATOR (MinIO), NOT R2.
 * Faults here are CONTROLLED FAULT INJECTION (the proxy in core-runtime tests/support); everything else is live.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const ReportedIdentitySchema = Schema.Struct({ byteSize: Schema.Int, contentSha256: Schema.String });

const uploaderCapabilities = [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm];
const readerCapabilities = [MEDIA_CAPABILITIES.metadata, MEDIA_CAPABILITIES.download];

const person = (world: MediaE2eWorld, name: string): E2eActor => {
  const actor = world.people.get(name);
  if (actor === undefined) {
    throw new Error(`The world has no ${name}`);
  }
  return actor;
};

const storedBytes = (world: MediaE2eWorld, mediaAssetId: string) =>
  Effect.gen(function* storedBytesEffect() {
    const object = yield* world.storage.get(deriveMediaStorageKey({ mediaAssetId, tenantId: world.tenantId }));
    const chunks = yield* Stream.runCollect(object.body);
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const joined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return joined;
  }).pipe(Effect.orDie);

const identityOf = (response: { readonly json: unknown; readonly status: number }) => response.json;

/** The sealed content a byte PUT answer states, as observed. */
const sealedIn = (response: { readonly bytes: Uint8Array }) => {
  const { byteSize, contentSha256 } = Schema.decodeUnknownSync(Schema.fromJsonString(ReportedIdentitySchema))(
    textOf(response.bytes),
  );
  return { byteSize, sha256: contentSha256 };
};

const rowStateOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row?.processing_status ?? 'MISSING'));

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: stored bytes, identity and retry (rows 1-3)',
  (suite) => {
    suite.effect(
      'row 2: an authorized download returns the very bytes that were stored, and the documented size and SHA-256',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* happyPath() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              // Several chunks and not a multiple of any block size, so a truncated or shifted stream cannot match.
              const bytes = patternBytes(1_572_869);

              const reservation = yield* reserve(world, uploader, bytes, { idempotencyKey: 'happy-1' });
              const id = reservation.mediaAssetRef.resourceId;
              observeOutcome(ctx, 'reservation state', 'uploaded', reservation.processingStatus);
              // A reservation is not a success: the row exists, nothing is usable yet.
              observeOutcome(ctx, 'row after reserve', 'uploaded', yield* rowStateOf(world, id));
              const reserved = yield* metadataOf(edge, reader, id);
              observeOutcome(ctx, 'metadata before the bytes are stored', 200, reserved.status);
              observeFields(
                ctx,
                'metadata before the bytes are stored',
                { contentVerified: false, processingStatus: 'uploaded' },
                reserved.json,
              );
              expect(reserved.json).toMatchObject({
                contentVerified: false,
                processingStatus: 'uploaded',
              });
              observeOutcome(
                ctx,
                'download before the bytes are stored',
                409,
                (yield* downloadOf(edge, reader, id)).status,
              );

              const put = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'byte upload', 200, put.status);
              observeContent(ctx, 'identity answered by the byte upload', bytes, sealedIn(put));
              observeFields(ctx, 'byte upload answer', { processingStatus: 'ready' }, JSON.parse(textOf(put.bytes)));
              expect(JSON.parse(textOf(put.bytes))).toEqual({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                mediaAssetRef: reservation.mediaAssetRef,
                processingStatus: 'ready',
              });

              // A different authorized client reads the verified metadata and downloads the same bytes.
              const metadata = yield* metadataOf(edge, reader, id);
              observeOutcome(ctx, 'verified metadata', 200, metadata.status);
              observeFields(
                ctx,
                'verified metadata',
                { contentVerified: true, processingStatus: 'ready' },
                metadata.json,
              );
              expect(metadata.json).toMatchObject({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                contentVerified: true,
                displayFilename: 'Brochure.pdf',
                processingStatus: 'ready',
              });
              const reported = yield* Schema.decodeUnknownEffect(ReportedIdentitySchema)(metadata.json);
              observeContent(ctx, 'identity reported by the metadata read', bytes, {
                byteSize: reported.byteSize,
                sha256: reported.contentSha256,
              });
              // No storage internal is ever public: no provider, key, version reference, credential or URL.
              observeOutcome(
                ctx,
                'metadata names a storage internal',
                false,
                /storage|provider|s3:|core-media\/v1|credential|http/iu.test(textOf(metadata.bytes)),
              );
              const download = yield* downloadOf(edge, reader, id);
              observeOutcome(ctx, 'authorized download', 200, download.status);
              observeContent(ctx, 'authorized download', bytes, download.bytes);
              observeOutcome(
                ctx,
                'download forbids storing',
                true,
                download.headers.get('cache-control')?.includes('no-store') ?? false,
              );
              // The bytes come from the governed route itself: no redirect, no provider header, no reusable address.
              for (const name of ['location', 'etag', 'x-amz-request-id', 'x-amz-version-id', 'server']) {
                observeOutcome(ctx, `download carries the ${name} header`, false, download.headers.get(name) !== null);
              }
              // The object the provider holds is the same bytes (observed straight at the emulator).
              observeContent(ctx, 'object held by the provider', bytes, yield* storedBytes(world, id));
              const row = yield* rowOf(world, id);
              observeContent(ctx, 'identity recorded on the asset row', bytes, {
                byteSize: Number(row?.byte_size),
                sha256: row?.content_sha256 ?? '',
              });
              observeOutcome(ctx, 'row after the download', 'ready', row?.processing_status ?? 'MISSING');
            }),
          ),
        ),
    );

    suite.effect(
      'row 1: two files with the same name and the same bytes are two assets and nothing merges by name',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* sameName() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('photo bytes');

              const first = yield* reserve(world, uploader, bytes, {
                displayFilename: 'photo.png',
                idempotencyKey: 'same-name-a',
                originalFilename: 'photo.png',
              });
              const a = first.mediaAssetRef.resourceId;
              observeOutcome(ctx, 'first upload', 200, (yield* putBytes(edge, uploader, a, bytes)).status);
              const before = yield* metadataOf(edge, reader, a);

              // An independent upload of the same name and the same bytes is a new asset, whatever the hash says.
              const second = yield* reserve(world, uploader, bytes, {
                displayFilename: 'photo.png',
                idempotencyKey: 'same-name-b',
                originalFilename: 'photo.png',
              });
              const b = second.mediaAssetRef.resourceId;
              observeOutcome(ctx, 'same file again is another asset', true, b !== a);
              observeOutcome(ctx, 'second upload', 200, (yield* putBytes(edge, uploader, b, bytes)).status);

              expect((yield* rowsOf(world)).map((row) => row.media_asset_id).toSorted()).toEqual([a, b].toSorted());
              const rows = yield* rowsOf(world);
              observeOutcome(ctx, 'asset rows of two same files', 2, rows.length);
              observeOutcome(
                ctx,
                'storage keys of two same files',
                2,
                new Set(rows.map((row) => row.storage_key)).size,
              );
              // A is untouched by B: the same metadata and the same bytes.
              const after = identityOf(yield* metadataOf(edge, reader, a));
              observeOutcome(ctx, 'first metadata unchanged', true, isDeepStrictEqual(after, identityOf(before)));
              expect(after).toEqual(identityOf(before));
              observeContent(ctx, 'first of two same files', bytes, (yield* downloadOf(edge, reader, a)).bytes);
              observeContent(ctx, 'second of two same files', bytes, (yield* downloadOf(edge, reader, b)).bytes);
            }),
          ),
        ),
    );

    suite.effect(
      'row 3: repeating the same attempt does not double the effect; a conflicting repeat and a replayed byte hop are refused',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* retry() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('retried once');

              const first = yield* reserve(world, uploader, bytes, { idempotencyKey: 'retry-1' });
              const id = first.mediaAssetRef.resourceId;
              // The same operation again: not a second asset (the governed runtime answers the committed one).
              observeOutcome(
                ctx,
                'same reservation again',
                'action_already_committed',
                yield* failureCodeOf(reserve(world, uploader, bytes, { idempotencyKey: 'retry-1' })),
              );
              observeOutcome(ctx, 'asset rows after the repeat', 1, (yield* rowsOf(world)).length);
              // The same key with another request is a conflict, never a silent swap of the payload.
              observeOutcome(
                ctx,
                'same key for another request',
                'ActionRequestHashConflict',
                yield* failureTagOf(reserve(world, uploader, bytesOf('another file'), { idempotencyKey: 'retry-1' })),
              );
              observeOutcome(ctx, 'asset rows after the conflict', 1, (yield* rowsOf(world)).length);

              observeOutcome(ctx, 'byte upload', 200, (yield* putBytes(edge, uploader, id, bytes)).status);
              const sealedAt = (yield* rowOf(world, id))?.sealed_at;
              observeOutcome(ctx, 'asset is sealed', true, sealedAt !== undefined && sealedAt !== null);
              // The same PUT again after success: the same identity, no second confirmation, nothing rewritten.
              const replay = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'identical byte replay', 200, replay.status);
              observeContent(ctx, 'identity answered to the replay', bytes, sealedIn(replay));
              observeFields(ctx, 'replay answer', { processingStatus: 'ready' }, JSON.parse(textOf(replay.bytes)));
              expect(JSON.parse(textOf(replay.bytes))).toMatchObject({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                processingStatus: 'ready',
              });
              const sealedAfterReplay = (yield* rowOf(world, id))?.sealed_at;
              observeOutcome(ctx, 'seal unchanged by the replay', true, isDeepStrictEqual(sealedAfterReplay, sealedAt));
              observeOutcome(ctx, 'asset rows after the replay', 1, (yield* rowsOf(world)).length);
              // Other bytes for the already confirmed asset are a conflict, and the asset keeps its own.
              const other = yield* putBytes(edge, uploader, id, bytesOf('not the same!'));
              observeOutcome(ctx, 'other bytes for the confirmed asset', 409, other.status);
              observeContent(
                ctx,
                'download after the refused bytes',
                bytes,
                (yield* downloadOf(edge, reader, id)).bytes,
              );
              const kept = yield* rowOf(world, id);
              observeContent(ctx, 'identity kept on the asset row', bytes, {
                byteSize: Number(kept?.byte_size),
                sha256: kept?.content_sha256 ?? '',
              });
              expect(reservationPayload(bytes).declaredContentSha256).toBe(kept?.content_sha256);
            }),
          ),
        ),
    );

    suite.effect(
      'row 3: when the provider answer is lost after the write, the edge reads the stored bytes back and completes the one asset as the original intent (CONTROLLED FAULT INJECTION)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* reconciled() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const proxy = (yield* requireFaultInjection(ctx, world)).faults;
              const edge = yield* world.shell;
              const bytes = patternBytes(70_001);
              const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'lost-answer-1' })).mediaAssetRef
                .resourceId;

              // The provider commits the object but its answer never reaches Core.
              proxy.setRules([{ fault: { kind: 'drop-answer-after-commit' }, method: 'PUT' }]);
              const answered = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(
                ctx,
                'the provider answer was dropped',
                true,
                proxy.injected().some(({ fault }) => fault === 'drop-answer-after-commit'),
              );
              proxy.setRules([]);
              // Success only because the stored bytes were read back and proved to be the declared ones: one asset.
              observeOutcome(ctx, 'write with lost provider answer', 200, answered.status);
              observeOutcome(ctx, 'asset rows after the lost answer', 1, (yield* rowsOf(world)).length);
              observeOutcome(ctx, 'row after the read back', 'ready', yield* rowStateOf(world, id));
              observeContent(ctx, 'download after the read back', bytes, (yield* downloadOf(edge, reader, id)).bytes);
            }),
          ),
        ),
    );

    suite.effect(
      'row 3: an outcome that stays uncertain is never reported as success, and the retry of the same attempt completes the one asset (CONTROLLED FAULT INJECTION: answer lost and read-back unreachable)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* uncertain() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const proxy = (yield* requireFaultInjection(ctx, world)).faults;
              const edge = yield* world.shell;
              const bytes = patternBytes(70_001);
              const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'uncertain-1' })).mediaAssetRef
                .resourceId;

              // The provider commits the object, its answer is lost, and the provider cannot be asked afterwards.
              proxy.setRules([
                { fault: { kind: 'drop-answer-after-commit' }, method: 'PUT' },
                { fault: { kind: 'reset-before' }, method: 'GET', times: 50 },
                { fault: { kind: 'reset-before' }, method: 'HEAD', times: 50 },
              ]);
              const lost = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'the provider could not be asked afterwards', true, proxy.injected().length > 1);
              // Never a success: a typed, retryable non-success, and the asset is not usable.
              observeOutcome(ctx, 'uncertain write', 503, lost.status);
              observeOutcome(
                ctx,
                'uncertain answer claims ready content or storage',
                false,
                /ready|contentSha256|storage|s3:/u.test(textOf(lost.bytes)),
              );
              observeOutcome(ctx, 'row after the uncertain write', 'uploaded', yield* rowStateOf(world, id));
              proxy.setRules([]);
              observeOutcome(ctx, 'download while uncertain', 409, (yield* downloadOf(edge, reader, id)).status);

              // A client that no longer holds the bytes cannot finish the attempt by sending nothing: an empty body is
              // not the declared identity, so there is no confirm-without-bytes route and none is needed here.
              const withoutBytes = yield* putBytes(edge, uploader, id, new Uint8Array(0));
              observeOutcome(ctx, 'retry without the bytes', 409, withoutBytes.status);
              observeOutcome(ctx, 'row after the empty retry', 'uploaded', yield* rowStateOf(world, id));

              // The retry of the same attempt checks the stored bytes against the original intent and completes the
              // same asset: still exactly one.
              const retried = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'retry of the same attempt', 200, retried.status);
              observeOutcome(ctx, 'asset rows after the retry', 1, (yield* rowsOf(world)).length);
              observeOutcome(ctx, 'row after the retry', 'ready', yield* rowStateOf(world, id));
              observeContent(ctx, 'download after the retry', bytes, (yield* downloadOf(edge, reader, id)).bytes);
            }),
          ),
        ),
    );
  },
);
