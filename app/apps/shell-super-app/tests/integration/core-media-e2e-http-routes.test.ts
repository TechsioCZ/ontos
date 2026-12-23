import { Effect, Predicate, Schema, Stream } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  observeContent,
  observeOutcome,
  observeFields,
} from '../../../../scripts/integration/support/core-media-observations.mts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { MediaAssetRefSchema } from '../../../../packages/core-runtime/src/resources/media-asset.ts';
import { deriveMediaStorageKey } from '../../../../packages/core-runtime/src/media/storage-key.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  confirmOverHttp,
  digestOf,
  downloadOf,
  metadataOf,
  patternBytes,
  putBytes,
  refOf,
  rowOf,
  rowsOf,
  renameOverHttp,
  reserveOverHttp,
  textOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (#1446, the client route of #1430/#1433): the whole flow
 * runs through REAL HTTP routes of the production Shell, with no in-process Action run. A client reserves
 * (`POST /core/actions/upload-asset`), learns the asset id from the answer, sends the bytes to the existing edge
 * (`PUT /core/media/assets/:id/bytes`), confirms (`POST /core/actions/confirm-asset`), reads the metadata, renames
 * (`POST /core/actions/rename-display-filename`) and downloads. Every route requires the Idempotency-Key header, as the
 * other Shell operations do.
 *
 * Authentication is the one substitute (a header names the seeded principal); every authorization answer is
 * SpiceDB's. Object store: the real S3 adapter on an S3-compatible EMULATOR (MinIO), NOT R2. The `object stored out of
 * band` steps write the emulator directly, standing for a client whose PUT answer was lost after the write. No
 * product code enters `scanning` (no scanner exists), so that one status is written to the row directly.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

/** What an HTTP answer states about the sealed content, as observed. */
const SealedAnswerSchema = Schema.Struct({ byteSize: Schema.Int, contentSha256: Schema.String });
const sealedIn = (answer: typeof Schema.Json.Type) => {
  const { byteSize, contentSha256 } = Schema.decodeUnknownSync(SealedAnswerSchema)(answer);
  return { byteSize, sha256: contentSha256 };
};
/** A response field that is a text or a yes/no, or `MISSING`. */
const fieldOf = (answer: typeof Schema.Json.Type, field: string): boolean | string => {
  const value = Predicate.hasProperty(answer, field) ? answer[field] : undefined;
  return Predicate.isString(value) || Predicate.isBoolean(value) ? value : 'MISSING';
};

const rowStateOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row?.processing_status ?? 'MISSING'));

const renameStatus = (...rename: Parameters<typeof renameOverHttp>) =>
  renameOverHttp(...rename).pipe(Effect.map(({ status }) => status));

const uploaderCapabilities = [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm];
const readerCapabilities = [MEDIA_CAPABILITIES.metadata, MEDIA_CAPABILITIES.download];
const MEDIA_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const person = (world: MediaE2eWorld, name: string): E2eActor => {
  const actor = world.people.get(name);
  if (actor === undefined) {
    throw new Error(`The world has no ${name}`);
  }
  return actor;
};

/** What a reservation answers: the reference whose id the client sends its bytes to. */
const ReservationAnswerSchema = Schema.Struct({
  mediaAssetRef: MediaAssetRefSchema,
  processingStatus: Schema.Literal('uploaded'),
});
const reservationOf = (answer: { readonly json: typeof Schema.Json.Type }) =>
  Schema.decodeUnknownSync(ReservationAnswerSchema)(answer.json);
const assetIdOf = (answer: { readonly json: typeof Schema.Json.Type }): string =>
  reservationOf(answer).mediaAssetRef.resourceId;

/** The object a client's PUT would have stored, written straight to the provider (the answer was lost after it). */
const storeObjectOutOfBand = (world: MediaE2eWorld, mediaAssetId: string, bytes: Uint8Array) =>
  world.storage
    .put({
      body: Stream.make(bytes),
      contentType: 'application/pdf',
      key: deriveMediaStorageKey({ mediaAssetId, tenantId: world.tenantId }),
    })
    .pipe(Effect.orDie);

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end over the real HTTP routes: reserve, bytes, confirm, metadata, rename, download',
  (suite) => {
    suite.effect(
      'a client runs the whole flow through the routes; the reserve answer carries the asset id the bytes are sent to',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* wholeFlow() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const owner = person(world, 'owner');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(70_001);

              // RESERVE over HTTP: the invocation id is the asset id, and the client learns it from the answer.
              const reserved = yield* reserveOverHttp(edge, uploader, bytes, {
                displayFilename: 'Brochure.pdf',
                idempotencyKey: 'flow-reserve',
                originalFilename: 'Brochure.pdf',
              });
              observeOutcome(ctx, 'reserve route', 200, reserved.status);
              const id = assetIdOf(reserved);
              observeOutcome(ctx, 'reserve answer carries an asset id', true, MEDIA_ID_PATTERN.test(id));
              observeOutcome(ctx, 'reserve answer state', 'uploaded', fieldOf(reserved.json, 'processingStatus'));
              expect(reserved.json).toEqual({
                mediaAssetRef: {
                  moduleId: 'core.media',
                  resourceId: id,
                  resourceType: 'core.media.asset',
                  tenantId: world.tenantId,
                },
                processingStatus: 'uploaded',
              });
              observeOutcome(
                ctx,
                'row after reserve',
                'uploaded',
                (yield* rowOf(world, id))?.processing_status ?? 'MISSING',
              );
              const reservedMetadata = (yield* metadataOf(edge, reader, id)).json;
              observeOutcome(
                ctx,
                'metadata verified before the bytes',
                false,
                fieldOf(reservedMetadata, 'contentVerified'),
              );
              observeFields(ctx, 'metadata before the bytes', { processingStatus: 'uploaded' }, reservedMetadata);
              expect(reservedMetadata).toMatchObject({
                contentVerified: false,
                processingStatus: 'uploaded',
              });
              observeOutcome(ctx, 'download before the bytes', 409, (yield* downloadOf(edge, reader, id)).status);

              // BYTES to the existing edge, at the id the answer named.
              const put = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'byte upload', 200, put.status);
              observeContent(
                ctx,
                'identity answered by the byte upload',
                bytes,
                sealedIn(JSON.parse(textOf(put.bytes))),
              );
              observeFields(ctx, 'byte upload answer', { processingStatus: 'ready' }, JSON.parse(textOf(put.bytes)));
              expect(JSON.parse(textOf(put.bytes))).toMatchObject({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                processingStatus: 'ready',
              });

              // CONFIRM over HTTP: a sealed asset is answered from its row, with the same sealed identity.
              const confirmed = yield* confirmOverHttp(edge, uploader, id, 'flow-confirm');
              observeOutcome(ctx, 'confirm route of a sealed asset', 200, confirmed.status);
              observeContent(ctx, 'identity answered by confirm', bytes, sealedIn(confirmed.json));
              observeFields(ctx, 'confirm answer', { processingStatus: 'ready' }, confirmed.json);
              expect(confirmed.json).toEqual({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                mediaAssetRef: reservationOf(reserved).mediaAssetRef,
                processingStatus: 'ready',
              });

              // METADATA read, then RENAME over HTTP by the owner, then the metadata again.
              const sealedMetadata = (yield* metadataOf(edge, reader, id)).json;
              observeContent(ctx, 'identity reported by the metadata read', bytes, sealedIn(sealedMetadata));
              observeFields(
                ctx,
                'metadata of the sealed asset',
                { contentVerified: true, processingStatus: 'ready' },
                sealedMetadata,
              );
              expect(sealedMetadata).toMatchObject({
                contentVerified: true,
                displayFilename: 'Brochure.pdf',
                processingStatus: 'ready',
              });
              const renamed = yield* renameOverHttp(edge, owner, id, 'Renamed.pdf', 'flow-rename');
              observeOutcome(ctx, 'rename route by the owner', 200, renamed.status);
              expect(renamed.json).toMatchObject({ displayFilename: 'Renamed.pdf' });
              const renamedMetadata = (yield* metadataOf(edge, reader, id)).json;
              observeContent(ctx, 'identity after the rename', bytes, sealedIn(renamedMetadata));
              observeOutcome(
                ctx,
                'original filename after the rename',
                true,
                fieldOf(renamedMetadata, 'originalFilename') === 'Brochure.pdf',
              );
              observeFields(ctx, 'metadata after the rename', { processingStatus: 'ready' }, renamedMetadata);
              expect(renamedMetadata).toMatchObject({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                displayFilename: 'Renamed.pdf',
                originalFilename: 'Brochure.pdf',
                processingStatus: 'ready',
              });

              // DOWNLOAD: the very bytes that were sent.
              const download = yield* downloadOf(edge, reader, id);
              observeOutcome(ctx, 'download at the end of the flow', 200, download.status);
              observeContent(ctx, 'download at the end of the flow', bytes, download.bytes);
              observeOutcome(ctx, 'asset rows after the flow', 1, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect(
      'the routes carry the idempotent-invocation semantics of the other Shell operations: key required, same key answers the saved reply, another request is a conflict, no capability is 403',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* idempotentRoutes() {
              const uploader = person(world, 'uploader');
              const nobody = person(world, 'outsider');
              const owner = person(world, 'owner');
              yield* world.grant(uploader, uploaderCapabilities);
              const edge = yield* world.shell;
              const bytes = bytesOf('one reservation per key');

              // No Idempotency-Key header is a 428 and creates nothing.
              observeOutcome(
                ctx,
                'reserve without an idempotency key',
                428,
                (yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: null })).status,
              );
              observeOutcome(ctx, 'asset rows after that refusal', 0, (yield* rowsOf(world)).length);

              const first = yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'once' });
              observeOutcome(ctx, 'first reservation', 200, first.status);
              const id = assetIdOf(first);
              // The same key again is the same answer, from the saved reply: one asset, not two.
              const replay = yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'once' });
              observeOutcome(ctx, 'same key again', 200, replay.status);
              observeOutcome(ctx, 'same key answers the same asset', true, assetIdOf(replay) === id);
              expect(replay.json).toEqual(first.json);
              observeOutcome(ctx, 'asset rows after the replay', 1, (yield* rowsOf(world)).length);
              // The same key for another request is a conflict, never a silent swap of the payload.
              const other = yield* reserveOverHttp(edge, uploader, bytesOf('another file'), { idempotencyKey: 'once' });
              observeOutcome(ctx, 'same key for another request', 409, other.status);
              observeOutcome(ctx, 'asset rows after the conflict', 1, (yield* rowsOf(world)).length);
              // A new key is an independent upload: a second asset.
              const second = yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'twice' });
              observeOutcome(ctx, 'new key, same file', 200, second.status);
              observeOutcome(ctx, 'new key answers another asset', true, assetIdOf(second) !== id);
              observeOutcome(ctx, 'asset rows after the second upload', 2, (yield* rowsOf(world)).length);

              // Without the capability the engine refuses, and nothing is created.
              observeOutcome(
                ctx,
                'reserve without the capability',
                403,
                (yield* reserveOverHttp(edge, nobody, bytes, { idempotencyKey: 'denied' })).status,
              );
              observeOutcome(ctx, 'asset rows after the denial', 2, (yield* rowsOf(world)).length);
              // One byte more than 10,000 parts of 5 GiB: the store can never write it, so nothing is reserved.
              const tooLarge = yield* reserveOverHttp(edge, uploader, bytes, {
                declaredByteSize: 10_000 * 5 * 1024 ** 3 + 1,
                idempotencyKey: 'too-large',
              });
              observeOutcome(ctx, 'reserve above the store limit', 422, tooLarge.status);
              observeOutcome(ctx, 'asset rows after that size refusal', 2, (yield* rowsOf(world)).length);
              // A rename needs its own key and its own capability, which the uploader does not hold.
              observeOutcome(ctx, 'rename without a key', 428, yield* renameStatus(edge, owner, id, 'Named.pdf', null));
              observeOutcome(
                ctx,
                'rename without the capability',
                403,
                yield* renameStatus(edge, uploader, id, 'Named.pdf', 'rename-denied'),
              );
              observeOutcome(ctx, 'rename', 200, yield* renameStatus(edge, owner, id, 'Named.pdf', 'rename-ok'));
              observeOutcome(
                ctx,
                'rename, same key again',
                200,
                yield* renameStatus(edge, owner, id, 'Named.pdf', 'rename-ok'),
              );
              observeOutcome(
                ctx,
                'rename, same key and another name',
                409,
                yield* renameStatus(edge, owner, id, 'Other.pdf', 'rename-ok'),
              );
              // A rename of an asset this tenant does not have is the unknown-id answer.
              observeOutcome(
                ctx,
                'rename of an unknown asset',
                404,
                (yield* renameOverHttp(edge, owner, '00000000-0000-4000-8000-0000000000ff', 'X.pdf', 'rename-missing'))
                  .status,
              );
            }),
          ),
        ),
    );

    suite.effect(
      'the confirm route settles a stored object the client never saw confirmed, and refuses everything it cannot prove',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* confirmRecovery() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const stranger = person(world, 'metadataOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              yield* world.grant(stranger, uploaderCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(4099);
              const id = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'recover' }));

              // Nothing stored yet: uncertain, never a success, and the asset stays recoverable.
              const early = yield* confirmOverHttp(edge, uploader, id, 'confirm-early');
              observeOutcome(ctx, 'confirm with nothing stored', 503, early.status);
              observeOutcome(
                ctx,
                'that answer claims ready content or storage',
                false,
                /ready|contentSha256|storage|s3:/u.test(textOf(early.bytes)),
              );
              observeOutcome(ctx, 'row after the uncertain confirm', 'uploaded', yield* rowStateOf(world, id));

              // The bytes were stored but the client's answer was lost: another principal does not find the asset,
              // even with the confirm capability, and causes no read-back.
              yield* storeObjectOutOfBand(world, id, bytes);
              observeOutcome(
                ctx,
                'confirm by another principal',
                404,
                (yield* confirmOverHttp(edge, stranger, id, 'confirm-stranger')).status,
              );
              observeOutcome(ctx, 'row after that refusal', 'uploaded', yield* rowStateOf(world, id));

              // The reserving principal settles it: ready, with the identity of the stored bytes.
              const settled = yield* confirmOverHttp(edge, uploader, id, 'confirm-settle');
              observeOutcome(ctx, 'confirm after the lost answer', 200, settled.status);
              observeContent(ctx, 'identity settled by confirm', bytes, sealedIn(settled.json));
              observeFields(ctx, 'settling confirm answer', { processingStatus: 'ready' }, settled.json);
              expect(settled.json).toMatchObject({
                byteSize: bytes.byteLength,
                contentSha256: digestOf(bytes),
                processingStatus: 'ready',
              });
              observeOutcome(ctx, 'row after the settling confirm', 'ready', yield* rowStateOf(world, id));
              observeContent(ctx, 'download of the settled asset', bytes, (yield* downloadOf(edge, reader, id)).bytes);
              // The same key answers the saved reply; a new key answers from the sealed row.
              const sameKey = (yield* confirmOverHttp(edge, uploader, id, 'confirm-settle')).json;
              observeContent(ctx, 'identity in the saved reply', bytes, sealedIn(sameKey));
              expect(sameKey).toEqual(settled.json);
              const newKey = (yield* confirmOverHttp(edge, uploader, id, 'confirm-again')).json;
              observeContent(ctx, 'identity answered to a new key', bytes, sealedIn(newKey));
              expect(newKey).toEqual(settled.json);
              observeOutcome(
                ctx,
                'confirm without a key',
                428,
                (yield* confirmOverHttp(edge, uploader, id, null)).status,
              );
              observeOutcome(ctx, 'asset rows after recovery', 1, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect(
      'the confirm route proves bytes that are not the declared content as an integrity failure and closes only that asset; without the confirm capability the Action refuses',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* confirmMismatch() {
              const uploader = person(world, 'uploader');
              const reserver = person(world, 'currentOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              // May reserve, may not confirm: the host reads the object back, the Action still decides.
              yield* world.grant(reserver, [MEDIA_CAPABILITIES.upload]);
              const edge = yield* world.shell;
              const bytes = patternBytes(2048);
              const wrong = patternBytes(2049);

              const refused = assetIdOf(
                yield* reserveOverHttp(edge, reserver, bytes, { idempotencyKey: 'no-confirm' }),
              );
              yield* storeObjectOutOfBand(world, refused, bytes);
              observeOutcome(
                ctx,
                'confirm without the capability',
                403,
                (yield* confirmOverHttp(edge, reserver, refused, 'confirm-denied')).status,
              );
              observeOutcome(ctx, 'row after the denied confirm', 'uploaded', yield* rowStateOf(world, refused));

              const id = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'mismatch' }));
              yield* storeObjectOutOfBand(world, id, wrong);
              const failed = yield* confirmOverHttp(edge, uploader, id, 'confirm-wrong');
              observeOutcome(ctx, 'confirm of stored bytes with a SHA-256 mismatch', 422, failed.status);
              observeOutcome(
                ctx,
                'mismatch answer names a hash or storage',
                false,
                /contentSha256|storage|s3:/u.test(textOf(failed.bytes)),
              );
              observeOutcome(ctx, 'row after the SHA-256 mismatch', 'failed', yield* rowStateOf(world, id));
              // A failed asset stays failed and never becomes usable; the other reservation is untouched.
              observeOutcome(
                ctx,
                'confirm of a failed asset',
                422,
                (yield* confirmOverHttp(edge, uploader, id, 'confirm-wrong-again')).status,
              );
              observeOutcome(ctx, 'failed asset row stays', 'failed', yield* rowStateOf(world, id));
              observeOutcome(ctx, 'other reservation row stays', 'uploaded', yield* rowStateOf(world, refused));
            }),
          ),
        ),
    );

    suite.effect(
      'the confirm Action decides for a sealed or failed asset too: a revoked confirm grant is refused, and a foreign tenant in the reference is not found',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* confirmDecidedByTheAction() {
              const uploader = person(world, 'uploader');
              yield* world.grant(uploader, [MEDIA_CAPABILITIES.upload]);
              const confirmGrant = yield* world.grant(uploader, [MEDIA_CAPABILITIES.confirm]);
              const edge = yield* world.shell;
              const bytes = patternBytes(1024);
              const sealed = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'seal' }));
              observeOutcome(ctx, 'byte upload', 200, (yield* putBytes(edge, uploader, sealed, bytes)).status);
              const closed = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'close' }));
              yield* storeObjectOutOfBand(world, closed, patternBytes(1025));
              observeOutcome(
                ctx,
                'confirm of another size than declared',
                422,
                (yield* confirmOverHttp(edge, uploader, closed, 'close-confirm')).status,
              );
              const settled = yield* confirmOverHttp(edge, uploader, sealed, 'seal-confirm');
              observeOutcome(ctx, 'confirm with the grant', 200, settled.status);
              observeContent(ctx, 'identity answered with the grant', bytes, sealedIn(settled.json));
              // While the grant stands the same key is answered with the saved reply: the control for the refusal below.
              const replayed = yield* confirmOverHttp(edge, uploader, sealed, 'seal-confirm');
              observeOutcome(ctx, 'same key while the grant stands', 200, replayed.status);
              observeContent(ctx, 'identity in the saved reply', bytes, sealedIn(replayed.json));
              expect(replayed.json).toEqual(settled.json);

              // A foreign tenant named in the reference is "not found" before any read-back, whatever the asset's state.
              const foreignTenant = '00000000-0000-4000-8000-0000000000aa';
              observeOutcome(
                ctx,
                'confirm naming a foreign tenant',
                404,
                (yield* confirmOverHttp(edge, uploader, sealed, 'foreign', foreignTenant)).status,
              );

              // The capability goes away: a sealed asset is no longer answered from its row, and neither is a failed one.
              yield* world.revoke(confirmGrant.incarnationId);
              observeOutcome(
                ctx,
                'confirm of a sealed asset after the revoke',
                403,
                (yield* confirmOverHttp(edge, uploader, sealed, 'seal-confirm-new')).status,
              );
              observeOutcome(
                ctx,
                'confirm of a failed asset after the revoke',
                403,
                (yield* confirmOverHttp(edge, uploader, closed, 'close-confirm-new')).status,
              );
              // Nor is the saved reply of the earlier key handed to a caller who may no longer confirm. Core refuses a
              // replay as an already committed invocation: the policy conflict, with no sealed identity in it.
              const refusedReplay = yield* confirmOverHttp(edge, uploader, sealed, 'seal-confirm');
              observeOutcome(ctx, 'earlier key after the revoke', 409, refusedReplay.status);
              expect(JSON.parse(textOf(refusedReplay.bytes))).toMatchObject({
                status: 409,
                type: 'https://ontos.dev/problems/policy-conflict',
              });
              observeOutcome(
                ctx,
                'that refusal carries the sealed identity',
                false,
                /contentSha256|byteSize|mediaAssetRef/u.test(textOf(refusedReplay.bytes)),
              );
              observeOutcome(
                ctx,
                'sealed asset row stays',
                'ready',
                (yield* rowOf(world, sealed))?.processing_status ?? 'MISSING',
              );
              observeOutcome(
                ctx,
                'failed asset row stays',
                'failed',
                (yield* rowOf(world, closed))?.processing_status ?? 'MISSING',
              );
            }),
          ),
        ),
    );

    suite.effect(
      '[#1791] HEAD over HTTP is its own decision and answers from the stored object stat: no body, refused after a revoke, unavailable for another size, and it closes nothing',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* headOverHttp() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const stranger = person(world, 'metadataOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              const readerGrant = yield* world.grant(reader, readerCapabilities);
              yield* world.grant(stranger, [MEDIA_CAPABILITIES.metadata]);
              // The operator's enrolment of the one workload that may record proven corruption.
              yield* world.bindSystemWorkload('core.media.integrity');
              const edge = yield* world.shell;
              const bytes = patternBytes(2048);
              const id = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'head' }));
              observeOutcome(ctx, 'byte upload', 200, (yield* putBytes(edge, uploader, id, bytes)).status);
              const headOf = (actor: E2eActor) =>
                edge.request({ actor, method: 'HEAD', path: `/core/media/assets/${id}/content` });

              // Success is an empty response: 204, not the 200 of GET, and so it states no length.
              const head = yield* headOf(reader);
              observeOutcome(ctx, 'HEAD with the download capability', 204, head.status);
              observeOutcome(ctx, 'HEAD body bytes', 0, head.bytes.byteLength);
              observeOutcome(ctx, 'HEAD states a content length', false, head.headers.get('content-length') !== null);
              // Reading about an asset is no right to ask about its bytes.
              observeOutcome(ctx, 'HEAD, metadata only', 403, (yield* headOf(stranger)).status);

              yield* world.revoke(readerGrant.incarnationId);
              observeOutcome(ctx, 'HEAD after the revoke', 403, (yield* headOf(reader)).status);
              yield* world.grant(reader, readerCapabilities);

              // Another size at the provider: never a successful HEAD. HEAD reads no byte, so it proves nothing and
              // leaves the asset ready; the full GET is what proves the corruption and closes it.
              yield* world.replaceStoredObject(id, patternBytes(2047));
              observeOutcome(ctx, 'HEAD of another size at the provider', 503, (yield* headOf(reader)).status);
              observeOutcome(ctx, 'row after that HEAD', 'ready', yield* rowStateOf(world, id));
              observeOutcome(
                ctx,
                'download of another size at the provider',
                422,
                (yield* downloadOf(edge, reader, id)).status,
              );
              observeOutcome(ctx, 'row after that download', 'failed', yield* rowStateOf(world, id));
              observeOutcome(ctx, 'HEAD of a failed asset', 409, (yield* headOf(reader)).status);
            }),
          ),
        ),
    );

    suite.effect(
      'a disposed asset is 410 on download, HEAD and byte upload, and its metadata says so, without a byte read or written',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* disposedOverHttp() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const stranger = person(world, 'outsider');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(512);
              const id = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'disposed' }));
              expect((yield* putBytes(edge, uploader, id, bytes)).status).toBe(200);
              // The accepted request as the disposal Action leaves it: the gate fact and its record. The reservation's
              // own invocation, which the asset id is, stands in for the request's.
              yield* world.admin
                .unsafe(
                  `update core.media_assets set content_disposal_requested_at = now(), display_filename = 'erased'
                    where tenant_id = $1 and media_asset_id = $2`,
                  [world.tenantId, id],
                )
                .pipe(Effect.orDie);
              yield* world.admin
                .unsafe(
                  `insert into core.media_asset_disposals (tenant_id, media_asset_id, decision_ref, decision_revision,
                     blocker_assessed_by_ref, requested_by_principal_id, request_action_invocation_id, requested_at, status)
                   select tenant_id, media_asset_id, 'privacy-decision-1', 1, 'assessment-1', ingested_by_principal_id,
                     media_asset_id, content_disposal_requested_at, 'requested'
                     from core.media_assets where tenant_id = $1 and media_asset_id = $2`,
                  [world.tenantId, id],
                )
                .pipe(Effect.orDie);

              const download = yield* downloadOf(edge, reader, id);
              observeOutcome(ctx, 'disposed asset download', 410, download.status);
              // The problem, and none of the file's bytes.
              expect(new TextDecoder().decode(download.bytes)).toContain('https://ontos.dev/problems/content-erased');
              const head = yield* edge.request({
                actor: reader,
                method: 'HEAD',
                path: `/core/media/assets/${id}/content`,
              });
              observeOutcome(ctx, 'disposed asset head', 410, head.status);
              observeOutcome(ctx, 'disposed asset upload', 410, (yield* putBytes(edge, uploader, id, bytes)).status);
              observeOutcome(
                ctx,
                'disposed asset confirm',
                410,
                (yield* confirmOverHttp(edge, uploader, id, 'confirm-disposed')).status,
              );
              // Whoever the asset is absent for learns nothing of the disposal.
              expect((yield* putBytes(edge, stranger, id, bytes)).status).toBe(404);

              const metadata = yield* metadataOf(edge, reader, id);
              expect(metadata.status).toBe(200);
              expect(metadata.json).toMatchObject({
                contentDisposal: { copies: 'not_covered', status: 'requested' },
                contentVerified: false,
                displayFilename: 'erased',
              });
              expect(metadata.json).not.toHaveProperty('contentSha256');
            }),
          ),
        ),
    );

    suite.effect(
      'a scanning asset passes the real metadata gate as unverified content: only a metadata holder reads it, and it is neither downloadable nor confirmable',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* scanningMetadata() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const outsider = person(world, 'outsider');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(512);
              const id = assetIdOf(yield* reserveOverHttp(edge, uploader, bytes, { idempotencyKey: 'scanning' }));
              yield* storeObjectOutOfBand(world, id, bytes);
              yield* world.admin
                .unsafe(
                  `update core.media_assets set processing_status = 'scanning' where tenant_id = $1 and media_asset_id = $2`,
                  [world.tenantId, id],
                )
                .pipe(Effect.orDie);

              const metadata = yield* metadataOf(edge, reader, id);
              observeOutcome(ctx, 'metadata of a scanning asset', 200, metadata.status);
              observeOutcome(ctx, 'scanning content verified', false, fieldOf(metadata.json, 'contentVerified'));
              observeOutcome(ctx, 'scanning state reported', 'scanning', fieldOf(metadata.json, 'processingStatus'));
              // Exactly these fields: no size and no digest, because nothing has been proven about the content.
              expect(metadata.json).toEqual({
                contentVerified: false,
                displayFilename: 'Brochure.pdf',
                ingestionSource: 'user',
                mediaAssetRef: refOf(world.tenantId, id),
                mimeType: 'application/pdf',
                processingStatus: 'scanning',
              });
              // The engine decides: uploading the file gives no right to read about it, and neither does nothing.
              observeOutcome(ctx, 'metadata by the uploader', 403, (yield* metadataOf(edge, uploader, id)).status);
              observeOutcome(ctx, 'metadata by an outsider', 403, (yield* metadataOf(edge, outsider, id)).status);

              // Not usable: no bytes leave, and a confirm with the right bytes stored is unavailable, never success.
              observeOutcome(ctx, 'download of a scanning asset', 409, (yield* downloadOf(edge, reader, id)).status);
              observeOutcome(
                ctx,
                'confirm of a scanning asset',
                503,
                (yield* confirmOverHttp(edge, uploader, id, 'confirm-scanning')).status,
              );
              const row = yield* rowOf(world, id);
              observeOutcome(ctx, 'row of the scanning asset', 'scanning', row?.processing_status ?? 'MISSING');
              observeOutcome(
                ctx,
                'scanning asset is sealed',
                false,
                row === undefined ? 'MISSING' : row.sealed_at !== null,
              );
            }),
          ),
        ),
    );
  },
);
