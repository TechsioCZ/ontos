import { sha256 } from '@noble/hashes/sha2.js';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer, Option, Result, Schema, Stream } from 'effect';
import { Base64, Hex } from 'effect/encoding';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { coreRelations } from '../../src/db/schema.ts';
import type { CoreTransaction } from '../../src/db/types.ts';
import { disposeMediaContent } from '../../src/media/disposal-executor.ts';
import { disposalRecording } from '../../src/media/disposal-proof.ts';
import { mediaAssetRefFor, TenantMediaAssetKeySchema } from '../../src/media/identity.ts';
import { imageStageOwner } from '../../src/media/image-stage.ts';
import { inspectImageStages } from '../../src/media/image-stage-inspect.ts';
import {
  inspectLinkedMediaImage,
  prepareLinkedMediaImage,
  relinkMediaToResource,
  selectLinkedMediaRendition,
  storeLinkedMediaImage,
} from '../../src/media/media-image-store.ts';
import { mediaStoreUnavailable } from '../../src/media/media-store-unavailable.ts';
import {
  ImageObjectStorage,
  ObjectStorage,
  ObjectStorageNetworkError,
  ObjectStorageObjectExists,
} from '../../src/media/object-storage.ts';
import type { ObjectStorageService } from '../../src/media/object-storage.ts';
import { MediaRestoreHold, makeMediaRestoreHold, parseRestoreHold } from '../../src/media/restore-hold.ts';
import { MediaStageAdmission } from '../../src/media/stage-admission.ts';
import type { MediaStageWrite } from '../../src/media/stage-admission.ts';
import { deriveMediaDisposalMarkerKey, deriveMediaRenditionKey } from '../../src/media/storage-key.ts';
import { makeInMemoryObjectStorage } from '../../src/testing/media-object-storage.ts';
import { mediaRestoreHoldReleasedLayer } from '../../src/testing/media-restore-hold.ts';
import { scriptedPgClientLayer, testSqlConnection } from '../../src/testing/scripted-pg-client.ts';

const scope = {
  legalEntityId: '00000000-0000-4000-8000-000000000002',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const mediaAssetId = '00000000-0000-4000-8000-000000000003';
const actionInvocationId = '00000000-0000-4000-8000-000000000004';
const providerId = 'r2-image:0123456789abcdef';
const full = Uint8Array.of(0xff, 0xd8, 0xff, 1);
const thumbnail = Uint8Array.of(0xff, 0xd8, 0xff, 2);
const target = { linkKind: 'image', moduleKey: 'commerce.catalog', resourceId: 'synthetic', resourceType: 'product' };
const image = {
  ...scope,
  mediaAssetId,
  target,
  upload: {
    filename: 'synthetic.jpg',
    full: { contentBase64: Base64.encode(full) },
    thumbnail: { contentBase64: Base64.encode(thumbnail) },
  },
};
const owner = {
  actionInvocationId,
  ingestionSource: 'system' as const,
  principalId: '00000000-0000-4000-8000-000000000005',
};
const page = { limit: 1, tenantId: scope.tenantId };
const fullKey = deriveMediaRenditionKey({ ...image, rendition: 'full' });
const thumbnailKey = deriveMediaRenditionKey({ ...image, rendition: 'thumbnail' });
const failed = new ObjectStorageNetworkError({ code: 'object_storage_network_error', reason: 'test' });
const reserved = [{ mediaAssetId }];
const pending = {
  contentSha256: Hex.encode(sha256(full)),
  disposed: null,
  imageStageOwner: imageStageOwner(target),
  imageStageProvider: providerId,
  imageStageThumbnailSha256: Hex.encode(sha256(thumbnail)),
  legalEntityId: scope.legalEntityId,
  processingStatus: 'uploaded',
  sealedAt: null,
};
const reportRow = {
  disposed: null,
  expectsThumbnail: pending.imageStageThumbnailSha256,
  mediaAssetId,
  provider: providerId,
  repeated: false,
  review: false,
  source: providerId,
  storageKey: fullKey,
};
const isGet = (call: { readonly operation: string }) => call.operation === 'get';
const scoped = (tx: CoreTransaction) => ({
  insert: tx.insert.bind(tx),
  scope,
  select: tx.select.bind(tx),
  update: tx.update.bind(tx),
});

// Exercise the real Drizzle SQL generation, transaction controls and result decoders, not a local database.
const fixture = Effect.fn('StageTest.fixture')(function* fixture(rows: readonly (readonly object[])[]) {
  const statements: string[] = [];
  const bindings: (readonly unknown[])[] = [];
  let offset = 0;
  const conn = testSqlConnection((query, params) => {
    statements.push(query);
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(query)) {
      return Effect.succeed([]);
    }
    bindings.push(params);
    const response = rows[offset];
    offset += 1;
    return response === undefined ? Effect.die('Unexpected query') : Effect.succeed(response);
  });
  const pg = scriptedPgClientLayer(Effect.succeed(conn)).pipe(Layer.provide(Reactivity.layer));
  const db = yield* makeWithDefaults({ relations: coreRelations }).pipe(Effect.provide(yield* Layer.build(pg)));
  const storage = yield* makeInMemoryObjectStorage({ providerId });
  const record = (write: MediaStageWrite) =>
    db.transaction((tx) => write(scoped(tx), actionInvocationId)).pipe(Effect.mapError(mediaStoreUnavailable));
  const prepare = (override: Partial<ObjectStorageService> = {}, single = false) =>
    prepareLinkedMediaImage(
      single ? { ...image, upload: { filename: image.upload.filename, full: image.upload.full } } : image,
    ).pipe(
      Effect.provideService(MediaStageAdmission, { allows: () => Effect.succeed(true), record }),
      Effect.provideService(ObjectStorage, { ...storage.service, conditionalCreate: true, ...override }),
    );
  return { bindings, db, prepare, statements, storage };
});

it.layer(mediaRestoreHoldReleasedLayer)('Image stage accounting', (suite) => {
  suite.effect(
    'conflict or disposal at reservation blocks all provider I/O; no filename or bytes become the identity',
    () =>
      Effect.gen(function* conflict() {
        const { bindings, prepare, statements, storage } = yield* fixture([[]]);
        expect((yield* Effect.flip(prepare())).code).toBe('media_store_unavailable');
        expect(statements.at(-1)).toBe('ROLLBACK');
        expect(statements[1]).toContain('on conflict ("media_asset_id") do update set');
        expect(statements[1]).toMatch(/where .*"content_disposal_requested_at" is null/u);
        expect(bindings.flat()).toEqual(
          expect.arrayContaining([
            mediaAssetId,
            actionInvocationId,
            scope.tenantId,
            scope.legalEntityId,
            providerId,
            pending.contentSha256,
            pending.imageStageThumbnailSha256,
            pending.imageStageOwner,
            'uploaded',
          ]),
        );
        for (const value of [
          image.upload.filename,
          image.upload.full.contentBase64,
          image.upload.thumbnail.contentBase64,
        ]) {
          expect(bindings.flat()).not.toContain(value);
        }
        expect(yield* storage.calls).toEqual([]);
      }),
  );
  suite.effect(
    'a crash before PUT, lost response, partial pair or lost final admission leaves an observable reservation, never a link',
    () =>
      Effect.gen(function* interrupted() {
        for (const stop of ['before', 'ambiguous', 'partial', 'after'] as const) {
          const { db, prepare, statements, storage } = yield* fixture(
            stop === 'after' ? [reserved, reserved, [reportRow]] : [reserved, [reportRow]],
          );
          const staged = yield* Effect.result(
            prepare({
              put: (request) => {
                expect(statements.at(-1)).toBe('COMMIT');
                if (stop === 'before' || (stop === 'partial' && request.key === thumbnailKey)) {
                  return Effect.fail(failed);
                }
                const put = storage.service.put(request);
                return stop === 'ambiguous' ? put.pipe(Effect.andThen(Effect.fail(failed))) : put;
              },
            }),
          );
          expect(Result.isSuccess(staged)).toBe(stop === 'after');
          const result = yield* inspectImageStages(db, page, storage.service);
          expect(result.pending).toMatchObject([
            {
              full: stop === 'before' ? 'not_observed' : 'present',
              thumbnail: stop === 'after' ? 'present' : 'not_observed',
            },
          ]);
          expect(statements).toHaveLength(stop === 'after' ? 7 : 4);
          expect(statements.at(-1)).toMatch(/^select .*"image_stage_provider" is not null/u);
          expect((yield* storage.calls).some((call) => call.operation === 'erase')).toBe(false);
        }
      }),
  );
  suite.effect(
    'every fresh, reused or mixed pair and single rendition is fenced after GET and under the authorized lock',
    () =>
      Effect.gen(function* fenced() {
        const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
        for (const pair of [[false], [true], [false, false], [true, false], [false, true], [true, true]]) {
          const single = pair.length === 1;
          for (const stop of ['afterRead', 'locked', 'afterCommit', 'allowed'] as const) {
            const { prepare, statements, storage } = yield* fixture([reserved, reserved]);
            for (const [i, reuse] of pair.entries()) {
              if (reuse) {
                yield* storage.service.put({
                  body: Stream.make(i === 0 ? full : thumbnail),
                  contentType: 'image/jpeg',
                  key: i === 0 ? fullKey : thumbnailKey,
                });
              }
            }
            const policy = {
              ...makeMediaRestoreHold(),
              assertReleased: (tenant: string) =>
                storage.calls.pipe(
                  Effect.flatMap((observed) => {
                    const deny =
                      stop === 'afterRead'
                        ? observed.filter(isGet).length === pair.length
                        : (stop === 'locked' && statements.length === 5) ||
                          (stop === 'afterCommit' && statements.length === 6);
                    return deny ? held.assertReleased(tenant) : Effect.void;
                  }),
                ),
            };
            const result = yield* Effect.result(
              prepare(
                {
                  put: (request) =>
                    pair[request.key === fullKey ? 0 : 1] === true
                      ? Effect.fail(
                          new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'exists' }),
                        )
                      : storage.service.put(request),
                },
                single,
              ).pipe(Effect.provideService(MediaRestoreHold, policy)),
            );
            expect(Result.isSuccess(result)).toBe(stop === 'allowed');
            expect((yield* storage.calls).filter(({ operation }) => operation === 'get')).toHaveLength(pair.length);
            expect(statements).toHaveLength(stop === 'afterRead' ? 3 : 6);
            expect(statements.at(-1)).toBe(stop === 'locked' ? 'ROLLBACK' : 'COMMIT');
            if (stop !== 'afterRead') {
              expect(statements[4]).toMatch(
                /on conflict .*where .*"content_disposal_requested_at" is null.*"image_stage_writer_id" =/u,
              );
              expect(statements[4]?.includes('clock_timestamp()')).toBe(!pair.includes(true));
            }
            expect((yield* storage.calls).some(({ operation }) => operation === 'erase')).toBe(false);
          }
        }
      }),
  );
  suite.effect('a hold acquired while awaiting the owner row lock prevents adoption even with an issued receipt', () =>
    Effect.gen(function* deniedAdoption() {
      const { db, prepare, statements } = yield* fixture([reserved, reserved, [pending]]);
      const prepared = yield* prepare();
      const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
      const policy = {
        ...makeMediaRestoreHold(),
        assertReleased: (tenant: string) =>
          statements.at(-1)?.includes('for no key update') === true ? held.assertReleased(tenant) : Effect.void,
      };
      const result = yield* Effect.result(
        db
          .transaction((tx) => storeLinkedMediaImage(scoped(tx), { ...image, ...owner, prepared }))
          .pipe(Effect.provideService(MediaRestoreHold, policy)),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(statements.slice(-2)).toEqual([expect.stringContaining('for no key update'), 'ROLLBACK']);
    }),
  );
  suite.effect('the verified clock is a new committed, same-writer check only after both creates and read-backs', () =>
    Effect.gen(function* proof() {
      const { bindings, prepare, statements, storage } = yield* fixture([reserved, []]);
      expect((yield* Effect.flip(prepare())).code).toBe('media_store_unavailable');
      expect(statements.at(-1)).toBe('ROLLBACK');
      expect(statements[1]).not.toContain('clock_timestamp()');
      expect(statements[4]).toContain('clock_timestamp()');
      expect(statements[4]).toContain('case when not');
      expect(statements[4]).toMatch(
        /where .*"image_stage_writer_id" = .*"image_stage_invocation_id" = .*"image_stage_verified_at" is null/u,
      );
      const first = bindings[0]?.find(
        (value) => Schema.is(Schema.String.check(Schema.isUUID()))(value) && !value.startsWith('00000000-'),
      );
      expect(first).toBeDefined();
      expect(bindings[1]).toContain(first);
      expect((yield* storage.calls).filter(({ operation }) => operation === 'get').map(({ key }) => key)).toEqual([
        fullKey,
        thumbnailKey,
      ]);
      expect((yield* storage.calls).some(({ operation }) => operation === 'erase')).toBe(false);
    }),
  );
  suite.effect('only the exact verified pair past both 24h clocks reaches review, never a settlement or deletion', () =>
    Effect.gen(function* retention() {
      const due = { ...reportRow, review: true };
      const rows = [
        reportRow,
        { ...due, repeated: true },
        { ...due, source: 'database' },
        { ...due, disposed: '2026-01-01T00:00:00Z' },
        { ...due, storageKey: thumbnailKey },
        { ...due, expectsThumbnail: null },
        due,
        due,
      ];
      const { bindings, db, statements, storage } = yield* fixture(rows.map((row) => [row]));
      for (const key of [fullKey, thumbnailKey]) {
        yield* storage.service.put({ body: Stream.make(full), contentType: 'image/jpeg', key });
      }
      for (const row of rows) {
        const report = yield* inspectImageStages(db, page, storage.service);
        expect(report.pending[0]?.retention).toBe(
          row === due && statements.length === rows.length - 1 ? 'review_required' : 'held',
        );
        if (row === due) {
          yield* storage.service.put({
            body: Stream.make(full),
            contentType: 'image/jpeg',
            key: deriveMediaDisposalMarkerKey(image),
          });
        }
      }
      expect(statements.every((statement) => statement.startsWith('select'))).toBe(true);
      const query = statements[0] ?? '';
      expect(query).toContain(`"image_stage_verified_at" <= statement_timestamp() - interval '24 hours'`);
      expect(query).toContain(`"completed_at" <= statement_timestamp() - interval '24 hours'`);
      for (const table of [
        'media_asset_renditions',
        'media_links',
        'media_public_grants',
        'evidence_references',
        'media_asset_disposals',
        'access_proposals',
      ]) {
        expect(query).toContain(`not exists (select 1 from "core"."${table}"`);
      }
      expect(query).toContain('"media_links"."media_asset_id" = "core"."media_assets"."media_asset_id"');
      expect(bindings[0]).toEqual(expect.arrayContaining(['failed', 'rejected', 'uploaded', 'migration']));
      expect((yield* storage.calls).some(({ operation }) => operation === 'erase')).toBe(false);
    }),
  );
  suite.effect(
    'an unsealed stage cannot act as completed upload evidence or be relinked/read; retries must match both hashes and owner',
    () =>
      Effect.gen(function* unsealed() {
        const { db, statements } = yield* fixture([
          [pending],
          [],
          [],
          [pending],
          [pending],
          [pending],
          [pending],
          [{ ...pending, imageStageOwner: 'migration' }],
          [{ ...pending, disposed: '2026-01-01T00:00:00Z' }],
        ]);
        yield* db.transaction((tx) =>
          Effect.gen(function* check() {
            const t = scoped(tx);
            expect(Option.isNone(yield* inspectLinkedMediaImage(t, image))).toBe(true);
            expect(yield* relinkMediaToResource(t, { ...owner, ...image })).toBe(false);
            expect(Option.isNone(yield* selectLinkedMediaRendition(t, { ...image, rendition: 'full' }))).toBe(true);
            for (const attempt of [
              { ...image, upload: { ...image.upload, full: image.upload.thumbnail } },
              { ...image, upload: { ...image.upload, thumbnail: image.upload.full } },
              { ...image, target: { ...target, resourceId: 'different' } },
              { ...image, target: { ...target, resourceType: 'variant' } },
              image,
              image,
            ]) {
              expect((yield* Effect.flip(inspectLinkedMediaImage(t, attempt))).code).toBe('media_content_invalid');
            }
          }),
        );
        for (const query of statements.slice(2, 4)) {
          expect(query).toContain('"sealed_at" is not null');
          expect(query).toContain('"processing_status" =');
        }
        expect(statements.some((query) => query.startsWith('insert'))).toBe(false);
      }),
  );
  suite.effect(
    'a retry re-verifies the first object; only a locked matching reservation can adopt and link both in the owner transaction',
    () =>
      Effect.gen(function* retry() {
        const { db, prepare, statements, storage } = yield* fixture([
          reserved,
          reserved,
          reserved,
          [pending],
          reserved,
          [],
          [],
          [],
        ]);
        yield* Effect.flip(
          prepare({
            put: (request) => (request.key === thumbnailKey ? Effect.fail(failed) : storage.service.put(request)),
          }),
        );
        const prepared = yield* prepare({
          put: (request) =>
            request.key === fullKey
              ? Effect.fail(new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'exists' }))
              : storage.service.put(request),
        });
        const result = yield* db.transaction((tx) =>
          storeLinkedMediaImage(scoped(tx), { ...image, ...owner, prepared }),
        );
        expect(result.contentSha256).toBe(pending.contentSha256);
        expect((yield* storage.calls).filter((call) => call.operation === 'get').map((call) => call.key)).toEqual([
          fullKey,
          fullKey,
          thumbnailKey,
        ]);
        expect(statements.slice(-7)).toEqual([
          'BEGIN',
          expect.stringContaining('for no key update'),
          expect.stringMatching(
            /^update .*case when .*"image_stage_repeated".*"content_disposal_requested_at" is null/u,
          ),
          expect.stringContaining('insert into "core"."media_asset_renditions"'),
          expect.stringContaining('from "core"."media_links"'),
          expect.stringContaining('insert into "core"."media_links"'),
          'COMMIT',
        ]);
      }),
  );
  suite.effect('a disposed or replaced reservation rolls back adoption without removing any in-flight content', () =>
    Effect.gen(function* failedAdopt() {
      const { db, prepare, statements, storage } = yield* fixture([reserved, reserved, [pending], []]);
      const prepared = yield* prepare();
      expect(
        yield* Effect.isFailure(
          db.transaction((tx) => storeLinkedMediaImage(scoped(tx), { ...image, ...owner, prepared })),
        ),
      ).toBe(true);
      expect(statements.at(-1)).toBe('ROLLBACK');
      expect(statements.join(' ')).not.toContain('media_asset_renditions');
      expect((yield* storage.calls).some((call) => call.operation === 'erase')).toBe(false);
    }),
  );
  suite.effect(
    'reconciliation preserves legacy sources, reports uncertain probes and late content under both keys, and respects scope and restore hold',
    () =>
      Effect.gen(function* bounded() {
        const restored = { ...reportRow, disposed: '2026-01-01T00:00:00Z', repeated: true, source: 'database' };
        const { db, statements, storage } = yield* fixture([[restored, reportRow], [restored], [restored]]);
        const held = makeMediaRestoreHold(parseRestoreHold('[{"tenantId":"*"}]'));
        expect(
          yield* Effect.isFailure(
            inspectImageStages(db, page, storage.service).pipe(Effect.provideService(MediaRestoreHold, held)),
          ),
        ).toBe(true);
        for (const limit of [0, 101]) {
          expect(yield* Effect.isFailure(inspectImageStages(db, { ...page, limit }, storage.service))).toBe(true);
        }
        expect(statements).toEqual([]);
        const wrong = yield* inspectImageStages(db, page, {
          ...storage.service,
          providerId: 'r2-image:1111111111111111',
        });
        expect(wrong.nextAfter).toBe(mediaAssetId);
        expect(wrong.pending).toMatchObject([{ full: 'wrong_provider', thumbnail: 'wrong_provider' }]);
        expect(yield* storage.calls).toEqual([]);
        const unknown = yield* inspectImageStages(db, page, { ...storage.service, holds: () => Effect.fail(failed) });
        expect(unknown.pending).toMatchObject([{ full: 'unknown', thumbnail: 'unknown' }]);
        for (const key of [deriveMediaDisposalMarkerKey(image), fullKey, thumbnailKey]) {
          yield* storage.service.put({ body: Stream.make(full), contentType: 'image/jpeg', key });
        }
        const found = yield* inspectImageStages(db, page, storage.service);
        expect(found.pending).toMatchObject([
          {
            disposalRequested: true,
            full: 'present',
            legacy: true,
            marker: 'present',
            repeated: true,
            thumbnail: 'present',
          },
        ]);
        expect(found.pending[0]?.ref).toMatch(/^[a-f0-9]{16}$/u);
        expect(statements.every((query) => query.startsWith('select') && !query.includes('"bytes"'))).toBe(true);
        expect((yield* storage.calls).some((call) => call.operation === 'erase' || call.operation === 'get')).toBe(
          false,
        );
      }),
  );
  suite.effect(
    'an ambiguous PUT still pending at the provider can outlive a verified retry and disposal; subsequent pages still report it',
    () =>
      Effect.gen(function* lateCompletion() {
        const docs = yield* makeInMemoryObjectStorage();
        const ref = mediaAssetRefFor(yield* Schema.decodeUnknownEffect(TenantMediaAssetKeySchema)(image));
        for (const lateKey of [fullKey, thumbnailKey]) {
          const disposed = [{ ...reportRow, disposed: '2026-01-01T00:00:00Z', repeated: true }];
          const { db, prepare, statements, storage } = yield* fixture([
            reserved,
            reserved,
            reserved,
            [pending],
            reserved,
            [],
            [],
            [],
            disposed,
            disposed,
          ]);
          const delayed: Effect.Effect<void>[] = [];
          yield* Effect.flip(
            prepare({
              put: (request) => {
                if (request.key !== lateKey) {
                  return storage.service.put(request);
                }
                // The server received the request, but the client never received an answer.
                delayed.push(storage.service.put(request).pipe(Effect.orDie, Effect.asVoid));
                return Effect.fail(failed);
              },
            }),
          );
          expect(delayed).toHaveLength(1);
          const prepared = yield* prepare({
            put: (request) =>
              request.key === fullKey && lateKey === thumbnailKey
                ? Effect.fail(new ObjectStorageObjectExists({ code: 'object_storage_object_exists', reason: 'exists' }))
                : storage.service.put(request),
          });
          yield* db.transaction((tx) => storeLinkedMediaImage(scoped(tx), { ...image, ...owner, prepared }));
          expect(statements.at(-1)).toBe('COMMIT');
          expect(statements[4]).toMatch(/do update set .*"image_stage_repeated" =/u);
          const observed: string[] = [];
          const persisted: string[] = [];
          const request = { copies: 'not_covered', mediaAssetRef: ref, status: 'requested' } as const;
          const dispose = disposeMediaContent({
            mediaAssetRef: ref,
            record: (finding) =>
              Effect.sync(() => {
                observed.push(finding.status);
                const decision = disposalRecording('requested', finding, true);
                if (decision.persist !== null) {
                  persisted.push(decision.persist);
                }
                return { ...request, imageStagePending: true, status: decision.status, storageProvider: providerId };
              }),
            request: Effect.succeed(request),
          }).pipe(
            Effect.provideService(ObjectStorage, docs.service),
            Effect.provideService(ImageObjectStorage, storage.service),
          );
          expect(yield* dispose).toEqual({ ...request, status: 'indeterminate' });
          expect(yield* dispose).toEqual({ ...request, status: 'indeterminate' });
          expect(observed).toEqual(['requested', 'indeterminate', 'requested', 'indeterminate']);
          expect(persisted).toEqual(['indeterminate', 'indeterminate']);
          const before = yield* inspectImageStages(db, page, storage.service);
          expect(before.pending).toMatchObject([
            {
              disposalRequested: true,
              full: 'not_observed',
              marker: 'present',
              repeated: true,
              thumbnail: 'not_observed',
            },
          ]);
          yield* Effect.all(delayed, { concurrency: 1 });
          const after = yield* inspectImageStages(db, page, storage.service);
          expect(after.pending).toMatchObject([
            {
              disposalRequested: true,
              full: lateKey === fullKey ? 'present' : 'not_observed',
              marker: 'present',
              repeated: true,
              thumbnail: lateKey === thumbnailKey ? 'present' : 'not_observed',
            },
          ]);
          expect(Option.isSome(yield* storage.peek(lateKey))).toBe(true);
          expect(statements.slice(-2).every((query) => query.startsWith('select'))).toBe(true);
          // Even a new authorized attempt after the late arrival cannot discharge the unresolved stage.
          expect((yield* dispose).status).toBe('indeterminate');
          expect(persisted).toEqual(['indeterminate', 'indeterminate', 'indeterminate']);
        }
        expect(yield* docs.calls).toEqual([]);
      }),
  );
});
