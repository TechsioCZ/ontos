import { isDeepStrictEqual } from 'node:util';

import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';

import { assetCurrentRead, assetDownloadRead, renameDisplayFilenameAction } from '@app/core-runtime';

import {
  observeContent,
  observeOutcome,
  observeOutcomes,
  observeFields,
} from '../../../../scripts/integration/support/core-media-observations.mts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { MediaDownloadSource } from '../../../../packages/core-runtime/src/media/download-contract.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import {
  currentOf,
  digestOf,
  downloadOf,
  failureCodeOf,
  failureTagOf,
  metadataOf,
  needed,
  patternBytes,
  putBytes,
  refOf,
  requireFaultInjection,
  reserve,
  rowOf,
  rowsOf,
  textOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition, with every fault below CONTROLLED FAULT INJECTION and named as
 * such (#1446 scenarios of #1434 and #1447). The provider is an S3-compatible EMULATOR (MinIO), NOT R2: a fault proxy
 * (provider answer lost, connection reset, truncated body, forced status) or an out-of-band replacement of the stored
 * bytes stands for the incident; a database trigger stands for a database that refuses the confirm write. The real
 * Shell, Core runtime, PostgreSQL and SpiceDB run unchanged around each fault, and nothing a fault left behind is
 * hidden: every scenario reads the rows back.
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

/** Reads a response body to its end; an unclean end is a failure, never a short success. */
const readToEnd = (response: Response) =>
  Effect.exit(
    Effect.tryPromise({
      catch: () => 'transfer ended without a clean end' as const,
      try: async () => new Uint8Array(await response.arrayBuffer()),
    }),
  );

/** How many times the integrity Action has been invoked in the world's tenant (an observation, never a request). */
const integrityInvocationCount = (world: MediaE2eWorld) =>
  world.admin
    .unsafe<{ readonly count: string }>(
      `select count(*)::text as count from core.action_invocations
         where tenant_id = $1 and action_key = 'core.media.record-asset-integrity-failure'`,
      [world.tenantId],
    )
    .pipe(
      Effect.map((rows) => Number(rows[0]?.count ?? '0')),
      Effect.orDie,
    );

/** What Current answers for one asset, as the kinds of its entries. */
const currentKindsOf = (world: MediaE2eWorld, asker: E2eActor, ref: ReturnType<typeof refOf>) =>
  currentOf(world, asker, [ref]).pipe(Effect.map(({ entries }) => entries.map(({ kind }) => kind)));

/** The row state of one asset, as read back. */
const rowStateOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row?.processing_status ?? 'MISSING'));

/** Whether the row is read back exactly as it was. */
const rowUnchanged = (world: MediaE2eWorld, mediaAssetId: string, before: Effect.Success<ReturnType<typeof rowOf>>) =>
  rowOf(world, mediaAssetId).pipe(Effect.map((row) => row !== undefined && isDeepStrictEqual(row, before)));

/** One ready asset of the uploader, and the reader that may download it. */
const readyAsset = Effect.fn('CoreMediaE2e.readyRecoveryAsset')(function* readyAsset(
  world: MediaE2eWorld,
  edge: Effect.Success<MediaE2eWorld['shell']>,
  bytes: Uint8Array<ArrayBuffer>,
  key: string,
) {
  const uploader = person(world, 'uploader');
  const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: key })).mediaAssetRef.resourceId;
  expect((yield* putBytes(edge, uploader, id, bytes)).status).toBe(200);
  return id;
});

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: provider and database faults, recovery and cleanup (#1434, #1447)',
  (suite) => {
    suite.effect(
      'a provider outage during a download is a request-level UNAVAILABLE, never absence, and changes no status (CONTROLLED FAULT INJECTION: connection reset, forced 404, truncated body)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* providerOutageOnDownload() {
              const { faults } = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(786_433);
              const id = yield* readyAsset(world, edge, bytes, 'outage-1');
              const rowBefore = yield* rowOf(world, id);

              // The provider cannot be reached: the request is unavailable and the asset is still the same asset.
              faults.setRules([
                { fault: { kind: 'reset-before' }, method: 'GET', times: 50 },
                { fault: { kind: 'reset-before' }, method: 'HEAD', times: 50 },
              ]);
              const outage = yield* downloadOf(edge, reader, id);
              observeOutcome(ctx, 'download during an injected provider outage', 503, outage.status);
              observeOutcome(ctx, 'row unchanged by the outage', true, yield* rowUnchanged(world, id, rowBefore));

              // The provider answers 404 for an object Core has evidence of: that is not a missing asset.
              faults.setRules([
                { fault: { code: 'NoSuchKey', kind: 'status', status: 404 }, method: 'GET', times: 50 },
                { fault: { code: 'NoSuchKey', kind: 'status', status: 404 }, method: 'HEAD', times: 50 },
              ]);
              const missing = yield* downloadOf(edge, reader, id);
              observeOutcome(
                ctx,
                'the provider was answered 404',
                true,
                faults.injected().some(({ fault }) => fault === 'status-404-NoSuchKey'),
              );
              observeOutcome(ctx, 'download while the provider answers 404', 503, missing.status);
              const described = yield* metadataOf(edge, reader, id);
              observeOutcome(ctx, 'metadata while the provider answers 404', 200, described.status);
              observeFields(
                ctx,
                'metadata while the provider answers 404',
                { processingStatus: 'ready' },
                described.json,
              );
              expect(described.json).toMatchObject({ processingStatus: 'ready' });
              observeOutcome(ctx, 'row unchanged by the provider 404', true, yield* rowUnchanged(world, id, rowBefore));

              // The transfer breaks halfway: the client never gets a clean end, and never a short "success".
              faults.setRules([{ fault: { after: 200_000, kind: 'truncate-body' }, method: 'GET' }]);
              const truncated = yield* edge.open({
                actor: reader,
                headers: { 'x-correlation-id': 'e2e-truncated' },
                method: 'GET',
                path: `/core/media/assets/${id}/content`,
              });
              const ended = yield* readToEnd(truncated);
              observeOutcome(ctx, 'truncated transfer ends without a clean end', true, Exit.isFailure(ended));
              observeOutcome(ctx, 'row unchanged by the truncation', true, yield* rowUnchanged(world, id, rowBefore));

              // The provider is back: the very same asset downloads again, byte for byte.
              faults.setRules([]);
              observeContent(
                ctx,
                'download once the provider is back',
                bytes,
                (yield* downloadOf(edge, reader, id)).bytes,
              );
              observeOutcome(ctx, 'several faults were injected', true, faults.injected().length > 2);
            }),
          ),
        ),
    );

    suite.effect(
      'bytes that do not match the declared identity are refused as a conflict and never become ready: nothing downloads and no hash is published',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* mismatchedUpload() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const declared = patternBytes(4096);
              const delivered = patternBytes(4096).map((byte, index) => (index === 4000 ? (byte + 1) % 256 : byte));
              const id = (yield* reserve(world, uploader, declared, { idempotencyKey: 'mismatch-1' })).mediaAssetRef
                .resourceId;

              // Same size, one different byte: the real hash of the body is not the declared one.
              const refused = yield* putBytes(edge, uploader, id, new Uint8Array(delivered));
              // A body that is not the declared identity is refused as a conflict before anything is sealed.
              observeOutcome(ctx, 'byte upload with a SHA-256 mismatch', 409, refused.status);
              observeOutcome(
                ctx,
                'mismatch answer says ready',
                false,
                /"processingStatus":"ready"/u.test(textOf(refused.bytes)),
              );
              const row = yield* rowOf(world, id);
              observeOutcome(ctx, 'row after the SHA-256 mismatch', 'uploaded', row?.processing_status ?? 'MISSING');
              observeOutcome(
                ctx,
                'mismatched asset is sealed',
                false,
                row === undefined ? 'MISSING' : (row.sealed_at ?? null) !== null,
              );
              // Never a false ready: no download, and the metadata publishes no verified size or hash.
              observeOutcome(
                ctx,
                'download after the SHA-256 mismatch',
                409,
                (yield* downloadOf(edge, reader, id)).status,
              );
              const metadata = yield* metadataOf(edge, reader, id);
              observeFields(ctx, 'metadata after the SHA-256 mismatch', { contentVerified: false }, metadata.json);
              observeOutcome(
                ctx,
                'metadata publishes the declared SHA-256',
                false,
                textOf(metadata.bytes).includes(digestOf(declared)),
              );
              // The declared bytes themselves still complete the same asset.
              const retried = yield* putBytes(edge, uploader, id, declared);
              observeOutcome(ctx, 'retry with the declared bytes', 200, retried.status);
              observeContent(ctx, 'download after the retry', declared, (yield* downloadOf(edge, reader, id)).bytes);
              observeOutcome(ctx, 'asset rows after the retry', 1, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect(
      'a ready asset whose stored bytes are replaced is never delivered as ready bytes, and the proven corruption closes it as failed through the bound integrity workload (CONTROLLED FAULT INJECTION: out-of-band replacement at the emulator)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* corruptedAfterReady() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const asker = person(world, 'currentOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              yield* world.grant(asker, [MEDIA_CAPABILITIES.current]);
              // The operator's enrolment of the one workload that may record proven corruption, and nothing else.
              yield* world.bindSystemWorkload('core.media.integrity');
              const edge = yield* world.shell;
              const original = patternBytes(786_433);
              const id = yield* readyAsset(world, edge, original, 'corrupt-1');
              const ref = refOf(world.tenantId, id);
              const before = yield* rowOf(world, id);
              observeOutcome(ctx, 'row before the replacement', 'ready', before?.processing_status ?? 'MISSING');
              observeOutcomes(
                ctx,
                'Current before the replacement',
                ['AVAILABLE'],
                yield* currentKindsOf(world, asker, ref),
              );
              // Same size, other bytes: only the digest can tell.
              const substituted = patternBytes(786_433).map((byte, index) =>
                index === 786_000 ? (byte + 1) % 256 : byte,
              );
              yield* world.replaceStoredObject(id, substituted);

              const response = yield* edge.open({
                actor: reader,
                headers: { 'x-correlation-id': 'e2e-corrupt' },
                method: 'GET',
                path: `/core/media/assets/${id}/content`,
              });
              const ended = yield* readToEnd(response);
              // The transfer starts, and it is stopped without a clean end at the proof of corruption.
              observeOutcome(ctx, 'download of replaced bytes starts', 200, response.status);
              observeOutcome(ctx, 'that transfer ends without a clean end', true, Exit.isFailure(ended));

              // The proof is recorded: the asset is failed, and keeps the identity the corruption was measured against.
              const after = yield* rowOf(world, id);
              observeOutcome(ctx, 'row after the proven corruption', 'failed', after?.processing_status ?? 'MISSING');
              observeOutcome(
                ctx,
                'sealed identity and storage key unchanged',
                true,
                after?.byte_size === before?.byte_size &&
                  after?.content_sha256 === before?.content_sha256 &&
                  after?.storage_key === before?.storage_key,
              );
              expect(after).toMatchObject({
                byte_size: before?.byte_size,
                content_sha256: before?.content_sha256,
                storage_key: before?.storage_key,
              });
              // A failed asset is never delivered or vouched for again: nothing downloads, Current is no longer AVAILABLE.
              observeOutcome(ctx, 'download of the failed asset', 409, (yield* downloadOf(edge, reader, id)).status);
              const failedMetadata = yield* metadataOf(edge, reader, id);
              observeOutcome(ctx, 'metadata of the failed asset', 200, failedMetadata.status);
              observeFields(ctx, 'metadata of the failed asset', { processingStatus: 'failed' }, failedMetadata.json);
              observeOutcomes(
                ctx,
                'Current of the failed asset',
                ['CURRENT_UNVERIFIED'],
                yield* currentKindsOf(world, asker, ref),
              );
            }),
          ),
        ),
    );

    suite.effect(
      'a same-length substitution that nobody downloaded is not AVAILABLE Current: the pin recorded at confirm no longer matches the stored object, and Current changes nothing (CONTROLLED FAULT INJECTION: out-of-band replacement at the emulator)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* substitutedBeforeAnyDownload() {
              const uploader = person(world, 'uploader');
              const asker = person(world, 'currentOnly');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(asker, [MEDIA_CAPABILITIES.current]);
              const edge = yield* world.shell;
              const original = patternBytes(786_433);
              const id = yield* readyAsset(world, edge, original, 'swap-1');
              const ref = refOf(world.tenantId, id);
              const before = yield* rowOf(world, id);
              // The confirm step recorded the provider's pin of the object whose digest it verified.
              observeOutcome(
                ctx,
                'confirm recorded an ETag pin',
                true,
                (before?.storage_object_version_ref ?? '').startsWith('etag:'),
              );
              const kinds = () => currentKindsOf(world, asker, ref);
              observeOutcomes(ctx, 'Current before any change', ['AVAILABLE'], yield* kinds());

              // The same bytes written again are the same stored content: the pin matches, so no false alarm.
              yield* world.replaceStoredObject(id, original);
              observeOutcomes(ctx, 'Current after the same bytes are written again', ['AVAILABLE'], yield* kinds());

              // Same size, other bytes, never downloaded: the pin is the only thing a stat can compare.
              const substituted = original.map((byte, index) => (index === 786_000 ? (byte + 1) % 256 : byte));
              yield* world.replaceStoredObject(id, substituted);
              observeOutcomes(ctx, 'Current after a same length substitution', ['CURRENT_UNVERIFIED'], yield* kinds());

              // Current only withholds the vouching: it proves nothing and records nothing.
              const after = yield* rowOf(world, id);
              observeOutcome(ctx, 'row after Current', 'ready', after?.processing_status ?? 'MISSING');
              observeOutcome(
                ctx,
                'version pin unchanged by Current',
                true,
                after?.storage_object_version_ref === before?.storage_object_version_ref,
              );
              observeOutcome(ctx, 'integrity Action runs', 0, yield* integrityInvocationCount(world));
            }),
          ),
        ),
    );

    suite.effect(
      'the integrity workload principal can record corruption and nothing else: it cannot rename, download or read Current (least privilege)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* integrityWorkloadIsLeastPrivilege() {
              const uploader = person(world, 'uploader');
              yield* world.grant(uploader, uploaderCapabilities);
              const { principal } = yield* world.bindSystemWorkload('core.media.integrity');
              const edge = yield* world.shell;
              const bytes = patternBytes(4099);
              const id = yield* readyAsset(world, edge, bytes, 'least-privilege');
              const ref = refOf(world.tenantId, id);

              // It is a real, active, bound principal, yet no other capability admits it.
              const renameCode = yield* failureCodeOf(
                world.withStorage(
                  world.actions.runAction({
                    payload: { displayFilename: 'renamed-by-workload.pdf', mediaAssetRef: ref },
                    principal,
                    registration: renameDisplayFilenameAction,
                    transport: { correlationId: 'e2e-workload-rename', idempotencyKey: 'workload-rename' },
                  }),
                ),
              );
              observeOutcome(ctx, 'rename by the integrity workload', 'action_permission_denied', renameCode);
              observeOutcome(
                ctx,
                'Current by the integrity workload',
                'ReadPermissionDenied',
                yield* failureTagOf(
                  world.withStorage(
                    world.reads.runRead({
                      input: { mediaAssetRefs: [ref] },
                      principal,
                      registration: assetCurrentRead,
                      transport: { correlationId: 'e2e-workload-current' },
                    }),
                  ),
                ),
              );
              observeOutcome(
                ctx,
                'download by the integrity workload',
                'ReadPermissionDenied',
                yield* failureTagOf(
                  world
                    .withStorage(
                      world.reads.runRead({
                        input: { mediaAssetRef: ref },
                        principal,
                        registration: assetDownloadRead,
                        transport: { correlationId: 'e2e-workload-download' },
                      }),
                    )
                    .pipe(Effect.provideService(MediaDownloadSource, { offer: () => Effect.void })),
                ),
              );
              observeOutcome(ctx, 'row after the three refusals', 'ready', yield* rowStateOf(world, id));
            }),
          ),
        ),
    );

    suite.effect(
      'an ambiguous enrolment, or one that exists only in another tenant, records nothing: the asset stays ready and nothing was run',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* enrolmentThatIsNotExactlyOne() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const original = patternBytes(70_001);
              const id = yield* readyAsset(world, edge, original, 'corrupt-enrolment');
              yield* world.replaceStoredObject(
                id,
                patternBytes(70_001).map((byte, index) => (index === 70_000 ? (byte + 1) % 256 : byte)),
              );
              const invocationsBefore = yield* integrityInvocationCount(world);
              const corruptDownload = () =>
                edge
                  .open({ actor: reader, method: 'GET', path: `/core/media/assets/${id}/content` })
                  .pipe(Effect.flatMap(readToEnd));

              // Bound only in the foreign tenant: this tenant has no enrolment, so the finding is not recorded.
              const foreignOwner = yield* needed(world.foreign.get('owner'), 'foreign owner');
              yield* world.enrolSystemWorkload('core.media.integrity', foreignOwner.tenantId);
              observeOutcome(
                ctx,
                'enrolled elsewhere, transfer aborted',
                true,
                Exit.isFailure(yield* corruptDownload()),
              );
              observeOutcome(ctx, 'enrolled elsewhere, row', 'ready', yield* rowStateOf(world, id));

              // A principal enrolled for another job holds the workload here: it is no integrity enrolment.
              yield* world.enrolSystemWorkload('core.media.integrity', world.tenantId, {
                systemWorkloadKey: 'core.media.fixture-other-job',
              });
              observeOutcome(
                ctx,
                'other job enrolled, transfer aborted',
                true,
                Exit.isFailure(yield* corruptDownload()),
              );
              observeOutcome(ctx, 'other job enrolled, row', 'ready', yield* rowStateOf(world, id));
              observeOutcome(
                ctx,
                'integrity Action runs added',
                0,
                (yield* integrityInvocationCount(world)) - invocationsBefore,
              );
            }),
          ),
        ),
    );

    suite.effect(
      'proven corruption with no bound integrity workload still aborts the transfer and records nothing: the asset stays ready (fail closed)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* corruptionWithoutWorkload() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const original = patternBytes(70_001);
              const id = yield* readyAsset(world, edge, original, 'corrupt-unbound');
              yield* world.replaceStoredObject(
                id,
                patternBytes(70_001).map((byte, index) => (index === 70_000 ? (byte + 1) % 256 : byte)),
              );
              const response = yield* edge.open({
                actor: reader,
                method: 'GET',
                path: `/core/media/assets/${id}/content`,
              });
              observeOutcome(ctx, 'no workload, transfer aborted', true, Exit.isFailure(yield* readToEnd(response)));
              observeOutcome(ctx, 'no workload, row', 'ready', yield* rowStateOf(world, id));
            }),
          ),
        ),
    );

    suite.effect(
      'a database that refuses the confirm write after the bytes are stored ends unconfirmed and retryable, and the retry completes the one asset (CONTROLLED FAULT INJECTION: a trigger refuses the ready write)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* databaseRefusesConfirm() {
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(70_001);
              const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'db-refuses-1' })).mediaAssetRef
                .resourceId;
              yield* world.admin.unsafe(
                `create function core.d20_e2e_refuse_ready() returns trigger language plpgsql as $$ begin raise exception 'controlled fault: the ready write is refused'; end $$`,
              );
              yield* world.admin.unsafe(
                `create trigger d20_e2e_refuse_ready before update on core.media_assets for each row when (new.processing_status = 'ready') execute function core.d20_e2e_refuse_ready()`,
              );
              const refused = yield* putBytes(edge, uploader, id, bytes);
              yield* world.admin.unsafe('drop trigger d20_e2e_refuse_ready on core.media_assets');
              observeOutcome(ctx, 'database refuses the confirm write', 503, refused.status);
              observeOutcome(ctx, 'row after the refused write', 'uploaded', yield* rowStateOf(world, id));
              observeOutcome(
                ctx,
                'download after the refused write',
                409,
                (yield* downloadOf(edge, reader, id)).status,
              );

              // The bytes are in the object store already; the retry confirms them as the original intent.
              const retried = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'retry once the database accepts', 200, retried.status);
              observeOutcome(ctx, 'row after the retry', 'ready', yield* rowStateOf(world, id));
              observeOutcome(ctx, 'asset rows after the retry', 1, (yield* rowsOf(world)).length);
              observeContent(ctx, 'download after the retry', bytes, (yield* downloadOf(edge, reader, id)).bytes);
            }),
          ),
        ),
    );

    suite.effect(
      'a reconnect decides the confirm capability afresh: after the real revoke the retry is refused, and a new grant lets it complete (CONTROLLED FAULT INJECTION: answer lost and read-back unreachable)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* reconnectWithFreshAuthorization() {
              const { faults } = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              const grant = yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(70_001);
              const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'reconnect-1' })).mediaAssetRef
                .resourceId;
              faults.setRules([
                { fault: { kind: 'drop-answer-after-commit' }, method: 'PUT' },
                { fault: { kind: 'reset-before' }, method: 'GET', times: 50 },
                { fault: { kind: 'reset-before' }, method: 'HEAD', times: 50 },
              ]);
              observeOutcome(ctx, 'uncertain write', 503, (yield* putBytes(edge, uploader, id, bytes)).status);
              faults.setRules([]);

              yield* world.revoke(grant.incarnationId);
              const refused = yield* putBytes(edge, uploader, id, bytes);
              observeOutcome(ctx, 'retry after the revoke', 403, refused.status);
              observeOutcome(ctx, 'row after the refused retry', 'uploaded', yield* rowStateOf(world, id));

              yield* world.grant(uploader, uploaderCapabilities);
              observeOutcome(ctx, 'retry after a new grant', 200, (yield* putBytes(edge, uploader, id, bytes)).status);
              observeContent(ctx, 'download after the new grant', bytes, (yield* downloadOf(edge, reader, id)).bytes);
              observeOutcome(ctx, 'asset rows after the reconnect', 1, (yield* rowsOf(world)).length);
            }),
          ),
        ),
    );

    suite.effect(
      'concurrent recovery of one uncertain upload ends with exactly one confirmed asset and only typed answers (CONTROLLED FAULT INJECTION: answer lost and read-back unreachable)',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* concurrentRecovery() {
              const { faults } = yield* requireFaultInjection(ctx, world);
              const uploader = person(world, 'uploader');
              const reader = person(world, 'downloader');
              yield* world.grant(uploader, uploaderCapabilities);
              yield* world.grant(reader, readerCapabilities);
              const edge = yield* world.shell;
              const bytes = patternBytes(262_147);
              const id = (yield* reserve(world, uploader, bytes, { idempotencyKey: 'concurrent-1' })).mediaAssetRef
                .resourceId;
              faults.setRules([
                { fault: { kind: 'drop-answer-after-commit' }, method: 'PUT' },
                { fault: { kind: 'reset-before' }, method: 'GET', times: 50 },
                { fault: { kind: 'reset-before' }, method: 'HEAD', times: 50 },
              ]);
              observeOutcome(ctx, 'uncertain write', 503, (yield* putBytes(edge, uploader, id, bytes)).status);
              faults.setRules([]);

              // Four clients recover the same attempt at once.
              const answers = yield* Effect.all(
                [1, 2, 3, 4].map(() => putBytes(edge, uploader, id, bytes)),
                { concurrency: 4 },
              );
              // Which client wins is not fixed, so each label keeps the status that client was given.
              for (const [client, { status }] of answers.entries()) {
                observeOutcome(
                  ctx,
                  `concurrent recovery client ${client + 1} got ${status}, a typed answer`,
                  true,
                  [200, 409, 503].includes(status),
                );
              }
              observeOutcome(
                ctx,
                'concurrent recovery has a successful client',
                true,
                answers.some(({ status }) => status === 200),
              );
              observeOutcome(ctx, 'asset rows after concurrent recovery', 1, (yield* rowsOf(world)).length);
              observeOutcome(ctx, 'row after concurrent recovery', 'ready', yield* rowStateOf(world, id));
              observeContent(
                ctx,
                'download after concurrent recovery',
                bytes,
                (yield* downloadOf(edge, reader, id)).bytes,
              );
            }),
          ),
        ),
    );
  },
);
