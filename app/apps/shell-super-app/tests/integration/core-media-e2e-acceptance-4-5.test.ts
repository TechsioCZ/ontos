import { isDeepStrictEqual } from 'node:util';

import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  currentOf,
  digestOf,
  downloadOf,
  failureCodeOf,
  failureTagOf,
  metadataOf,
  needed,
  parseJson,
  patternBytes,
  putBytes,
  refOf,
  renameAs,
  renameOverHttp,
  requireFaultInjection,
  reserve,
  reserveOverHttp,
  rowOf,
  rowsOf,
  textOf,
  untilStatus,
} from '../support/core-media-e2e-steps.ts';
import {
  observeContent,
  observeOutcome,
  observeOutcomes,
} from '../../../../scripts/integration/support/core-media-observations.mts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (#1446, rows 4-5 of the #1428 minimal acceptance): the
 * production Shell on loopback, the real Core Action runtime, a cloned PostgreSQL, the integration SpiceDB (grants and
 * revocations are the real people commands) and the real S3 adapter on an S3-compatible EMULATOR (MinIO, NOT R2).
 * Authentication is the one substitute (a header names the seeded principal). The engine partition is CONTROLLED FAULT
 * INJECTION (a TCP relay in front of the engine); every other refusal is the engine's own answer.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const uploaderCapabilities = [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm];
const readerCapabilities = [MEDIA_CAPABILITIES.metadata, MEDIA_CAPABILITIES.download];

const person = (world: MediaE2eWorld, name: string): E2eActor => {
  const actor = world.people.get(name);
  if (actor === undefined) {
    throw new Error(`The world has no ${name}`);
  }
  return actor;
};

const problemOf = (response: { readonly bytes: Uint8Array }) => {
  const body = parseJson(response.bytes);
  return Predicate.hasProperty(body, '_tag') ? String(body._tag) : 'none';
};

const rowStateOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row?.processing_status ?? 'MISSING'));

/** Whether the row is read back exactly as it was. */
const rowUnchanged = (world: MediaE2eWorld, mediaAssetId: string, before: Effect.Success<ReturnType<typeof rowOf>>) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row !== undefined && isDeepStrictEqual(row, before)));

const SealedAnswerSchema = Schema.Struct({ byteSize: Schema.Int, contentSha256: Schema.String });
/** The sealed content a metadata answer states, as observed. */
const sealedIn = (answer: typeof Schema.Json.Type) => {
  const { byteSize, contentSha256 } = Schema.decodeUnknownSync(SealedAnswerSchema)(answer);
  return { byteSize, sha256: contentSha256 };
};

/** One ready asset uploaded by the uploader, the person-level fixture every refusal below is about. */
const readyAsset = Effect.fn('CoreMediaE2e.readyAsset')(function* readyAsset(
  world: MediaE2eWorld,
  edge: ShellEdge,
  bytes: Uint8Array<ArrayBuffer>,
  key: string,
) {
  const uploader = person(world, 'uploader');
  const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: key })).mediaAssetRef.resourceId;
  expect((yield* putBytes(edge, uploader, id, bytes)).status).toBe(200);
  return id;
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: authorization, tenants and the earlier asset (rows 4-5)',
  (suite) => {
    suite.effect(
      'row 4: DENIED, metadata-only and a foreign tenant keep both the metadata and the bytes back, through the real gate',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* denied() {
              const uploader = person(world, 'uploader');
              const metadataOnly = person(world, 'metadataOnly');
              const downloader = person(world, 'downloader');
              const outsider = person(world, 'outsider');
              const foreignOwner = yield* needed(world.foreign.get('owner'), 'foreign owner');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(metadataOnly, [MEDIA_CAPABILITIES.metadata]);
              yield* world.grant(downloader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('only the entitled may read this');
              const id = yield* readyAsset(world, edge, bytes, 'denied-1');

              // Entitled: both. Metadata-only: the facts but never the bytes. A member with no role: neither.
              observeOutcome(ctx, 'metadata, entitled', 200, (yield* metadataOf(edge, downloader, id)).status);
              observeContent(ctx, 'download, entitled', bytes, (yield* downloadOf(edge, downloader, id)).bytes);
              observeOutcome(ctx, 'metadata, metadata-only', 200, (yield* metadataOf(edge, metadataOnly, id)).status);
              const withheld = yield* downloadOf(edge, metadataOnly, id);
              observeOutcome(ctx, 'download, metadata-only', 403, withheld.status);
              observeOutcome(ctx, 'refused download is a short answer', true, withheld.bytes.byteLength < 2048);
              observeOutcome(
                ctx,
                'refused download names the SHA-256',
                false,
                textOf(withheld.bytes).includes(digestOf(bytes)),
              );
              observeOutcome(
                ctx,
                'metadata, member without a role',
                403,
                (yield* metadataOf(edge, outsider, id)).status,
              );
              observeOutcome(
                ctx,
                'download, member without a role',
                403,
                (yield* downloadOf(edge, outsider, id)).status,
              );

              // A foreign tenant, even with full access in its own tenant, learns nothing of the asset: the answer
              // is the one an id that never existed gets.
              const unknownId = '8d0e5b0e-2c61-4f43-a5a3-5f7b3c0d9a11';
              const foreignMetadata = yield* metadataOf(edge, foreignOwner, id);
              const unknownMetadata = yield* metadataOf(edge, foreignOwner, unknownId);
              observeOutcome(ctx, 'metadata, foreign tenant', 404, foreignMetadata.status);
              observeOutcome(ctx, 'metadata, foreign tenant, unknown id', 404, unknownMetadata.status);
              const foreignDownload = yield* downloadOf(edge, foreignOwner, id);
              const unknownDownload = yield* downloadOf(edge, foreignOwner, unknownId);
              observeOutcome(ctx, 'download, foreign tenant', 404, foreignDownload.status);
              observeOutcome(
                ctx,
                'foreign download answers like an unknown id',
                true,
                problemOf(foreignDownload) === problemOf(unknownDownload),
              );
              observeOutcome(ctx, 'foreign download is a short answer', true, foreignDownload.bytes.byteLength < 2048);
              // And nothing of the foreign tenant exists under the asset's tenant either.
              observeOutcome(ctx, 'asset rows of the tenant', 1, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect('row 4: a download-only grant is not a metadata grant, and a rename grant is neither', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* separateCapabilities() {
            const uploader = person(world, 'uploader');
            const downloadOnly = person(world, 'downloader');
            const renamer = person(world, 'currentOnly');
            yield* world.grant(uploader, uploaderCapabilities);
            yield* world.grant(downloadOnly, [MEDIA_CAPABILITIES.download]);
            yield* world.grant(renamer, [MEDIA_CAPABILITIES.rename]);
            const edge = yield* world.shell;
            const bytes = bytesOf('capabilities are separate');
            const id = yield* readyAsset(world, edge, bytes, 'separate-1');
            observeContent(
              ctx,
              'download for download-only caller',
              bytes,
              (yield* downloadOf(edge, downloadOnly, id)).bytes,
            );
            observeOutcome(
              ctx,
              'metadata for download-only caller',
              403,
              (yield* metadataOf(edge, downloadOnly, id)).status,
            );
            // The rename capability reads and downloads nothing.
            observeOutcome(ctx, 'metadata for rename-only caller', 403, (yield* metadataOf(edge, renamer, id)).status);
            observeOutcome(ctx, 'download for rename-only caller', 403, (yield* downloadOf(edge, renamer, id)).status);
          }),
        ),
      ),
    );

    suite.effect(
      'row 4: NEEDS_APPROVAL parks a rename of a proposer, and an owner rename changes only the display name',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* approvalAndRename() {
              const uploader = person(world, 'uploader');
              const proposer = person(world, 'currentOnly');
              const owner = person(world, 'owner');
              yield* world.grant(uploader, uploaderCapabilities);
              // A holder of `propose` only: the engine answers NEEDS_APPROVAL, never ALLOWED.
              yield* world.grant(proposer, [MEDIA_CAPABILITIES.rename], { mode: 'propose' });
              const edge = yield* world.shell;
              const bytes = bytesOf('presentation names are separate');
              const reservation = yield* reserve(world, uploader, bytes, {
                displayFilename: 'Original.pdf',
                idempotencyKey: 'rename-1',
                originalFilename: 'Original.pdf',
              });
              const id = reservation.mediaAssetRef.resourceId;
              observeOutcome(ctx, 'byte upload', 200, (yield* putBytes(edge, uploader, id, bytes)).status);
              const before = yield* metadataOf(edge, owner, id);
              const currentBefore = yield* currentOf(world, owner, [refOf(world.tenantId, id)]);

              const proposed = yield* failureCodeOf(
                renameAs(world, proposer, reservation.mediaAssetRef, 'Proposed.pdf', 'rename-p'),
              );
              observeOutcome(ctx, 'rename by a proposer', 'action_approval_required', proposed);
              // Nothing changed: the proposal is not the rename.
              const unrenamed = yield* metadataOf(edge, owner, id);
              observeOutcome(
                ctx,
                'name unchanged by the proposal',
                true,
                Predicate.hasProperty(unrenamed.json, 'displayFilename') &&
                  unrenamed.json.displayFilename === 'Original.pdf',
              );
              expect(unrenamed.json).toMatchObject({ displayFilename: 'Original.pdf' });

              // The owner's own rename changes the presentation name and nothing else of the asset.
              yield* renameAs(world, owner, reservation.mediaAssetRef, 'Renamed.pdf', 'rename-o');
              const after = yield* metadataOf(edge, owner, id);
              observeOutcome(ctx, 'metadata after the owner rename', 200, after.status);
              observeContent(ctx, 'identity after the rename', bytes, sealedIn(after.json));
              observeOutcome(
                ctx,
                'new display name and old original name',
                true,
                Predicate.hasProperty(after.json, 'displayFilename') &&
                  after.json.displayFilename === 'Renamed.pdf' &&
                  Predicate.hasProperty(after.json, 'originalFilename') &&
                  after.json.originalFilename === 'Original.pdf',
              );
              expect(after.json).toMatchObject({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                displayFilename: 'Renamed.pdf',
                mediaAssetRef: reservation.mediaAssetRef,
                originalFilename: 'Original.pdf',
                processingStatus: 'ready',
              });
              observeOutcome(
                ctx,
                'name before the rename was the original',
                true,
                Predicate.hasProperty(before.json, 'displayFilename') && before.json.displayFilename === 'Original.pdf',
              );
              expect(before.json).toMatchObject({ displayFilename: 'Original.pdf' });
              // Current V1 is the asset's, not its name's: the answer is the same after the rename.
              observeOutcomes(
                ctx,
                'Current before the rename',
                ['AVAILABLE'],
                currentBefore.entries.map(({ kind }) => kind),
              );
              const currentAfter = yield* currentOf(world, owner, [refOf(world.tenantId, id)]);
              observeOutcome(
                ctx,
                'Current unchanged by the rename',
                true,
                isDeepStrictEqual(currentAfter, currentBefore),
              );
              expect(currentAfter).toEqual(currentBefore);
              observeContent(ctx, 'download after the rename', bytes, (yield* downloadOf(edge, owner, id)).bytes);
              observeOutcome(ctx, 'asset rows after the rename', 1, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: a stale permission is no grant: after the real revoke the next metadata read and download fail, and a new grant restores them',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* staleGrant() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              const grant = yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('what a revoked reader saw before');
              const id = yield* readyAsset(world, edge, bytes, 'stale-1');

              // The reader saw the metadata and could download.
              observeOutcome(ctx, 'metadata before the revoke', 200, (yield* metadataOf(edge, reader, id)).status);
              observeContent(ctx, 'download before the revoke', bytes, (yield* downloadOf(edge, reader, id)).bytes);
              yield* world.revoke(grant.incarnationId);
              // The knowledge of the asset (its id, its name, a page the UI still shows) grants nothing now.
              observeOutcome(ctx, 'download after the revoke', 403, (yield* downloadOf(edge, reader, id)).status);
              observeOutcome(ctx, 'metadata after the revoke', 403, (yield* metadataOf(edge, reader, id)).status);
              observeOutcome(ctx, 'row after the revoke', 'ready', yield* rowStateOf(world, id));
              // A new decision is a new answer.
              yield* world.grant(reader, readerCapabilities);
              observeContent(ctx, 'download after a new grant', bytes, (yield* downloadOf(edge, reader, id)).bytes);
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: a transfer already authorized may finish after the revoke, and the very next request, a resumed range included, fails',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* transferOutlivesRevoke() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              const grant = yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              // Several megabytes, so the transfer is still running when the Permission ends.
              const bytes = patternBytes(6_291_459);
              const id = yield* readyAsset(world, edge, bytes, 'transfer-1');

              const response = yield* edge.open({
                actor: reader,
                headers: { 'x-correlation-id': 'e2e-transfer' },
                method: 'GET',
                path: `/core/media/assets/${id}/content`,
              });
              observeOutcome(ctx, 'authorized transfer starts', 200, response.status);
              const { body } = response;
              const stream = (yield* needed(body ?? undefined, 'download body')).getReader();
              const first = yield* Effect.promise(async () => await stream.read());
              observeOutcome(ctx, 'transfer was still running at the revoke', false, first.done);
              const received: Uint8Array[] = first.value === undefined ? [] : [first.value];

              yield* world.revoke(grant.incarnationId);
              // The transfer that began with a valid decision runs to its end, and its bytes are the stored ones.
              for (;;) {
                const next = yield* Effect.promise(async () => await stream.read());
                if (next.done) {
                  break;
                }
                received.push(next.value);
              }
              const total = received.reduce((sum, chunk) => sum + chunk.byteLength, 0);
              const joined = new Uint8Array(total);
              let offset = 0;
              for (const chunk of received) {
                joined.set(chunk, offset);
                offset += chunk.byteLength;
              }
              observeContent(ctx, 'transfer authorized before the revoke', bytes, joined);

              // The next request is its own decision, and a resumed range is one too: both fail.
              observeOutcome(ctx, 'new request after the revoke', 403, (yield* downloadOf(edge, reader, id)).status);
              const resumed = yield* edge.request({
                actor: reader,
                headers: { range: 'bytes=1024-', 'x-correlation-id': 'e2e-range' },
                method: 'GET',
                path: `/core/media/assets/${id}/content`,
              });
              observeOutcome(ctx, 'resumed range after the revoke', 403, resumed.status);
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: a byte PUT replayed on a ready asset is decided again: after the real revoke it is refused',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* revokedReplay() {
              const uploader = person(world, 'uploader');
              const grant = yield* world.grant(uploader, uploaderCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('a replay is a request of its own');
              const id = yield* readyAsset(world, edge, bytes, 'replay-1');
              const sealed = yield* rowOf(world, id);

              observeOutcome(
                ctx,
                'byte replay with the grant',
                200,
                (yield* putBytes(edge, uploader, id, bytes)).status,
              );
              yield* world.revoke(grant.incarnationId);
              observeOutcome(
                ctx,
                'byte replay after revocation',
                403,
                (yield* putBytes(edge, uploader, id, bytes)).status,
              );
              observeOutcome(ctx, 'row unchanged by the refused replay', true, yield* rowUnchanged(world, id, sealed));
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: SpiceDB UNAVAILABLE keeps both the metadata and the bytes back and changes nothing (CONTROLLED FAULT INJECTION: engine partition)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* engineUnavailable() {
              const injection = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('unavailable is not allowed');
              const id = yield* readyAsset(world, edge, bytes, 'engine-1');
              const rowBefore = yield* rowOf(world, id);

              injection.engine.setDown(true);
              const metadata = yield* metadataOf(edge, reader, id);
              const download = yield* downloadOf(edge, reader, id);
              injection.engine.setDown(false);
              // Fail closed and retryable: never an ALLOWED, never a bytes answer, never a "not found".
              observeOutcome(ctx, 'metadata, injected engine partition', 503, metadata.status);
              observeOutcome(ctx, 'download, injected engine partition', 503, download.status);
              observeOutcome(ctx, 'refused download is a short answer', true, download.bytes.byteLength < 2048);
              observeOutcome(ctx, 'row unchanged by the partition', true, yield* rowUnchanged(world, id, rowBefore));

              // The engine is back: the same request is answered again (the client reconnects with backoff).
              const recovered = yield* untilStatus(world, downloadOf(edge, reader, id), 200);
              observeOutcome(ctx, 'download once the engine is back', 200, recovered.status);
              observeContent(ctx, 'download once the engine is back', bytes, recovered.bytes);
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: SpiceDB UNAVAILABLE never lets a byte PUT succeed or close the asset (CONTROLLED FAULT INJECTION: engine partition)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* engineDownDuringUpload() {
              const injection = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              yield* world.grant(uploader, uploaderCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('an upload with no decision is no upload');
              const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'engine-put' })).mediaAssetRef
                .resourceId;

              injection.engine.setDown(true);
              const put = yield* putBytes(edge, uploader, id, bytes);
              injection.engine.setDown(false);
              // Whether or not any byte reached the store (decision 5 accepts bytes before confirm is decided), a
              // missing decision is a retryable refusal: nothing is sealed and nothing is closed.
              observeOutcome(ctx, 'byte upload during engine partition', 503, put.status);
              const row = yield* rowOf(world, id);
              observeOutcome(ctx, 'row after the refused upload', 'uploaded', row?.processing_status ?? 'MISSING');
              observeOutcome(ctx, 'asset is sealed', false, row === undefined ? 'MISSING' : row.sealed_at !== null);

              const recovered = yield* untilStatus(world, putBytes(edge, uploader, id, bytes), 200);
              observeOutcome(ctx, 'byte upload once the engine is back', 200, recovered.status);
              observeOutcome(ctx, 'row after that upload', 'ready', yield* rowStateOf(world, id));
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: SpiceDB UNAVAILABLE reserves nothing and renames nothing (CONTROLLED FAULT INJECTION: engine partition)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* engineDownForActions() {
              const injection = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const renamer = person(world, 'currentOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(renamer, [MEDIA_CAPABILITIES.rename]);
              const edge = yield* world.shell;
              const bytes = bytesOf('no decision, no write');
              const id = yield* readyAsset(world, edge, bytes, 'engine-actions');
              const sealed = yield* rowOf(world, id);

              injection.engine.setDown(true);
              const reserved = yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'engine-reserve' });
              const renamed = yield* renameOverHttp(edge, renamer, id, 'Renamed.pdf', 'engine-rename');
              injection.engine.setDown(false);
              observeOutcome(ctx, 'reserve during engine partition', 503, reserved.status);
              observeOutcome(ctx, 'rename during engine partition', 503, renamed.status);
              observeOutcome(ctx, 'asset rows during the partition', 1, (yield* rowsOf(world)).length);
              observeOutcome(ctx, 'row unchanged by the partition', true, yield* rowUnchanged(world, id, sealed));

              // The engine is back: the same rename, under a new attempt, is answered.
              const recovered = yield* untilStatus(
                world,
                renameOverHttp(edge, renamer, id, 'Renamed.pdf', 'engine-rename-again'),
                200,
              );
              observeOutcome(ctx, 'rename once the engine is back', 200, recovered.status);
            }),
          ),
        ),
    );

    suite.effect(
      'row 4: a foreign principal naming this tenant in the reference learns nothing, and a grant aimed at one asset reaches that asset and no other',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* tenantAndResourceScope() {
              const uploader = person(world, 'uploader');
              const scoped = person(world, 'metadataOnly');
              const foreignOwner = yield* needed(world.foreign.get('owner'), 'foreign owner');
              yield* world.grant(uploader, uploaderCapabilities);
              const edge = yield* world.shell;
              const first = bytesOf('the asset the grant is aimed at');
              const second = bytesOf('another asset of the same tenant');
              const a = yield* readyAsset(world, edge, first, 'scope-a');
              const b = yield* readyAsset(world, edge, second, 'scope-b');

              // The reference names tenant T1, the principal is T2's owner: not found, like an id that never existed.
              const crossTenant = yield* metadataOf(edge, foreignOwner, a, world.tenantId);
              const unknown = yield* metadataOf(
                edge,
                foreignOwner,
                '8d0e5b0e-2c61-4f43-a5a3-5f7b3c0d9a11',
                world.tenantId,
              );
              observeOutcome(ctx, 'metadata with foreign principal', 404, crossTenant.status);
              observeOutcome(
                ctx,
                'foreign principal gets the unknown id answer',
                true,
                problemOf(crossTenant) === problemOf(unknown),
              );
              const crossCurrent = yield* currentOf(world, foreignOwner, [refOf(world.tenantId, a)]);
              observeOutcomes(
                ctx,
                'Current with foreign principal',
                ['ABSENT'],
                crossCurrent.entries.map(({ kind }) => kind),
              );

              // Resource scope: the cells name asset A only. A is read and downloaded, B is not, with the same tenant.
              yield* world.grant(scoped, readerCapabilities, { targets: [a] });
              observeOutcome(ctx, 'metadata of the granted asset', 200, (yield* metadataOf(edge, scoped, a)).status);
              observeContent(ctx, 'download of the granted asset', first, (yield* downloadOf(edge, scoped, a)).bytes);
              observeOutcome(ctx, 'metadata of the other asset', 403, (yield* metadataOf(edge, scoped, b)).status);
              observeOutcome(ctx, 'download of the other asset', 403, (yield* downloadOf(edge, scoped, b)).status);
            }),
          ),
        ),
    );

    suite.effect(
      'row 5: a new upload never updates or overwrites an earlier asset, not even when it is aimed at it',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* newUploadLeavesEarlierAlone() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const first = bytesOf('the earlier asset');
              const second = bytesOf('a later and different file');
              const a = yield* readyAsset(world, edge, first, 'earlier-a');
              const rowA = yield* rowOf(world, a);
              const metadataA = yield* metadataOf(edge, reader, a);

              const b = yield* readyAsset(world, edge, second, 'earlier-b');
              observeOutcome(ctx, 'later file is another asset', true, b !== a);
              // The later bytes aimed at the earlier asset are a conflict, never an overwrite.
              observeOutcome(
                ctx,
                'new bytes aimed at earlier asset',
                409,
                (yield* putBytes(edge, uploader, a, second)).status,
              );
              observeOutcome(
                ctx,
                'earlier bytes aimed at later asset',
                409,
                (yield* putBytes(edge, uploader, b, first)).status,
              );

              observeOutcome(ctx, 'earlier row unchanged', true, yield* rowUnchanged(world, a, rowA));
              const metadataLater = (yield* metadataOf(edge, reader, a)).json;
              observeOutcome(ctx, 'earlier metadata unchanged', true, isDeepStrictEqual(metadataLater, metadataA.json));
              expect(metadataLater).toEqual(metadataA.json);
              observeContent(ctx, 'earlier asset download', first, (yield* downloadOf(edge, reader, a)).bytes);
              observeContent(ctx, 'later asset download', second, (yield* downloadOf(edge, reader, b)).bytes);
              observeOutcome(ctx, 'asset rows', 2, (yield* rowsOf(world)).length);
              // The same reservation key with the later bytes is a conflict, not the earlier asset with new bytes.
              const conflicting = yield* failureTagOf(
                reserve(world, uploader, second, { idempotencyKey: 'earlier-a' }),
              );
              observeOutcome(ctx, 'earlier key with the later bytes', 'ActionRequestHashConflict', conflicting);
              observeOutcome(ctx, 'asset rows after the conflict', 2, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );
  },
);
