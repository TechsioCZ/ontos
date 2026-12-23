import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Schema } from 'effect';
import { expect, it, rs } from 'effect-rstest';

import { verifyRestoredMedia } from '../../../../scripts/verify-restored-media.mts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import {
  deriveMediaDisposalMarkerKey,
  deriveMediaStorageKey,
} from '../../../../packages/core-runtime/src/media/storage-key.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { observeOutcome } from '../../../../scripts/integration/support/core-media-observations.mts';
import { accessAdminTemplateLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import {
  disposalDecision,
  disposeOverHttp,
  downloadOf,
  needed,
  patternBytes,
  putBytes,
  reserveOverHttp,
  textOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the real composition (#1558, #1792, ADR-0042): the restore runbook of
 * CORE_MEDIA.md for disposed content, with its own two queries, the real verification pass and the real disposal route
 * of the production Shell under a restore hold, on real PostgreSQL and an S3-compatible EMULATOR (MinIO, NOT R2).
 * A rollback is SIMULATED one store at a time: the database by putting back the rows a disposal changed (its Action and
 * audit records stay), the object store by putting the object back and removing the marker. No backup is taken and no
 * restore tool runs. A rollback of both stores together is not covered, because nothing can detect it.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const HOLD_KEY = 'CORE_MEDIA_RESTORE_HOLD';
const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** The two queries the runbook gives the operator, taken from the document itself. */
const runbookQueries = Effect.gen(function* readRunbook() {
  const fileSystem = yield* FileSystem.FileSystem;
  const document = yield* fileSystem.readFileString(
    new URL('../../../../docs/architecture/CORE_MEDIA.md', import.meta.url).pathname,
  );
  const blocks = [...document.matchAll(/```sql\n(?<sql>[\s\S]*?)```/gu)].map((block) =>
    (block.groups?.['sql'] ?? '').trim().replace(/;$/u, ''),
  );
  return {
    disposals: yield* needed(
      blocks.find((sql) => sql.includes('from core.media_asset_disposals')),
      'disposal query of the runbook',
    ),
    manifest: yield* needed(
      blocks.find((sql) => sql.includes('json_build_object')),
      'manifest query of the runbook',
    ),
  };
}).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

const ofTenant = (sql: string, tenantId: string) => sql.replace('<tenant uuid>', tenantId);

/** Exports the manifest as the runbook says and runs the pass over it. */
const runPass = Effect.fn('CoreMediaRestoreE2e.pass')(function* runPass(world: MediaE2eWorld) {
  const { manifest } = yield* runbookQueries;
  const rows = yield* world.admin
    .unsafe<{ readonly line: string }>(
      `select exported.json_build_object::text as line from (${ofTenant(manifest, world.tenantId)}) exported`,
    )
    .pipe(Effect.orDie);
  return yield* world.withStorage(verifyRestoredMedia(rows.map(({ line }) => line).join('\n'))).pipe(Effect.orDie);
});

const reportOf = (pass: Effect.Success<ReturnType<typeof runPass>>, mediaAssetId: string) =>
  pass.reports.find((report) => report.mediaAssetId === mediaAssetId);

/** A Shell that boots with every tenant held, as runbook step 1 requires; the process environment is put back. */
const heldShell = (world: MediaE2eWorld) =>
  Effect.acquireRelease(
    Effect.sync(() => rs.stubEnv(HOLD_KEY, jsonText([{ tenantId: '*' }]))),
    () => Effect.sync(() => rs.unstubAllEnvs()),
  ).pipe(Effect.andThen(world.shell));

const openScene = Effect.fn('CoreMediaRestoreE2e.scene')(function* openScene(world: MediaE2eWorld) {
  const uploader = yield* needed(world.people.get('uploader'), 'uploader');
  const disposer = yield* needed(world.people.get('metadataOnly'), 'disposer');
  const reader = yield* needed(world.people.get('downloader'), 'downloader');
  yield* world.grant(uploader, [MEDIA_CAPABILITIES.upload, MEDIA_CAPABILITIES.confirm]);
  yield* world.grant(disposer, [MEDIA_CAPABILITIES.dispose, MEDIA_CAPABILITIES.recordDisposal]);
  yield* world.grant(reader, [MEDIA_CAPABILITIES.download]);
  const edge = yield* world.shell;
  return { disposer, edge, reader, uploader };
});

const MEDIA_ID = /"resourceId":"(?<id>[0-9a-f-]{36})"/u;

/** A sealed asset, then disposed of through the route: its content, id and keys, and its row as it was before. */
const disposedAsset = Effect.fn('CoreMediaRestoreE2e.disposed')(function* disposedAsset(
  world: MediaE2eWorld,
  scene: { readonly disposer: E2eActor; readonly edge: ShellEdge; readonly uploader: E2eActor },
  name: string,
) {
  const bytes = patternBytes(4096 + name.length);
  const reserved = yield* reserveOverHttp(scene.edge, scene.uploader, bytes, {
    displayFilename: `${name}.pdf`,
    idempotencyKey: `${name}-reserve`,
  });
  expect(reserved.status, textOf(reserved.bytes)).toBe(200);
  const id = yield* needed(MEDIA_ID.exec(textOf(reserved.bytes))?.groups?.['id'], 'reserved asset id');
  expect((yield* putBytes(scene.edge, scene.uploader, id, bytes)).status).toBe(200);
  const [before] = yield* world.admin
    .unsafe<{ readonly row: string }>(
      'select to_jsonb(asset)::text as row from core.media_assets asset where media_asset_id = $1',
      [id],
    )
    .pipe(Effect.orDie);
  const backup = yield* needed(before?.row, 'row backup');
  const disposed = yield* disposeOverHttp(scene.edge, scene.disposer, id, `${name}-dispose`);
  expect(disposed.json).toMatchObject({ status: 'succeeded' });
  const identity = { mediaAssetId: id, tenantId: world.tenantId };
  return {
    backup,
    bytes,
    content: deriveMediaStorageKey(identity),
    id,
    marker: deriveMediaDisposalMarkerKey(identity),
  };
});

const isStored = (world: MediaE2eWorld, key: ReturnType<typeof deriveMediaStorageKey>) =>
  world.storage.stat(key).pipe(
    Effect.as(true),
    Effect.catchTag('ObjectStorageObjectMissing', () => Effect.succeed(false)),
    Effect.orDie,
  );

const namesOf = (world: MediaE2eWorld, mediaAssetId: string) =>
  world.admin
    .unsafe<{ readonly display_filename: string; readonly disposed: boolean }>(
      `select display_filename, content_disposal_requested_at is not null as disposed
        from core.media_assets where tenant_id = $1 and media_asset_id = $2`,
      [world.tenantId, mediaAssetId],
    )
    .pipe(
      Effect.map((rows) => rows[0]),
      Effect.orDie,
    );

it.layer(accessAdminTemplateLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media restore of disposed content end to end: report, then execute the disposal again',
  (suite) => {
    suite.effect('database rolled back: the marker reports it and a new request with the decision repairs it', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* databaseRollback() {
            const scene = yield* openScene(world);
            const asset = yield* disposedAsset(world, scene, 'database');
            expect((yield* runPass(world)).summary).toMatchObject({ everyAssetAccountedFor: true });
            // The database goes back to before the disposal; the object store stays.
            yield* world.admin
              .unsafe('delete from core.media_asset_disposals where media_asset_id = $1', [asset.id])
              .pipe(Effect.orDie);
            yield* world.admin
              .unsafe(
                `update core.media_assets asset set content_disposal_requested_at = backup.content_disposal_requested_at,
                   display_filename = backup.display_filename, original_filename = backup.original_filename,
                   external_source_ref = backup.external_source_ref, updated_at = backup.updated_at
                 from jsonb_populate_record(null::core.media_assets, $1::jsonb) backup
                 where asset.media_asset_id = backup.media_asset_id`,
                [asset.backup],
              )
              .pipe(Effect.orDie);
            expect(yield* namesOf(world, asset.id)).toEqual({ display_filename: 'database.pdf', disposed: false });

            const edge = yield* heldShell(world);
            observeOutcome(ctx, 'held download', 503, (yield* downloadOf(edge, scene.reader, asset.id)).status);
            const found = yield* runPass(world);
            observeOutcome(
              ctx,
              'pass report',
              'marker_without_disposal',
              reportOf(found, asset.id)?.status ?? 'MISSING',
            );
            expect(found.summary.everyAssetAccountedFor).toBe(false);
            // The pass repaired nothing.
            expect(yield* namesOf(world, asset.id)).toMatchObject({ disposed: false });

            // The restored database has no disposal row: the decision comes from outside it.
            const again = yield* disposeOverHttp(
              edge,
              scene.disposer,
              asset.id,
              'database-restored',
              disposalDecision(),
            );
            expect(again.status).toBe(200);
            expect(again.json).toMatchObject({ status: 'succeeded' });
            expect(yield* namesOf(world, asset.id)).toEqual({ display_filename: 'erased', disposed: true });
            const clean = yield* runPass(world);
            expect(reportOf(clean, asset.id)).toMatchObject({ status: 'erased' });
            expect(clean.summary.everyAssetAccountedFor).toBe(true);
          }),
        ),
      ),
    );

    suite.effect('object store rolled back: content is reported, and the recorded decision erases it again', (ctx) =>
      withMediaE2eWorld(ctx, platform, (world) =>
        Effect.scoped(
          Effect.gen(function* objectStoreRollback() {
            const scene = yield* openScene(world);
            const unmarked = yield* disposedAsset(world, scene, 'unmarked');
            const marked = yield* disposedAsset(world, scene, 'marked');
            const assets = [unmarked, marked];
            // The store goes back to before the disposals: the content returns, and one marker is not there yet.
            for (const asset of assets) {
              yield* world.replaceStoredObject(asset.id, asset.bytes);
            }
            // The adapter never erases a marker, so the older store is made by hand.
            yield* world.removeStoredObject(unmarked.marker);
            expect(yield* isStored(world, unmarked.marker)).toBe(false);

            const edge = yield* heldShell(world);
            const found = yield* runPass(world);
            for (const asset of assets) {
              observeOutcome(
                ctx,
                'pass report',
                'erased_content_present',
                reportOf(found, asset.id)?.status ?? 'MISSING',
              );
              expect(reportOf(found, asset.id)?.reason).toBeUndefined();
              // Read-only: what the restore left is still there.
              expect(yield* isStored(world, asset.content)).toBe(true);
            }
            expect(yield* isStored(world, unmarked.marker)).toBe(false);
            expect(found.summary.everyAssetAccountedFor).toBe(false);

            const { disposals } = yield* runbookQueries;
            const recorded = yield* world.admin
              .unsafe<{
                readonly blocker_assessed_by_ref: string;
                readonly decision_ref: string;
                readonly decision_revision: number;
                readonly media_asset_id: string;
              }>(ofTenant(disposals, world.tenantId))
              .pipe(Effect.orDie);
            for (const asset of assets) {
              const row = yield* needed(
                recorded.find((candidate) => candidate.media_asset_id === asset.id),
                'recorded disposal',
              );
              const again = yield* disposeOverHttp(edge, scene.disposer, asset.id, `${asset.id}-restored`, {
                blockerAssessment: { assessedByRef: row.blocker_assessed_by_ref, blockers: [] },
                decisionRef: row.decision_ref,
                decisionRevision: row.decision_revision,
                disposition: 'DELETE',
              });
              expect(again.status).toBe(200);
              expect(again.json).toMatchObject({ status: 'succeeded' });
              expect(yield* isStored(world, asset.content)).toBe(false);
              expect(yield* isStored(world, asset.marker)).toBe(true);
            }
            const clean = yield* runPass(world);
            expect(clean.summary).toMatchObject({ everyAssetAccountedFor: true, total: assets.length });
            expect(clean.summary.counts.erased).toBe(assets.length);
          }),
        ),
      ),
    );
  },
);
