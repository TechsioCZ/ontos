import { Effect, Schema } from 'effect';
import { expect, it, rs } from 'effect-rstest';

import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeActionRepository } from '../../../../packages/core-runtime/src/actions/repository.ts';
import { makeActionRuntime } from '../../../../packages/core-runtime/src/actions/runtime.ts';
import { MediaAssetRefSchema } from '../../../../packages/core-runtime/src/resources/media-asset.ts';
import { makeReadRuntime } from '../../../../packages/core-runtime/src/reads/runtime.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer } from '../support/access-admin-real-gate-fixture.ts';
import { MEDIA_CAPABILITIES, withMediaE2eWorld } from '../support/core-media-e2e-fixture.ts';
import type { E2eActor, MediaE2eWorld, ShellEdge } from '../support/core-media-e2e-fixture.ts';
import {
  bytesOf,
  downloadOf,
  metadataOf,
  needed,
  putBytes,
  renameOverHttp,
  reserveOverHttp,
  rowOf,
} from '../support/core-media-e2e-steps.ts';

/*
 * EVIDENCE: INTEGRATION EXECUTED on the production Shell composition (#1792, #1557): the restore hold of the
 * deployment reaches the HTTP routes that serve or settle stored bytes. A host reads `CORE_MEDIA_RESTORE_HOLD` once at
 * boot, so each Shell below is mounted with the value its deployment states, over the same database and object store,
 * the way an operator restarts a host to set or lift the hold.
 * Object store: an S3-compatible EMULATOR (MinIO), NOT R2. Authentication is the header-named actor substitute.
 */

const platform = {
  makeActionRepository,
  makeActionRuntime,
  makeCompositionSnapshot,
  makeReadRuntime,
  makeShellAuthenticationApiRuntime,
};

const HOLD_KEY = 'CORE_MEDIA_RESTORE_HOLD';

/** A Shell booted while the deployment states this hold; the process environment is put back when the scope ends. */
const shellBootedWith = (world: MediaE2eWorld, hold: string) =>
  Effect.acquireRelease(
    Effect.sync(() => rs.stubEnv(HOLD_KEY, hold)),
    () => Effect.sync(() => rs.unstubAllEnvs()),
  ).pipe(Effect.andThen(world.shell));

const ReservationAnswerSchema = Schema.Struct({ mediaAssetRef: MediaAssetRefSchema });

const reservedOver = Effect.fn('CoreMediaE2e.reservedForHold')(function* reserved(
  edge: ShellEdge,
  actor: E2eActor,
  bytes: Uint8Array,
  idempotencyKey: string,
) {
  const answer = yield* reserveOverHttp(edge, actor, bytes, { idempotencyKey });
  expect(answer.status).toBe(200);
  return Schema.decodeUnknownSync(ReservationAnswerSchema)(answer.json).mediaAssetRef.resourceId;
});

const headOf = (edge: ShellEdge, actor: E2eActor, mediaAssetId: string) =>
  edge.request({
    actor,
    headers: { 'x-correlation-id': `e2e-head-${mediaAssetId}` },
    method: 'HEAD',
    path: `/core/media/assets/${mediaAssetId}/content`,
  });

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '600 seconds' })(
  'Core Media end to end: the restore hold on the Shell HTTP routes',
  (suite) => {
    suite.effect(
      'a held tenant gets no bytes, metadata, byte PUT or rename over HTTP, another tenant is served, and lifting the hold serves the same asset again',
      (ctx) =>
        withMediaE2eWorld(ctx, platform, (world) =>
          Effect.scoped(
            Effect.gen(function* restoreHold() {
              const owner = yield* needed(world.people.get('owner'), 'owner');
              const foreignOwner = yield* needed(world.foreign.get('owner'), 'foreign owner');
              yield* world.grant(owner, [
                MEDIA_CAPABILITIES.upload,
                MEDIA_CAPABILITIES.confirm,
                MEDIA_CAPABILITIES.metadata,
                MEDIA_CAPABILITIES.download,
                MEDIA_CAPABILITIES.rename,
              ]);
              const bytes = bytesOf('stored before the restore');
              const pending = bytesOf('reserved, its bytes sent only after the restore');

              const before = yield* world.shell;
              const ready = yield* reservedOver(before, owner, bytes, 'hold-ready');
              expect((yield* putBytes(before, owner, ready, bytes)).status).toBe(200);
              const reserved = yield* reservedOver(before, owner, pending, 'hold-reserved');
              expect((yield* downloadOf(before, owner, ready)).bytes).toEqual(bytes);
              const recorded = [yield* rowOf(world, ready), yield* rowOf(world, reserved)];

              const held = yield* shellBootedWith(world, JSON.stringify([{ tenantId: world.tenantId }]));
              const download = yield* downloadOf(held, owner, ready);
              expect(download.status).toBe(503);
              expect(download.bytes).not.toEqual(bytes);
              expect((yield* headOf(held, owner, ready)).status).toBe(503);
              expect((yield* metadataOf(held, owner, ready)).status).toBe(503);
              expect((yield* putBytes(held, owner, reserved, pending)).status).toBe(503);
              expect((yield* renameOverHttp(held, owner, ready, 'Renamed.pdf', 'hold-rename')).status).toBe(503);
              // The hold withholds and changes nothing.
              expect([yield* rowOf(world, ready), yield* rowOf(world, reserved)]).toEqual(recorded);

              // Another tenant on the same held host is served as usual.
              const other = bytesOf('another tenant');
              const foreign = yield* reservedOver(held, foreignOwner, other, 'hold-foreign');
              expect((yield* putBytes(held, foreignOwner, foreign, other)).status).toBe(200);
              expect((yield* downloadOf(held, foreignOwner, foreign)).bytes).toEqual(other);

              const lifted = yield* shellBootedWith(
                world,
                JSON.stringify([{ reconciliationRef: 'restore-e2e-1', tenantId: world.tenantId }]),
              );
              expect((yield* downloadOf(lifted, owner, ready)).bytes).toEqual(bytes);
              expect((yield* metadataOf(lifted, owner, ready)).status).toBe(200);
              expect((yield* putBytes(lifted, owner, reserved, pending)).status).toBe(200);
            }),
          ),
        ),
    );
  },
);
